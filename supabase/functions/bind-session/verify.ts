// Provider id_token verification for bind-session (GOO-855, ADR 022). Pure apart from the key
// source: no Supabase, no env, no logging, so the suite drives it with a local JWKS.
//
// Each provider has one FIXED verification tuple (key set, issuer, audience), chosen by the
// provider the caller names, never by the token's own unverified `iss`. RS256 only; iat, exp and
// sub are required; a token older than ten minutes is refused even when it has not expired, so a
// token can only bind a session minted around the same sign-in. The SQL's
// session_older_than_token check is the other half of that.
//
// Which app a token proves:
//   Apple   aud must be exactly one app's bundle id, which names the app: GoodParts
//           (com.feelingmindful.goodparts), Shanks Awareness Training
//           (com.feelingmindful.awareness, GOO-1009), BecomingOne
//           (com.feelingmindful.becomingone, BOI-24), Simple Rituals
//           (com.feelingmindful.simplerituals, SIM-236) or The Roster (com.feelingmindful.roster,
//           decision 038, goodparts-tqm). The web Services ID (`.auth`) is refused:
//           it is what a browser sign-in mints, not an app.
//   Google  aud must be the shared web client id. GoodParts and BecomingOne both pass it as the
//           server client id, so it is the aud on iOS and Android alike. The app is then read
//           from the REQUIRED azp: GoodParts' iOS and two Android client ids, and BecomingOne's
//           iOS client id. Any other azp, or none, is refused (ADR 022, D2). BecomingOne's
//           google-services.json lists no Android client, so a BecomingOne Android token is
//           refused until its client id is added here. Simple Rituals' iOS client shares the
//           project, but Simple Rituals is Apple-only (GOO-822), so no Google token is Simple
//           Rituals'. Shanks has no Google client (no googleWebClientId, no GoogleService files),
//           so no Google token is Shanks'. The Roster has no Google OAuth client yet, so no Google
//           token is The Roster's; its azp entries come with its clients (goodparts-tqm follow-up).
//
// Nonce (ADR 022, D3; goodparts-6dg), by provider:
//   Apple   a claim present: the caller must send the raw nonce, and the claim must be its
//           lowercase hex sha256 (nonce_mismatch otherwise). No claim: accepted for every app but
//           GoodParts, whose rules are:
//             - a raw nonce beside a claimless token is `nonce_missing`. GoodParts 1.0.4 and later
//               always mint a nonce and hand Apple its hash, and Apple always echoes that hash as
//               the claim, so this shape is never a genuine GoodParts sign-in.
//             - no raw nonce and no claim is a build before 1.0.4. Accepted, and the verdict
//               carries `nonceAbsent` so the handler can log it, until `nonceRequiredApps` lists
//               goodparts: then it is `nonce_required`, and the pre-1.0.4 path is closed.
//   Google  ignored. GoogleSignIn on iOS adds a nonce the app never sees.
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

export type Provider = 'apple' | 'google';
export const PROVIDERS: readonly Provider[] = ['apple', 'google'];

/** The apps this function can bind. */
export type BoundApp = 'goodparts' | 'shanks' | 'becomingone' | 'simplerituals' | 'roster';
export const BOUND_APPS: readonly BoundApp[] = ['goodparts', 'shanks', 'becomingone', 'simplerituals', 'roster'];

export const APPLE_BUNDLE_ID = 'com.feelingmindful.goodparts';
/** Shanks Awareness Training. Source: apps/shanks-awareness/app.json ios.bundleIdentifier. */
export const SHANKS_APPLE_BUNDLE_ID = 'com.feelingmindful.awareness';
/** BecomingOne (BOI-24). Source: apps/becomingone/app.json ios.bundleIdentifier. */
export const BECOMINGONE_APPLE_BUNDLE_ID = 'com.feelingmindful.becomingone';
/** Simple Rituals (SIM-236). Source: apps/simplerituals/app.json ios.bundleIdentifier. */
export const SIMPLERITUALS_APPLE_BUNDLE_ID = 'com.feelingmindful.simplerituals';
/** The Roster (decision 038, goodparts-tqm). Source: apps/roster/app.json ios.bundleIdentifier. */
export const ROSTER_APPLE_BUNDLE_ID = 'com.feelingmindful.roster';
export const APPLE_ISSUER = 'https://appleid.apple.com';
export const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';

/** The shared Google web (server) client id: the aud of every GoodParts and BecomingOne token. */
export const GOOGLE_WEB_CLIENT_ID = '775330661162-r8a0o72ma7shefin0qs0c1mh4j5e0jtv.apps.googleusercontent.com';
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

/**
 * Apple aud → app. A native Sign in with Apple token's aud is the app's bundle id. Partial: a
 * lookup of any other string is undefined, and appleAppFor refuses it rather than binding to it.
 */
export const APPLE_AUD_APPS: Readonly<Partial<Record<string, BoundApp>>> = {
  [APPLE_BUNDLE_ID]: 'goodparts',
  [SHANKS_APPLE_BUNDLE_ID]: 'shanks',
  [BECOMINGONE_APPLE_BUNDLE_ID]: 'becomingone',
  [SIMPLERITUALS_APPLE_BUNDLE_ID]: 'simplerituals',
  [ROSTER_APPLE_BUNDLE_ID]: 'roster',
};

/**
 * azp → app. Sources: apps/goodparts/app.json (iOS URL scheme) and google-services.json;
 * apps/becomingone GoogleService-Info.plist CLIENT_ID (= app.json iosUrlScheme).
 */
export const GOOGLE_AZP_APPS: Readonly<Partial<Record<string, BoundApp>>> = {
  // GoodParts iOS
  '775330661162-uue2tvqeb5qt55s00ijc2phnulaq83oc.apps.googleusercontent.com': 'goodparts',
  // GoodParts Android (two signing certificates)
  '775330661162-9husb9eos31o6c30rk0oqhfse2nplqb3.apps.googleusercontent.com': 'goodparts',
  '775330661162-ap0tu4g7mf3m6l3fr40l892klcdnijv6.apps.googleusercontent.com': 'goodparts',
  // BecomingOne iOS (BOI-24)
  '775330661162-jivjkmb1secj53cf1rkeuvnarce0nbig.apps.googleusercontent.com': 'becomingone',
};

/** Above the slowest real sign-in path, from the provider sheet to the bind call. */
export const MAX_TOKEN_AGE_SECONDS = 10 * 60;
export const CLOCK_TOLERANCE_SECONDS = 60;

/** The key set for a provider. Injected so tests use a local JWKS and never the network. */
export type KeySource = (provider: Provider) => JWTVerifyGetKey;

// Module-scoped so the isolate reuses each fetched key set across requests (jose caches it).
const REMOTE_KEYS: Record<Provider, JWTVerifyGetKey> = {
  apple: createRemoteJWKSet(new URL(APPLE_JWKS_URL)),
  google: createRemoteJWKSet(new URL(GOOGLE_JWKS_URL)),
};

export const remoteKeys: KeySource = (provider) => REMOTE_KEYS[provider];

export type TokenError =
  | 'token_invalid'
  | 'token_expired'
  | 'token_too_old'
  | 'token_wrong_issuer'
  | 'token_wrong_audience'
  | 'token_wrong_azp'
  | 'nonce_mismatch'
  | 'nonce_missing'
  | 'nonce_required';

/** The provider's key set could not be had, so the token was never judged. Retryable: a 503. */
export type KeysUnavailable = 'provider_keys_unavailable';

export type TokenVerdict =
  | {
    ok: true;
    app: BoundApp;
    sub: string;
    iatSeconds: number;
    expSeconds: number;
    /** An Apple token with no nonce claim, bound under the pre-1.0.4 rule (GoodParts only). */
    nonceAbsent: boolean;
  }
  | { ok: false; error: TokenError | KeysUnavailable };

/** The apps whose Apple tokens must carry a nonce claim (goodparts-6dg, R2). */
export type NonceRequiredApps = ReadonlySet<BoundApp>;
export const NO_NONCE_REQUIRED: NonceRequiredApps = new Set();
/** The app whose nonce-less Apple tokens are judged by the goodparts-6dg rules. */
const NONCE_RULED_APP: BoundApp = 'goodparts';

interface Tuple {
  issuer: string | string[];
  /** Every audience the provider accepts; appFor then requires the aud to be exactly one of them. */
  audience: string[];
}

const TUPLES: Record<Provider, Tuple> = {
  apple: { issuer: APPLE_ISSUER, audience: Object.keys(APPLE_AUD_APPS) },
  google: { issuer: GOOGLE_ISSUERS, audience: [GOOGLE_WEB_CLIENT_ID] },
};

/** Lowercase hex sha256 of a UTF-8 string. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Bytes of a base64url segment. Unused trailing bits are discarded, as every decoder does. */
function decodeBase64url(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(segment) || segment.length % 4 === 1) return null;
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (segment.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The replay key: lowercase hex sha256 of the DECODED signature bytes. Hashing the compact token
 * itself could be evaded by flipping the unused trailing bits of the signature's last base64url
 * character, which leaves the signature (and so the token's validity) unchanged. Null when the
 * token has no decodable signature segment.
 */
export async function replayKeyOf(idToken: string): Promise<string | null> {
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const signature = decodeBase64url(parts[2]);
  if (signature === null || signature.length === 0) return null;
  const digest = await crypto.subtle.digest('SHA-256', signature);
  return toHex(new Uint8Array(digest));
}

/** How long the ledger must keep a key: past the token's own exp plus tolerance, never < 1 min. */
export function replayExpiresAt(expSeconds: number, nowMs: number): string {
  const until = Math.max((expSeconds + CLOCK_TOLERANCE_SECONDS) * 1000, nowMs + 60_000);
  return new Date(until).toISOString();
}

/** Stands in for a key-source failure that says nothing about the token. */
class KeySetUnavailable extends Error {}

/**
 * An error from getting the key set rather than from the token: a fetch timeout, a malformed set,
 * a non-200 or non-JSON response (jose throws the bare JOSEError only for those two), or a
 * network failure (fetch's TypeError). No matching kid, several matches, or an alg the set cannot
 * serve are about the token, and stay token_invalid.
 */
function isKeySetOutage(err: unknown): boolean {
  if (err instanceof errors.JWKSTimeout || err instanceof errors.JWKSInvalid) return true;
  if (err instanceof errors.JOSEError && err.code === errors.JOSEError.code) return true;
  return err instanceof TypeError;
}

/** The key source, with its outages marked. Only errors raised while getting a key are judged. */
function marked(getKey: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await getKey(header, token);
    } catch (err) {
      throw isKeySetOutage(err) ? new KeySetUnavailable() : err;
    }
  };
}

function classify(err: unknown): TokenError | KeysUnavailable {
  if (err instanceof KeySetUnavailable) return 'provider_keys_unavailable';
  if (err instanceof errors.JWTExpired) return err.claim === 'iat' ? 'token_too_old' : 'token_expired';
  if (err instanceof errors.JWTClaimValidationFailed) {
    if (err.claim === 'iss') return 'token_wrong_issuer';
    if (err.claim === 'aud') return 'token_wrong_audience';
  }
  // Bad signature, unknown kid, alg none/HS256, malformed, a missing required claim.
  return 'token_invalid';
}

type NonceVerdict = { ok: true; absent: boolean } | { ok: false; error: TokenError };

/** The Apple nonce rules in the header comment. */
async function appleNonce(
  payload: JWTPayload,
  rawNonce: string | undefined,
  app: BoundApp,
  required: NonceRequiredApps,
): Promise<NonceVerdict> {
  if (payload.nonce !== undefined) {
    if (typeof payload.nonce !== 'string' || rawNonce === undefined) return { ok: false, error: 'nonce_mismatch' };
    return (await sha256Hex(rawNonce)) === payload.nonce ? { ok: true, absent: false } : { ok: false, error: 'nonce_mismatch' };
  }
  if (app !== NONCE_RULED_APP) return { ok: true, absent: false };
  if (rawNonce !== undefined) return { ok: false, error: 'nonce_missing' };
  if (required.has(app)) return { ok: false, error: 'nonce_required' };
  return { ok: true, absent: true };
}

/**
 * The app an Apple aud proves: it must be one of the accepted audiences AND have an entry in the
 * aud → app map. Both are checked, so if the list and the map ever diverge, the aud is refused
 * instead of binding to an undefined app. The arguments are injectable for that test.
 */
export function appleAppFor(
  aud: string,
  audiences: readonly string[] = TUPLES.apple.audience,
  apps: Readonly<Partial<Record<string, BoundApp>>> = APPLE_AUD_APPS,
): BoundApp | 'token_wrong_audience' {
  if (!audiences.includes(aud) || !Object.hasOwn(apps, aud)) return 'token_wrong_audience';
  return apps[aud] ?? 'token_wrong_audience';
}

function appFor(provider: Provider, payload: JWTPayload): BoundApp | TokenError {
  // jose accepts an aud array that merely contains an audience; a provider token for one app
  // carries exactly one, as a string.
  const aud = payload.aud;
  if (typeof aud !== 'string' || !TUPLES[provider].audience.includes(aud)) return 'token_wrong_audience';
  if (provider === 'apple') return appleAppFor(aud);
  const azp = typeof payload.azp === 'string' ? payload.azp : '';
  // Own keys only: an azp like `constructor` must not reach the object's prototype.
  return (Object.hasOwn(GOOGLE_AZP_APPS, azp) && GOOGLE_AZP_APPS[azp]) || 'token_wrong_azp';
}

function isBoundApp(value: BoundApp | TokenError): value is BoundApp {
  return (BOUND_APPS as readonly string[]).includes(value);
}

/** Verify a provider id_token against that provider's fixed tuple and map it to an app. */
export async function verifyIdToken(
  provider: Provider,
  idToken: string,
  rawNonce: string | undefined,
  keys: KeySource,
  nowMs: number,
  nonceRequiredApps: NonceRequiredApps = NO_NONCE_REQUIRED,
): Promise<TokenVerdict> {
  const tuple = TUPLES[provider];
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, marked(keys(provider)), {
      algorithms: ['RS256'],
      issuer: tuple.issuer,
      audience: tuple.audience,
      requiredClaims: ['iat', 'exp', 'sub'],
      maxTokenAge: MAX_TOKEN_AGE_SECONDS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: new Date(nowMs),
    }));
  } catch (err) {
    return { ok: false, error: classify(err) };
  }
  if (typeof payload.sub !== 'string' || payload.sub === '') return { ok: false, error: 'token_invalid' };
  if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number') return { ok: false, error: 'token_invalid' };

  const app = appFor(provider, payload);
  if (!isBoundApp(app)) return { ok: false, error: app };
  let nonceAbsent = false;
  if (provider === 'apple') {
    const nonce = await appleNonce(payload, rawNonce, app, nonceRequiredApps);
    if (!nonce.ok) return { ok: false, error: nonce.error };
    nonceAbsent = nonce.absent;
  }

  return { ok: true, app, sub: payload.sub, iatSeconds: payload.iat, expSeconds: payload.exp, nonceAbsent };
}
