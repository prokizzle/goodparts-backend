// Revokes the caller's Sign in with Apple grant before their account is deleted (GOO-837,
// ADR 021 D14d; App Store Guideline 5.1.1(v)). Ported from the Firebase
// simpleRitualsAppleRevoke, generalised to one .p8 key per app selected by client_id.
//
// POST, Authorization: Bearer <caller's Supabase access token>,
// body {client_id, authorization_code}: a FRESH code from a Sign in with Apple prompt shown at
// deletion time. The function signs a client secret with that client's key, redeems the code at
// Apple, checks that the id_token Apple returns is for the caller's own Apple account and for this
// client, then revokes the refresh token (or the access token). Answers, body {error} unless 204:
//   204                          revoked
//   400 invalid_request / unknown_client
//   401 not_authenticated        no bearer, or GoTrue refused it
//   403 apple_identity_required  the caller has no Apple identity
//   403 app_mismatch             the session is bound to another app
//   403 apple_account_mismatch   the code belongs to another Apple account or client; nothing revoked
//   405 method_not_allowed
//   500 server_misconfigured     no SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY
//   502 apple_exchange_failed / apple_revoke_failed
//   503 auth_unavailable / apple_revoke_not_configured / apple_revoke_unavailable
// The app aborts the deletion on anything but 204.
//
// Logs carry a code, the uid and missing secret NAMES at most. Never the authorization code, a
// token, the client secret, the private key, the caller's JWT, or an upstream error message (which
// could echo one); index.test.ts holds this.
import { createClient, isAuthError, isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js';
import { decodeJwt } from 'jose';
import {
  type AppleClient,
  appleClientFor,
  appleKeyFrom,
  AppleKeyInvalidError,
  APPLE_TIMEOUT_MS,
  buildClientSecret,
  exchangeCode,
  type FetchLike,
  idTokenIdentity,
  revocableToken,
  revokeToken,
} from './apple.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_AUTHORIZATION_CODE_LENGTH = 4096;

export interface AppleRevokeDeps {
  env: (name: string) => string | undefined;
  serviceClient: (url: string, serviceKey: string) => SupabaseClient;
  fetch: FetchLike;
  now: () => number;
  appleTimeoutMs: number;
}

interface RevokeRequest {
  clientId: string;
  code: string;
}

interface Caller {
  uid: string;
  appleSub: string | null;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, ...NO_STORE, 'Content-Type': 'application/json' },
  });
}

/** A code and the uid at most. */
function logCode(code: string, uid?: string): void {
  console.warn(`apple-revoke: ${code}`, uid ?? '');
}

function logError(code: string, uid?: string): void {
  console.error(`apple-revoke: ${code}`, uid ?? '');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bearerToken(header: string | null): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match ? match[1] : null;
}

async function readBody(req: Request): Promise<unknown> {
  try {
    return JSON.parse(await req.text());
  } catch {
    return undefined;
  }
}

export function parseRevokeRequest(body: unknown): RevokeRequest | null {
  if (!isObject(body)) return null;
  const { client_id: clientId, authorization_code: code } = body;
  if (typeof clientId !== 'string') return null;
  if (typeof code !== 'string' || code.length === 0 || code.length > MAX_AUTHORIZATION_CODE_LENGTH) return null;
  return { clientId, code };
}

/** Statuses that say GoTrue did not judge the JWT: no response, request timeout, rate limited. */
const TRANSIENT_AUTH_STATUSES = new Set([0, 408, 429]);

/** GoTrue could not answer, as opposed to refusing (bind-session's classification). */
function isTransientAuthError(error: unknown): boolean {
  if (isAuthRetryableFetchError(error)) return true;
  if (isAuthError(error) && error.name === 'AuthUnknownError') return true;
  const status = isObject(error) ? error.status : undefined;
  return typeof status === 'number' && (TRANSIENT_AUTH_STATUSES.has(status) || status >= 500);
}

/** GoTrue's provider_id is the identity's `id`; identity_data.sub is the fallback. */
function appleSubOf(user: Record<string, unknown>): string | null {
  const identities = Array.isArray(user.identities) ? user.identities : [];
  for (const identity of identities) {
    if (!isObject(identity) || identity.provider !== 'apple') continue;
    if (typeof identity.id === 'string' && identity.id.length > 0) return identity.id;
    const data = isObject(identity.identity_data) ? identity.identity_data : {};
    if (typeof data.sub === 'string' && data.sub.length > 0) return data.sub;
  }
  return null;
}

/** The verified caller; null when GoTrue refuses the JWT; 'unavailable' when it could not check. */
async function callerFrom(admin: SupabaseClient, jwt: string): Promise<Caller | null | 'unavailable'> {
  try {
    const { data, error } = await admin.auth.getUser(jwt);
    if (error) return isTransientAuthError(error) ? 'unavailable' : null;
    if (!data?.user) return null;
    const user = data.user as unknown as Record<string, unknown>;
    return { uid: data.user.id, appleSub: appleSubOf(user) };
  } catch {
    // A thrown getUser is a network or runtime failure, never a verdict on the JWT.
    return 'unavailable';
  }
}

/** The session's `app` claim. getUser has verified the JWT, so its payload is read unverified. */
function appClaimOf(jwt: string): unknown {
  try {
    return decodeJwt(jwt).app;
  } catch {
    return undefined;
  }
}

/** Steps 9-14: the key, Apple's exchange, the identity gate, the revoke. */
async function revokeAtApple(
  deps: AppleRevokeDeps,
  caller: Caller & { appleSub: string },
  client: AppleClient,
  request: RevokeRequest,
): Promise<Response> {
  const found = appleKeyFrom(client, deps.env);
  if ('missing' in found) {
    logError(`apple_revoke_not_configured missing ${found.missing.join(',')}`, caller.uid);
    return json({ error: 'apple_revoke_not_configured' }, 503);
  }
  let clientSecret: string;
  try {
    clientSecret = await buildClientSecret(request.clientId, found.key, Math.floor(deps.now() / 1000));
  } catch (error) {
    if (!(error instanceof AppleKeyInvalidError)) throw error;
    logError(`apple_revoke_not_configured apple_key_invalid ${client.privateKeyEnv}`, caller.uid);
    return json({ error: 'apple_revoke_not_configured' }, 503);
  }

  const call = { fetch: deps.fetch, timeoutMs: deps.appleTimeoutMs };
  const tokens = await exchangeCode(call, { clientId: request.clientId, clientSecret, code: request.code });
  if (tokens === null) {
    logError('apple_exchange_failed', caller.uid);
    return json({ error: 'apple_exchange_failed' }, 502);
  }

  // Identity gate, before anything is revoked: the code must be for the caller's own Apple
  // account, minted for this client.
  const identity = idTokenIdentity(tokens.idToken);
  if (identity === null || identity.sub !== caller.appleSub || identity.aud !== request.clientId) {
    logError('apple_account_mismatch', caller.uid);
    return json({ error: 'apple_account_mismatch' }, 403);
  }

  const revocable = revocableToken(tokens);
  if (revocable === null) {
    logError('apple_revoke_failed no_token', caller.uid);
    return json({ error: 'apple_revoke_failed' }, 502);
  }
  const revoked = await revokeToken(call, { clientId: request.clientId, clientSecret, ...revocable });
  if (!revoked) {
    logError('apple_revoke_failed', caller.uid);
    return json({ error: 'apple_revoke_failed' }, 502);
  }
  return new Response(null, { status: 204, headers: { ...CORS, ...NO_STORE } });
}

async function handle(deps: AppleRevokeDeps, req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: { ...CORS, ...NO_STORE } });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const jwt = bearerToken(req.headers.get('Authorization'));
  if (jwt === null) return json({ error: 'not_authenticated' }, 401);

  const request = parseRevokeRequest(await readBody(req));
  if (request === null) return json({ error: 'invalid_request' }, 400);
  const client = appleClientFor(request.clientId);
  if (client === null) return json({ error: 'unknown_client' }, 400);

  const url = deps.env('SUPABASE_URL');
  const serviceKey = deps.env('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceKey) return json({ error: 'server_misconfigured' }, 500);

  const caller = await callerFrom(deps.serviceClient(url, serviceKey), jwt);
  if (caller === 'unavailable') {
    logCode('auth_unavailable');
    return json({ error: 'auth_unavailable' }, 503);
  }
  if (caller === null) return json({ error: 'not_authenticated' }, 401);
  if (caller.appleSub === null) {
    logCode('apple_identity_required', caller.uid);
    return json({ error: 'apple_identity_required' }, 403);
  }

  // Report-only claims until GOO-857: an absent app claim continues.
  const app = appClaimOf(jwt);
  if (app !== undefined && app !== client.app) {
    logCode('app_mismatch', caller.uid);
    return json({ error: 'app_mismatch' }, 403);
  }

  return await revokeAtApple(deps, { ...caller, appleSub: caller.appleSub }, client, request);
}

export function createHandler(deps: AppleRevokeDeps): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      return await handle(deps, req);
    } catch {
      logError('apple_revoke_unavailable');
      return json({ error: 'apple_revoke_unavailable' }, 503);
    }
  };
}

/** The deployed dependencies: real env, service client, fetch and clock. */
export function defaultDeps(): AppleRevokeDeps {
  return {
    env: (name) => Deno.env.get(name),
    serviceClient: (url, serviceKey) => createClient(url, serviceKey, { auth: { persistSession: false } }),
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    appleTimeoutMs: APPLE_TIMEOUT_MS,
  };
}
