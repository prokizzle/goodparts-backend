// Sign in with Apple: the client registry, the ES256 client secret, and the two calls to Apple
// (code exchange, token revoke). Pure apart from the injected fetch, so index.test.ts drives every
// branch without the network. Ported from backend/firebase/functions/src/simple-rituals-apple-revoke.ts.
import { decodeJwt, importPKCS8, SignJWT } from 'jose';

export const APPLE_AUDIENCE = 'https://appleid.apple.com';
export const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token';
export const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
/** Apple allows up to six months; the secret is minted per request, so five minutes is plenty. */
export const CLIENT_SECRET_TTL_SECONDS = 300;
export const APPLE_TIMEOUT_MS = 10_000;
/** The Apple developer team id, shared by every app's key. */
export const TEAM_ID_ENV = 'APPLE_REVOKE_TEAM_ID';

export interface AppleClient {
  /** The `app` value of a session bound to this client (bind-session, ADR 022). */
  app: string;
  keyIdEnv: string;
  privateKeyEnv: string;
}

/**
 * One Sign in with Apple key per app (ADR 021 D14d). BecomingOne, Shanks and Simple Rituals are
 * added by their own tickets, each with its own key.
 */
export const APPLE_CLIENTS: Readonly<Record<string, AppleClient>> = Object.freeze({
  'com.feelingmindful.goodparts': Object.freeze({
    app: 'goodparts',
    keyIdEnv: 'APPLE_REVOKE_GOODPARTS_KEY_ID',
    privateKeyEnv: 'APPLE_REVOKE_GOODPARTS_PRIVATE_KEY',
  }),
});

export function appleClientFor(clientId: string): AppleClient | null {
  return Object.hasOwn(APPLE_CLIENTS, clientId) ? APPLE_CLIENTS[clientId] : null;
}

export interface AppleKey {
  teamId: string;
  keyId: string;
  privateKey: string;
}

/** The client's key from env, or the NAMES of the secrets that are missing or blank. */
export function appleKeyFrom(
  client: AppleClient,
  env: (name: string) => string | undefined,
): { key: AppleKey } | { missing: string[] } {
  const names = [TEAM_ID_ENV, client.keyIdEnv, client.privateKeyEnv];
  const values = names.map((name) => env(name)?.trim() ?? '');
  const missing = names.filter((_, i) => values[i] === '');
  if (missing.length > 0) return { missing };
  const [teamId, keyId, privateKey] = values;
  return { key: { teamId, keyId, privateKey } };
}

/** The .p8 key would not import: a configuration fault, not an outage. */
export class AppleKeyInvalidError extends Error {
  constructor() {
    super('Sign in with Apple private key could not be imported');
    this.name = 'AppleKeyInvalidError';
  }
}

/** The ES256 client secret Apple wants on /auth/token and /auth/revoke. */
export async function buildClientSecret(clientId: string, key: AppleKey, nowSeconds: number): Promise<string> {
  let signingKey: CryptoKey;
  try {
    // Single-line secret stores often hold the PEM with literal "\n" escapes.
    signingKey = await importPKCS8(key.privateKey.replace(/\\n/g, '\n'), 'ES256');
  } catch {
    throw new AppleKeyInvalidError();
  }
  return await new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: key.keyId })
    .setIssuer(key.teamId)
    .setSubject(clientId)
    .setAudience(APPLE_AUDIENCE)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + CLIENT_SECRET_TTL_SECONDS)
    .sign(signingKey);
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface AppleCall {
  fetch: FetchLike;
  timeoutMs: number;
}

/**
 * POST a form to Apple, reading the body inside the same deadline. Any network error, timeout or
 * non-2xx is null; the reason is never surfaced, since Apple's error body can echo what was sent.
 */
async function postForm(call: AppleCall, url: string, form: Record<string, string>): Promise<string | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, call.timeoutMs);
  });
  const attempt = (async () => {
    try {
      const res = await call.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
        signal: controller.signal,
      });
      const text = await res.text();
      return res.ok ? text : null;
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AppleTokens {
  idToken?: string;
  refreshToken?: string;
  accessToken?: string;
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/** Redeem the single-use code. No redirect_uri: the native flow never redirects. Null on failure. */
export async function exchangeCode(
  call: AppleCall,
  request: { clientId: string; clientSecret: string; code: string },
): Promise<AppleTokens | null> {
  const text = await postForm(call, APPLE_TOKEN_URL, {
    client_id: request.clientId,
    client_secret: request.clientSecret,
    code: request.code,
    grant_type: 'authorization_code',
  });
  if (text === null) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const tokens = body as Record<string, unknown>;
  return {
    idToken: nonEmpty(tokens.id_token),
    refreshToken: nonEmpty(tokens.refresh_token),
    accessToken: nonEmpty(tokens.access_token),
  };
}

/**
 * The id_token's sub and aud. Read without verifying the signature: it arrives over TLS straight
 * from /auth/token, in answer to our own signed client secret, so no untrusted hop could forge it.
 */
export function idTokenIdentity(idToken: string | undefined): { sub: string | null; aud: unknown } | null {
  if (idToken === undefined) return null;
  try {
    const claims = decodeJwt(idToken);
    return { sub: nonEmpty(claims.sub) ?? null, aud: claims.aud };
  } catch {
    return null;
  }
}

/**
 * The token to revoke. The refresh token is preferred: revoking it ends the whole Apple session,
 * where an access token covers only its own hour.
 */
export function revocableToken(tokens: AppleTokens): { token: string; hint: 'refresh_token' | 'access_token' } | null {
  if (tokens.refreshToken) return { token: tokens.refreshToken, hint: 'refresh_token' };
  if (tokens.accessToken) return { token: tokens.accessToken, hint: 'access_token' };
  return null;
}

export async function revokeToken(
  call: AppleCall,
  request: { clientId: string; clientSecret: string; token: string; hint: string },
): Promise<boolean> {
  const text = await postForm(call, APPLE_REVOKE_URL, {
    client_id: request.clientId,
    client_secret: request.clientSecret,
    token: request.token,
    token_type_hint: request.hint,
  });
  return text !== null;
}
