/**
 * Supabase access-token verification for the vault (decision 031 items 3 and 6, step 7).
 *
 * The vault holds no database credential. It verifies the caller's own Supabase JWT here, then
 * forwards that same JWT to PostgREST, so RLS still authorises every row (postgrest.ts).
 *
 * One verification only: ES256 against the project's JWKS at
 * `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`. The algorithm allowlist is hard-coded to
 * ['ES256'] and never comes from the token header or from configuration, so an HS256 token
 * (including one signed with the public JWK as the secret, algorithm confusion), a token in any
 * other asymmetric algorithm, and `alg: none` are all refused.
 *
 * HS256 is not supported, on purpose: verifying it would put the project's JWT signing secret on
 * the worker, and whoever read it could mint a token for any user with any `amr`. So enabling the
 * vault accepts only ES256 tokens. Supabase Auth has signed with an ES256 key since 2026-06-21
 * (GOO-1022 audit); a legacy HS256 token is refused whether or not that secret is revoked.
 *
 * Required claims: `iss` = `${SUPABASE_URL}/auth/v1`, `aud` = "authenticated" (a string or a
 * one-element array: on a local stack GoTrue issued the array for an anonymous sign-in and the
 * string for a refresh or password grant), `role` = "authenticated", `exp` in the future (30 s clock tolerance),
 * `sub` a lowercase uuid, `session_id` a uuid, and an `amr` that passes amr.ts.
 *
 * Answers: 401 `not_authenticated` for a bad, expired or unverifiable token; 403
 * `auth_method_not_allowed` for a valid token whose `amr` is refused; 503 `auth_unavailable`
 * when the key set cannot be fetched (the token was never judged).
 */
import { createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import { isAmrAllowed } from "./amr.ts";
import type { VaultConfig } from "./config.ts";

export const CLOCK_TOLERANCE_SECONDS = 30;
/** Far above a GoTrue access token (about 1 KB); refuses a header built to waste CPU. */
export const MAX_TOKEN_CHARS = 8 * 1024;

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANY_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

export interface VerifiedUser {
  readonly sub: string;
  readonly sessionId: string;
}

export type AuthResult =
  | { readonly ok: true; readonly user: VerifiedUser }
  | { readonly ok: false; readonly status: 401; readonly error: "not_authenticated" }
  | { readonly ok: false; readonly status: 403; readonly error: "auth_method_not_allowed" }
  | { readonly ok: false; readonly status: 503; readonly error: "auth_unavailable" };

export type TokenVerifier = (token: string) => Promise<AuthResult>;

export interface VerifierDeps {
  /** The key set. Defaults to the project's remote JWKS. Tests inject a local one. */
  readonly getKey?: JWTVerifyGetKey;
  /** Milliseconds since the epoch. */
  readonly now?: () => number;
}

const NOT_AUTHENTICATED: AuthResult = { ok: false, status: 401, error: "not_authenticated" };
const METHOD_NOT_ALLOWED: AuthResult = { ok: false, status: 403, error: "auth_method_not_allowed" };
const AUTH_UNAVAILABLE: AuthResult = { ok: false, status: 503, error: "auth_unavailable" };

export function jwksUrl(config: VaultConfig): URL {
  return new URL(`${config.supabaseUrl}/auth/v1/.well-known/jwks.json`);
}

/** The compact token from an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  const token = match?.[1];
  if (!token || token.length > MAX_TOKEN_CHARS || !COMPACT_JWS.test(token)) return null;
  return token;
}

/** Stands in for a key-source failure that says nothing about the token. */
class KeySetUnavailable extends Error {}

/**
 * Whether an error came from fetching the key set rather than from the token: a timeout, a
 * malformed set, a non-200 or non-JSON response (jose throws the bare JOSEError for those), or
 * a network failure (fetch's TypeError). No matching kid stays a token problem (401). The same
 * classification as bind-session/verify.ts.
 */
function isKeySetOutage(err: unknown): boolean {
  if (err instanceof errors.JWKSTimeout || err instanceof errors.JWKSInvalid) return true;
  if (err instanceof errors.JOSEError && err.code === errors.JOSEError.code) return true;
  return err instanceof TypeError;
}

function marked(getKey: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await getKey(header, token);
    } catch (err) {
      throw isKeySetOutage(err) ? new KeySetUnavailable() : err;
    }
  };
}

function audienceIsAuthenticated(aud: JWTPayload["aud"]): boolean {
  if (aud === "authenticated") return true;
  return Array.isArray(aud) && aud.length === 1 && aud[0] === "authenticated";
}

/** Claim checks after the signature, issuer and expiry have passed. */
function judgeClaims(payload: JWTPayload): AuthResult {
  const { sub, role, session_id: sessionId, amr } = payload as JWTPayload & {
    role?: unknown;
    session_id?: unknown;
    amr?: unknown;
  };
  if (!audienceIsAuthenticated(payload.aud)) return NOT_AUTHENTICATED;
  if (role !== "authenticated") return NOT_AUTHENTICATED;
  if (typeof sub !== "string" || !LOWERCASE_UUID.test(sub)) return NOT_AUTHENTICATED;
  if (typeof sessionId !== "string" || !ANY_CASE_UUID.test(sessionId)) return NOT_AUTHENTICATED;
  if (!isAmrAllowed(amr)) return METHOD_NOT_ALLOWED;
  return { ok: true, user: { sub, sessionId: sessionId.toLowerCase() } };
}

/** The only accepted algorithm. Hard-coded: never read from the token or from configuration. */
const ALGORITHMS = ["ES256"];

/**
 * Build the verifier for one configuration. This creates the remote key set; jose fetches it
 * lazily, on the first token, and caches it.
 */
export function createTokenVerifier(config: VaultConfig, deps: VerifierDeps = {}): TokenVerifier {
  const now = deps.now ?? Date.now;
  const issuer = `${config.supabaseUrl}/auth/v1`;
  const getKey = marked(deps.getKey ?? createRemoteJWKSet(jwksUrl(config)));
  const verifyWithKey = async (token: string, currentDate: Date): Promise<JWTPayload> =>
    (await jwtVerify(token, getKey, verifyOptions(issuer, currentDate))).payload;

  return async (token) => {
    let payload: JWTPayload;
    try {
      payload = await verifyWithKey(token, new Date(now()));
    } catch (err) {
      return err instanceof KeySetUnavailable ? AUTH_UNAVAILABLE : NOT_AUTHENTICATED;
    }
    return judgeClaims(payload);
  };
}

function verifyOptions(issuer: string, currentDate: Date) {
  return {
    algorithms: ALGORITHMS,
    issuer,
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
    currentDate,
    requiredClaims: ["exp", "sub", "iss", "aud"],
  };
}
