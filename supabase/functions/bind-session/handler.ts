// Binds the caller's auth session to the app it was minted for (GOO-855, ADR 022).
//
// The app calls this right after a sign-in mints a session. Two kinds of evidence:
//   id_token_aud  the provider id_token from that sign-in ({provider, id_token, nonce?}); the app
//                 is read from the token's audience (./verify.ts), and the SQL checks that the
//                 token's sub is one of the CALLER's identities, that the session is no older
//                 than the token, and that the token has not bound another session.
//   asserted      no token ({app} only), and only for an anonymous caller. The weakest evidence:
//                 the access-token hook stamps it only while the session stays anonymous, and a
//                 later id_token bind upgrades it in place.
//
// Who is binding: the caller's access token (Authorization: Bearer). The service client's
// auth.getUser(jwt) verifies it against a live session, and that SAME string's payload gives sub
// and session_id; sub must be the verified user. Nothing about the caller comes from the body.
//
// The write is private.bind_session_app, reached through public.bind_session_app (service_role
// only; migration 20261007000110). Its status decides the answer:
//   bound, already_bound, upgraded   200 {app, evidence, status}
//   conflict                         409 (a session's first app never changes)
//   identity_mismatch, replayed, session_older_than_token, not_anonymous   403 {error}
//   session_gone                     401
// A token refused here is 403 {error}; a bad body is 400; anything else is 500 {error:'internal'}.
//
// Apple nonce (goodparts-6dg, ADR 022 D3): a GoodParts token with no nonce claim is a build before
// 1.0.4. It binds while APPLE_NONCE_REQUIRED_APPS (a comma list of app names, unset in production
// at first) does not name goodparts, logged as `apple_nonce_absent` so the share of such runtimes
// can be read from the logs; once it does, it is 403 nonce_required. A raw nonce beside a claimless
// GoodParts token is 403 nonce_missing whatever the switch says. ./verify.ts has the rules.
// Two upstream outages are 503 so the client retries inside the token's ten minutes, rather than
// reading a refusal: {error:'auth_unavailable'} when GoTrue cannot check the caller (no answer,
// 5xx, 408, 429, a body that is not JSON), and {error:'provider_keys_unavailable'} when Apple's or Google's key set cannot be fetched.
//
// Logs carry the uid and a code at most. Never the id_token, the caller's JWT, the nonce or an
// upstream error message (which could echo either); index.test.ts holds this.
import { createClient, isAuthError, isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js';
import { decodeJwt } from 'jose';
import {
  BOUND_APPS,
  type BoundApp,
  type KeySource,
  type NonceRequiredApps,
  PROVIDERS,
  type Provider,
  remoteKeys,
  replayExpiresAt,
  replayKeyOf,
  verifyIdToken,
} from './verify.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

/**
 * Apps a caller may ask to bind: GoodParts, Shanks Awareness Training (GOO-1009), BecomingOne
 * (BOI-24) and Simple Rituals (SIM-236). Each asserts (anonymous callers only) and binds by token; which token proves which app
 * is ./verify.ts's map, and the token's app must equal the app asked for (app_mismatch), so none
 * can bind another.
 */
const BINDABLE_APPS: ReadonlySet<string> = new Set(BOUND_APPS);
/** Real provider tokens are 1-2 KB; anything far past that is not one. */
const MAX_ID_TOKEN_LENGTH = 8192;
const MAX_NONCE_LENGTH = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BOUND = new Set(['bound', 'already_bound', 'upgraded']);
const NONCE_REQUIRED_APPS_ENV = 'APPLE_NONCE_REQUIRED_APPS';
/** Logged, with the uid, for every Apple token bound under the pre-1.0.4 rule. */
const APPLE_NONCE_ABSENT = 'apple_nonce_absent';
const FORBIDDEN = new Set(['identity_mismatch', 'replayed', 'session_older_than_token', 'not_anonymous']);

export interface BindDeps {
  env: (name: string) => string | undefined;
  serviceClient: (url: string, serviceKey: string) => SupabaseClient;
  keys: KeySource;
  now: () => number;
}

interface BindRequest {
  app: string;
  token: { provider: Provider; idToken: string; nonce: string | undefined } | null;
}

interface Caller {
  uid: string;
  sessionId: string;
  isAnonymous: boolean;
}

interface RpcArgs {
  p_user_id: string;
  p_session_id: string;
  p_app: string;
  p_evidence: 'id_token_aud' | 'asserted';
  p_provider: Provider | null;
  p_sub: string | null;
  p_iat: string | null;
  p_replay_key: string | null;
  p_replay_expires_at: string | null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

/** The uid and a code: never a token. */
function logCode(code: string, uid?: string): void {
  console.warn(`bind-session: ${code}`, uid ?? '');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The request, or null when it is not a well-formed bind request. */
export function parseBindRequest(body: unknown): BindRequest | null {
  if (!isObject(body)) return null;
  const { app, provider, id_token: idToken, nonce } = body;
  if (typeof app !== 'string' || !BINDABLE_APPS.has(app)) return null;
  if (provider === undefined && idToken === undefined && nonce === undefined) return { app, token: null };
  if (typeof provider !== 'string' || !(PROVIDERS as readonly string[]).includes(provider)) return null;
  if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > MAX_ID_TOKEN_LENGTH) return null;
  if (nonce !== undefined && (typeof nonce !== 'string' || nonce.length === 0 || nonce.length > MAX_NONCE_LENGTH)) {
    return null;
  }
  return { app, token: { provider: provider as Provider, idToken, nonce } };
}

/**
 * The apps APPLE_NONCE_REQUIRED_APPS names: a comma list, case and whitespace tolerated, names
 * that are not apps dropped. Unset or empty means no app, the pre-1.0.4 path open.
 */
export function nonceRequiredAppsFrom(value: string | undefined): NonceRequiredApps {
  const names = (value ?? '').split(',').map((name) => name.trim().toLowerCase());
  return new Set(names.filter((name): name is BoundApp => (BOUND_APPS as readonly string[]).includes(name)));
}

function bearerToken(header: string | null): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match ? match[1] : null;
}

/** Statuses that say GoTrue did not judge the JWT: request timeout, rate limited. */
const TRANSIENT_AUTH_STATUSES = new Set([0, 408, 429]);

/**
 * GoTrue could not answer, as opposed to refusing: no response, 5xx, 408, 429, a retryable fetch
 * error, or a body supabase-js could not parse (AuthUnknownError, which has no status: a proxy's
 * HTML page, say). A definite 4xx refusal (401, 403, session_not_found) is not transient.
 */
function isTransientAuthError(error: unknown): boolean {
  if (isAuthRetryableFetchError(error)) return true;
  if (isAuthError(error) && error.name === 'AuthUnknownError') return true;
  const status = isObject(error) ? error.status : undefined;
  return typeof status === 'number' && (TRANSIENT_AUTH_STATUSES.has(status) || status >= 500);
}

/**
 * The verified caller; null when the JWT is refused (401); 'unavailable' when getUser could not
 * check it (503). sub and session_id come from the JWT getUser accepted.
 */
async function callerFrom(admin: SupabaseClient, jwt: string): Promise<Caller | null | 'unavailable'> {
  let user: { id: string; is_anonymous?: boolean } | null;
  try {
    const { data, error } = await admin.auth.getUser(jwt);
    if (error) return isTransientAuthError(error) ? 'unavailable' : null;
    if (!data?.user) return null;
    user = data.user;
  } catch {
    // A thrown getUser is a network or runtime failure, never a verdict on the JWT.
    return 'unavailable';
  }
  let claims: Record<string, unknown>;
  try {
    claims = decodeJwt(jwt);
  } catch {
    return null;
  }
  const { sub, session_id: sessionId } = claims;
  if (typeof sub !== 'string' || sub !== user.id) return null;
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
  return { uid: user.id, sessionId, isAnonymous: user.is_anonymous === true };
}

async function readBody(req: Request): Promise<unknown> {
  try {
    return JSON.parse(await req.text());
  } catch {
    return undefined;
  }
}

/** The rpc arguments for an id_token bind, or a 403 response. */
async function tokenArgs(
  deps: BindDeps,
  caller: Caller,
  request: BindRequest & { token: NonNullable<BindRequest['token']> },
): Promise<RpcArgs | Response> {
  const { provider, idToken, nonce } = request.token;
  const nowMs = deps.now();
  const required = nonceRequiredAppsFrom(deps.env(NONCE_REQUIRED_APPS_ENV));
  const verdict = await verifyIdToken(provider, idToken, nonce, deps.keys, nowMs, required);
  if (!verdict.ok) {
    if (verdict.error === 'provider_keys_unavailable') {
      logCode(`provider_keys_unavailable ${provider}`, caller.uid);
      return json({ error: verdict.error }, 503);
    }
    logCode(verdict.error, caller.uid);
    return json({ error: verdict.error }, 403);
  }
  if (verdict.app !== request.app) {
    logCode('app_mismatch', caller.uid);
    return json({ error: 'app_mismatch' }, 403);
  }
  if (verdict.nonceAbsent) logCode(APPLE_NONCE_ABSENT, caller.uid);
  const replayKey = await replayKeyOf(idToken);
  if (replayKey === null) return json({ error: 'token_invalid' }, 403);
  return {
    p_user_id: caller.uid,
    p_session_id: caller.sessionId,
    p_app: verdict.app,
    p_evidence: 'id_token_aud',
    p_provider: provider,
    p_sub: verdict.sub,
    p_iat: new Date(verdict.iatSeconds * 1000).toISOString(),
    // bytea through PostgREST: the hex text form.
    p_replay_key: `\\x${replayKey}`,
    p_replay_expires_at: replayExpiresAt(verdict.expSeconds, nowMs),
  };
}

function assertedArgs(caller: Caller, app: string): RpcArgs {
  return {
    p_user_id: caller.uid,
    p_session_id: caller.sessionId,
    p_app: app,
    p_evidence: 'asserted',
    p_provider: null,
    p_sub: null,
    p_iat: null,
    p_replay_key: null,
    p_replay_expires_at: null,
  };
}

/** Run the bind and turn its status into the response. */
async function bind(admin: SupabaseClient, args: RpcArgs): Promise<Response> {
  let result: { data: unknown; error: { code?: string } | null };
  try {
    result = await admin.rpc('bind_session_app', args);
  } catch {
    logCode('rpc_threw', args.p_user_id);
    return json({ error: 'internal' }, 500);
  }
  if (result.error) {
    logCode(`rpc_failed ${result.error.code ?? 'unknown'}`, args.p_user_id);
    return json({ error: 'internal' }, 500);
  }
  const data = isObject(result.data) ? result.data : {};
  const status = typeof data.status === 'string' ? data.status : 'missing';
  if (BOUND.has(status)) {
    return json({ app: data.app ?? args.p_app, evidence: data.evidence ?? args.p_evidence, status });
  }
  if (status === 'conflict') return json({ error: 'conflict' }, 409);
  if (FORBIDDEN.has(status)) {
    logCode(status, args.p_user_id);
    return json({ error: status }, 403);
  }
  if (status === 'session_gone') return json({ error: 'session_gone' }, 401);
  // 'invalid' means this function and the SQL disagree about a valid request: a bug, not the caller.
  logCode(`rpc_status ${status}`, args.p_user_id);
  return json({ error: 'internal' }, 500);
}

export function createHandler(deps: BindDeps): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    const jwt = bearerToken(req.headers.get('Authorization'));
    if (jwt === null) return json({ error: 'not_authenticated' }, 401);

    const url = deps.env('SUPABASE_URL');
    const serviceKey = deps.env('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) return json({ error: 'server_misconfigured' }, 500);

    const admin = deps.serviceClient(url, serviceKey);
    const caller = await callerFrom(admin, jwt);
    if (caller === 'unavailable') {
      logCode('auth_unavailable');
      return json({ error: 'auth_unavailable' }, 503);
    }
    if (caller === null) return json({ error: 'not_authenticated' }, 401);

    const request = parseBindRequest(await readBody(req));
    if (request === null) return json({ error: 'invalid_body' }, 400);

    if (request.token === null) {
      // The SQL re-reads is_anonymous; refusing here just saves the round trip.
      if (!caller.isAnonymous) return json({ error: 'not_anonymous' }, 403);
      return bind(admin, assertedArgs(caller, request.app));
    }
    const args = await tokenArgs(deps, caller, { ...request, token: request.token });
    return args instanceof Response ? args : bind(admin, args);
  };
}

/** The deployed dependencies: real env, service client, the providers' remote key sets, clock. */
export function defaultDeps(): BindDeps {
  return {
    env: (name) => Deno.env.get(name),
    serviceClient: (url, serviceKey) => createClient(url, serviceKey, { auth: { persistSession: false } }),
    keys: remoteKeys,
    now: () => Date.now(),
  };
}
