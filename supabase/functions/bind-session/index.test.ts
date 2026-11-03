// bind-session (GOO-855). No test reaches Apple, Google or Supabase: every id_token is signed here
// with a key generated in this file and checked against a local JWKS, and the service-role client
// is a fake whose rpc('bind_session_app') follows the SQL contract in
// migrations/20261007000110_session_apps.sql (the pgTAP suite tests the SQL itself).
import { assert, assertEquals, assertNotEquals } from 'jsr:@std/assert@1';
import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthUnknownError,
  createClient,
  type SupabaseClient,
} from '@supabase/supabase-js';
import {
  base64url,
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  errors,
  exportJWK,
  generateKeyPair,
  type JWK,
  type JWTPayload,
  SignJWT,
} from 'jose';
import { type BindDeps, createHandler, nonceRequiredAppsFrom } from './handler.ts';
import { appleAppFor,
  APPLE_BUNDLE_ID,
  GOOGLE_WEB_CLIENT_ID,
  SHANKS_APPLE_BUNDLE_ID,
  BECOMINGONE_APPLE_BUNDLE_ID,
  SIMPLERITUALS_APPLE_BUNDLE_ID,
  ROSTER_APPLE_BUNDLE_ID,
  GOOGLE_AZP_APPS,
  type KeySource,
  type Provider,
  replayExpiresAt,
  replayKeyOf,
  sha256Hex,
} from './verify.ts';

// ---------------------------------------------------------------------------------------------
// Fixtures. Synthetic ids only.

const NOW = Date.parse('2026-10-07T12:00:00Z');
const NOW_S = Math.floor(NOW / 1000);
const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';
const SESSION_A = '10000000-0000-4000-8000-00000000000a';
const SESSION_A2 = '10000000-0000-4000-8000-0000000000a2';
const SESSION_B = '10000000-0000-4000-8000-00000000000b';
const APPLE_SUB_A = '000111.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.0001';
const GOOGLE_SUB_A = '100000000000000000001';
const GOOGLE_SUB_B = '100000000000000000002';

const GOOGLE_IOS_AZP = '775330661162-uue2tvqeb5qt55s00ijc2phnulaq83oc.apps.googleusercontent.com';
const GOOGLE_ANDROID_AZP = '775330661162-9husb9eos31o6c30rk0oqhfse2nplqb3.apps.googleusercontent.com';
const GOOGLE_ANDROID_AZP_2 = '775330661162-ap0tu4g7mf3m6l3fr40l892klcdnijv6.apps.googleusercontent.com';
// BecomingOne shares GoodParts' web client id, so its Google tokens carry the same aud and only azp
// tells them apart (BOI-24). Its iOS client: apps/becomingone GoogleService-Info.plist CLIENT_ID
// (= app.json iosUrlScheme). Its google-services.json lists no Android oauth_client.
const BECOMINGONE_IOS_AZP = '775330661162-jivjkmb1secj53cf1rkeuvnarce0nbig.apps.googleusercontent.com';
// Simple Rituals' iOS client (bundle_id com.feelingmindful.simplerituals in apps/becomingone's
// google-services.json). Simple Rituals is Apple-only (GOO-822), so no app takes its Google tokens.
const SIMPLERITUALS_IOS_AZP = '775330661162-i35bukia4je0e2ab6chsbki9lj99lool.apps.googleusercontent.com';
/** An azp no app config lists, shaped like an Android client: refused for every app. */
const UNLISTED_AZP = '775330661162-unlistedunlistedunlistedunlisted0.apps.googleusercontent.com';

// Shanks Awareness Training (GOO-1009): its iOS bundle id, which is the aud of its native Apple
// tokens. Source: apps/shanks-awareness/app.json ios.bundleIdentifier. Shanks has no Google config.
const SHANKS_BUNDLE_ID = 'com.feelingmindful.awareness';
const BECOMINGONE_BUNDLE_ID = 'com.feelingmindful.becomingone';
// Simple Rituals (SIM-236). Source: apps/simplerituals/app.json ios.bundleIdentifier.
const SIMPLERITUALS_BUNDLE_ID = 'com.feelingmindful.simplerituals';
// The Roster (decision 038). Source: apps/roster/app.json ios.bundleIdentifier.
const ROSTER_BUNDLE_ID = 'com.feelingmindful.roster';
const APPLE_SERVICES_ID = 'com.feelingmindful.goodparts.auth';

const ENV: Record<string, string> = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
};

interface Keys {
  apple: { privateKey: CryptoKey; jwk: JWK };
  google: { privateKey: CryptoKey; jwk: JWK };
}

async function keyFor(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  return { privateKey, jwk };
}

const KEYS: Keys = { apple: await keyFor('apple-test-key'), google: await keyFor('google-test-key') };

/** Each provider's own key set, as in production. */
const localKeys: KeySource = (provider: Provider) => createLocalJWKSet({ keys: [KEYS[provider].jwk] });
/** Both keys in both sets, so a token that fails must fail on its claims, not its signature. */
const sharedKeys: KeySource = () => createLocalJWKSet({ keys: [KEYS.apple.jwk, KEYS.google.jwk] });

function appleClaims(overrides: JWTPayload = {}): JWTPayload {
  return {
    iss: 'https://appleid.apple.com',
    aud: APPLE_BUNDLE_ID,
    sub: APPLE_SUB_A,
    iat: NOW_S - 30,
    exp: NOW_S + 600,
    ...overrides,
  };
}

function googleClaims(overrides: JWTPayload = {}): JWTPayload {
  return {
    iss: 'https://accounts.google.com',
    aud: GOOGLE_WEB_CLIENT_ID,
    azp: GOOGLE_IOS_AZP,
    sub: GOOGLE_SUB_A,
    iat: NOW_S - 30,
    exp: NOW_S + 3600,
    ...overrides,
  };
}

async function sign(signer: Provider, claims: JWTPayload): Promise<string> {
  const key = KEYS[signer];
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: key.jwk.kid })
    .sign(key.privateKey);
}

const appleToken = (overrides: JWTPayload = {}) => sign('apple', appleClaims(overrides));
const googleToken = (overrides: JWTPayload = {}) => sign('google', googleClaims(overrides));

/** A caller access token. getUser is faked, so only its payload matters. */
function callerJwt(payload: Record<string, unknown>): string {
  const enc = (value: unknown) => base64url.encode(new TextEncoder().encode(JSON.stringify(value)));
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}.c2lnbmF0dXJl`;
}

// ---------------------------------------------------------------------------------------------
// A fake database that answers rpc('bind_session_app') the way the SQL contract says it does.

interface Session {
  user_id: string;
  created_at: number;
  not_after: number | null;
}
interface BindRow {
  app: string;
  evidence: string;
  user_id: string;
}
interface Db {
  sessions: Map<string, Session>;
  anonymous: Map<string, boolean>;
  identities: { user_id: string; provider: string; provider_id: string }[];
  sessionApps: Map<string, BindRow>;
  replay: Map<string, string>;
}

function seed(): Db {
  return {
    sessions: new Map([
      [SESSION_A, { user_id: USER_A, created_at: NOW - 5_000, not_after: null }],
      [SESSION_A2, { user_id: USER_A, created_at: NOW - 4_000, not_after: null }],
      [SESSION_B, { user_id: USER_B, created_at: NOW - 5_000, not_after: null }],
    ]),
    anonymous: new Map([[USER_A, false], [USER_B, false]]),
    identities: [
      { user_id: USER_A, provider: 'apple', provider_id: APPLE_SUB_A },
      { user_id: USER_A, provider: 'google', provider_id: GOOGLE_SUB_A },
      { user_id: USER_B, provider: 'google', provider_id: GOOGLE_SUB_B },
    ],
    sessionApps: new Map(),
    replay: new Map(),
  };
}

type Args = Record<string, unknown>;
const VERIFIED = new Set(['id_token_aud', 'app_attest', 'play_integrity']);

function bindSessionApp(db: Db, a: Args): { status: string; app: string | null; evidence: string | null } {
  const out = (status: string, row?: BindRow) => ({ status, app: row?.app ?? null, evidence: row?.evidence ?? null });
  const idToken = a.p_evidence === 'id_token_aud';
  if (!['id_token_aud', 'asserted'].includes(String(a.p_evidence))) return out('invalid');
  if (idToken && (!a.p_provider || !a.p_sub || !a.p_iat || !a.p_replay_key || !a.p_replay_expires_at)) {
    return out('invalid');
  }
  const session = db.sessions.get(String(a.p_session_id));
  if (!session || session.user_id !== a.p_user_id || (session.not_after !== null && session.not_after <= NOW)) {
    return out('session_gone');
  }
  if (!idToken && db.anonymous.get(String(a.p_user_id)) !== true) return out('not_anonymous');
  if (idToken) {
    const known = db.identities.some((i) =>
      i.user_id === a.p_user_id && i.provider === a.p_provider && i.provider_id === a.p_sub
    );
    if (!known) return out('identity_mismatch');
    if (session.created_at < Date.parse(String(a.p_iat)) - 60_000) return out('session_older_than_token');
    const seen = db.replay.get(String(a.p_replay_key));
    if (seen !== undefined && seen !== a.p_session_id) return out('replayed');
    db.replay.set(String(a.p_replay_key), String(a.p_session_id));
  }
  const existing = db.sessionApps.get(String(a.p_session_id));
  if (!existing) {
    const row = { app: String(a.p_app), evidence: String(a.p_evidence), user_id: String(a.p_user_id) };
    db.sessionApps.set(String(a.p_session_id), row);
    return out('bound', row);
  }
  if (existing.app !== a.p_app) return out('conflict', existing);
  if (existing.evidence === 'asserted' && VERIFIED.has(String(a.p_evidence))) {
    existing.evidence = String(a.p_evidence);
    return out('upgraded', existing);
  }
  return out('already_bound', existing);
}

interface FakeOptions {
  user?: { id: string; is_anonymous?: boolean } | null;
  getUserFails?: boolean;
  /** Replaces getUser's answer outright: a result, or a throw. */
  getUser?: () => Promise<{ data: { user: unknown }; error: unknown }>;
  rpc?: (name: string, args: Args) => { data: unknown; error: unknown };
}

function fakeService(db: Db, options: FakeOptions) {
  const rpcs: { name: string; args: Args }[] = [];
  const jwts: string[] = [];
  const client = {
    rpc: (name: string, args: Args) => {
      rpcs.push({ name, args });
      if (options.rpc) return Promise.resolve(options.rpc(name, args));
      if (name !== 'bind_session_app') return Promise.resolve({ data: null, error: { code: '42883' } });
      return Promise.resolve({ data: bindSessionApp(db, args), error: null });
    },
    auth: {
      getUser: (jwt?: string) => {
        jwts.push(String(jwt));
        if (options.getUser) return options.getUser();
        if (options.getUserFails) return Promise.resolve({ data: { user: null }, error: { message: 'bad jwt' } });
        const user = options.user === undefined ? { id: USER_A, is_anonymous: false } : options.user;
        return Promise.resolve({ data: { user }, error: null });
      },
    },
  };
  return { client: client as unknown as SupabaseClient, rpcs, jwts };
}

interface Setup extends FakeOptions {
  db?: Db;
  keys?: KeySource;
  env?: Record<string, string>;
}

function setup(options: Setup = {}) {
  const db = options.db ?? seed();
  const service = fakeService(db, options);
  const deps: BindDeps = {
    env: (name) => (options.env ?? ENV)[name],
    serviceClient: () => service.client,
    keys: options.keys ?? localKeys,
    now: () => NOW,
  };
  return { handler: createHandler(deps), db, service };
}

function bindRequest(body: unknown, caller: { sub?: string; session_id?: string } | string | null = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (caller !== null) {
    const jwt = typeof caller === 'string'
      ? caller
      : callerJwt({ sub: caller.sub ?? USER_A, session_id: caller.session_id ?? SESSION_A, role: 'authenticated' });
    headers.Authorization = `Bearer ${jwt}`;
  }
  return new Request('https://example.supabase.co/functions/v1/bind-session', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function call(handler: (req: Request) => Promise<Response>, req: Request) {
  const res = await handler(req);
  return { status: res.status, body: await res.json(), headers: res.headers };
}

// ---------------------------------------------------------------------------------------------
// Transport, CORS and the caller.

Deno.test('OPTIONS answers the CORS preflight and other methods are refused', async () => {
  const { handler } = setup();
  const pre = await handler(new Request('https://x/bind-session', { method: 'OPTIONS' }));
  assertEquals(pre.status, 200);
  assertEquals(pre.headers.get('Access-Control-Allow-Origin'), '*');
  assert(pre.headers.get('Access-Control-Allow-Headers')?.includes('authorization'));
  await pre.body?.cancel();
  const get = await call(handler, new Request('https://x/bind-session', { method: 'GET' }));
  assertEquals(get.status, 405);
});

Deno.test('a missing or malformed Authorization header is 401 and never reaches the rpc', async () => {
  const { handler, service } = setup();
  assertEquals((await call(handler, bindRequest({ app: 'goodparts' }, null))).status, 401);
  const basic = bindRequest({ app: 'goodparts' });
  basic.headers.set('Authorization', 'Basic abc');
  assertEquals((await call(handler, basic)).status, 401);
  assertEquals(service.rpcs.length, 0);
});

Deno.test('a caller JWT that getUser rejects is 401', async () => {
  for (const options of [{ getUserFails: true }, { user: null }]) {
    const { handler, service } = setup(options);
    const res = await call(handler, bindRequest({ app: 'goodparts' }));
    assertEquals(res.status, 401);
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('getUser refusing the JWT outright (401 or 403) is 401 not_authenticated', async () => {
  for (const status of [401, 403]) {
    const { handler, service } = setup({
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('invalid JWT', status, 'bad_jwt') }),
    });
    const res = await call(handler, bindRequest({ app: 'goodparts' }));
    assertEquals(res.status, 401, String(status));
    assertEquals(res.body, { error: 'not_authenticated' });
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('getUser failing transiently is 503 auth_unavailable, not a dead session', async () => {
  // The client retries a 503; a 401 reads as signed out, and the bind would never be retried
  // inside the token's ten minutes.
  const failures: { name: string; getUser: () => Promise<{ data: { user: unknown }; error: unknown }> }[] = [
    { name: 'throws', getUser: () => Promise.reject(new TypeError('error sending request')) },
    {
      name: 'AuthRetryableFetchError',
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthRetryableFetchError('fetch failed', 0) }),
    },
    {
      name: 'status 0',
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('no response', 0, undefined) }),
    },
    {
      name: 'status 500',
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('upstream', 500, undefined) }),
    },
    {
      name: 'status 503',
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('upstream', 503, undefined) }),
    },
  ];
  for (const { name, getUser } of failures) {
    const { handler, service } = setup({ getUser });
    const res = await call(handler, bindRequest({ app: 'goodparts' }));
    assertEquals(res.status, 503, name);
    assertEquals(res.body, { error: 'auth_unavailable' }, name);
    assertEquals(service.rpcs.length, 0);
  }
});

/** A handler whose service client is the real supabase-js client, with GoTrue answering `reply`. */
function realClientHandler(reply: () => Response) {
  const paths: string[] = [];
  const deps: BindDeps = {
    env: (name) => ENV[name],
    serviceClient: (url, serviceKey) =>
      createClient(url, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: {
          fetch: (input: RequestInfo | URL) => {
            paths.push(new URL(input instanceof Request ? input.url : input).pathname);
            return Promise.resolve(reply());
          },
        },
      }),
    keys: localKeys,
    now: () => NOW,
  };
  return { handler: createHandler(deps), paths };
}

const goTrueJson = (status: number, body: Record<string, unknown>) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.test('GoTrue rate limiting, timing out or answering unparseably is 503 auth_unavailable (real client)', async () => {
  // A 429 or 408 says nothing about the JWT, and a body that is not JSON (a proxy's HTML page)
  // surfaces as AuthUnknownError with no status: none of them is a refusal to read as signed out.
  const replies: { name: string; reply: () => Response }[] = [
    { name: '429', reply: goTrueJson(429, { code: 429, error_code: 'over_request_rate_limit', msg: 'slow down' }) },
    { name: '408', reply: goTrueJson(408, { code: 408, error_code: 'request_timeout', msg: 'timed out' }) },
    {
      name: 'non-JSON 4xx',
      reply: () => new Response('<html><body>Bad Request</body></html>', { status: 400, headers: { 'Content-Type': 'text/html' } }),
    },
  ];
  for (const { name, reply } of replies) {
    const { handler, paths } = realClientHandler(reply);
    const res = await call(handler, bindRequest({ app: 'goodparts' }));
    assertEquals(res.status, 503, name);
    assertEquals(res.body, { error: 'auth_unavailable' }, name);
    assertEquals(paths, ['/auth/v1/user'], name);
  }
});

Deno.test('an AuthUnknownError from getUser (no status) is 503 auth_unavailable', async () => {
  const { handler } = setup({
    getUser: () =>
      Promise.resolve({ data: { user: null }, error: new AuthUnknownError('Unexpected token <', new SyntaxError()) }),
  });
  const res = await call(handler, bindRequest({ app: 'goodparts' }));
  assertEquals(res.status, 503);
  assertEquals(res.body, { error: 'auth_unavailable' });
});

Deno.test('GoTrue refusing the JWT (401, 403, session_not_found) stays 401 not_authenticated (real client)', async () => {
  const replies: { name: string; reply: () => Response }[] = [
    { name: '401', reply: goTrueJson(401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' }) },
    { name: '403', reply: goTrueJson(403, { code: 403, error_code: 'bad_jwt', msg: 'invalid claim' }) },
    {
      name: 'session_not_found',
      reply: goTrueJson(403, { code: 403, error_code: 'session_not_found', msg: 'Session not found' }),
    },
  ];
  for (const { name, reply } of replies) {
    const { handler, paths } = realClientHandler(reply);
    const res = await call(handler, bindRequest({ app: 'goodparts' }));
    assertEquals(res.status, 401, name);
    assertEquals(res.body, { error: 'not_authenticated' }, name);
    assertEquals(paths, ['/auth/v1/user'], name);
  }
});

Deno.test('getUser verifies the very JWT whose payload supplies sub and session_id', async () => {
  const { handler, service } = setup({ user: { id: USER_A, is_anonymous: true } });
  const jwt = callerJwt({ sub: USER_A, session_id: SESSION_A, role: 'authenticated' });
  await call(handler, bindRequest({ app: 'goodparts' }, jwt));
  assertEquals(service.jwts, [jwt]);
  assertEquals(service.rpcs[0].args.p_user_id, USER_A);
  assertEquals(service.rpcs[0].args.p_session_id, SESSION_A);
});

Deno.test('caller JWT whose sub is not the getUser user is 401', async () => {
  const { handler, service } = setup({ user: { id: USER_A, is_anonymous: true } });
  const res = await call(handler, bindRequest({ app: 'goodparts' }, { sub: USER_B }));
  assertEquals(res.status, 401);
  assertEquals(service.rpcs.length, 0);
});

Deno.test('caller JWT without a uuid session_id is 401', async () => {
  for (const jwt of [callerJwt({ sub: USER_A }), callerJwt({ sub: USER_A, session_id: 'nope' }), 'not.a.jwt']) {
    const { handler, service } = setup({ user: { id: USER_A, is_anonymous: true } });
    assertEquals((await call(handler, bindRequest({ app: 'goodparts' }, jwt))).status, 401, jwt);
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('uid, session_id and sub in the body are ignored', async () => {
  const { handler, service } = setup({ user: { id: USER_A, is_anonymous: true } });
  await call(
    handler,
    bindRequest({ app: 'goodparts', user_id: USER_B, session_id: SESSION_B, sub: GOOGLE_SUB_B }),
  );
  assertEquals(service.rpcs[0].args.p_user_id, USER_A);
  assertEquals(service.rpcs[0].args.p_session_id, SESSION_A);
});

Deno.test('a body that is not a valid bind request is 400', async () => {
  const bad: unknown[] = [
    'not json',
    null,
    [],
    {},
    { app: 'SimpleRituals' },
    { app: 'BecomingOne' },
    { app: 'simplerituals', provider: 'google' },
    { app: 'Shanks' },
    { app: 'becomingone', provider: 'google' },
    { app: 'shanks', provider: 'apple' },
    { app: 'goodparts', provider: 'apple' },
    { app: 'goodparts', id_token: 'x.y.z' },
    { app: 'goodparts', provider: 'facebook', id_token: 'x.y.z' },
    { app: 'goodparts', provider: 'apple', id_token: 42 },
    { app: 'goodparts', provider: 'apple', id_token: 'x.y.z', nonce: 7 },
    { app: 'goodparts', provider: 'apple', id_token: 'x'.repeat(20_000) },
  ];
  for (const body of bad) {
    const { handler, service } = setup({ user: { id: USER_A, is_anonymous: true } });
    const res = await call(handler, bindRequest(typeof body === 'string' ? body : body));
    assertEquals(res.status, 400, JSON.stringify(body));
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('missing server config is 500 server_misconfigured', async () => {
  const { handler } = setup({ env: {} });
  const res = await call(handler, bindRequest({ app: 'goodparts' }));
  assertEquals(res.status, 500);
  assertEquals(res.body, { error: 'server_misconfigured' });
});

// ---------------------------------------------------------------------------------------------
// The asserted path.

Deno.test('an anonymous caller binds by assertion: 200 bound, evidence asserted, no token fields', async () => {
  const db = seed();
  db.anonymous.set(USER_A, true);
  const { handler, service } = setup({ db, user: { id: USER_A, is_anonymous: true } });
  const res = await call(handler, bindRequest({ app: 'goodparts' }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'goodparts', evidence: 'asserted', status: 'bound' });
  assertEquals(service.rpcs[0].name, 'bind_session_app');
  assertEquals(service.rpcs[0].args, {
    p_user_id: USER_A,
    p_session_id: SESSION_A,
    p_app: 'goodparts',
    p_evidence: 'asserted',
    p_provider: null,
    p_sub: null,
    p_iat: null,
    p_replay_key: null,
    p_replay_expires_at: null,
  });
  // Binding the same session again changes nothing.
  const again = await call(handler, bindRequest({ app: 'goodparts' }));
  assertEquals(again.body.status, 'already_bound');
});

Deno.test('a non-anonymous caller cannot bind by assertion: 403 not_anonymous', async () => {
  const { handler, service, db } = setup({ user: { id: USER_A, is_anonymous: false } });
  const res = await call(handler, bindRequest({ app: 'goodparts' }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'not_anonymous' });
  assertEquals(service.rpcs.length, 0);
  assertEquals(db.sessionApps.size, 0);
});

Deno.test('the SQL re-check of is_anonymous is honoured: rpc not_anonymous is 403', async () => {
  // getUser said anonymous, but the user was upgraded since (the SQL re-reads it live).
  const { handler } = setup({ user: { id: USER_A, is_anonymous: true } });
  const res = await call(handler, bindRequest({ app: 'goodparts' }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'not_anonymous' });
});

// ---------------------------------------------------------------------------------------------
// The id_token path: provider tuples.

Deno.test('a GoodParts Apple token binds: 200 bound, evidence id_token_aud, full rpc args', async () => {
  const { handler, service, db } = setup();
  const token = await appleToken();
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'goodparts', evidence: 'id_token_aud', status: 'bound' });
  const args = service.rpcs[0].args;
  assertEquals(args.p_user_id, USER_A);
  assertEquals(args.p_session_id, SESSION_A);
  assertEquals(args.p_app, 'goodparts');
  assertEquals(args.p_evidence, 'id_token_aud');
  assertEquals(args.p_provider, 'apple');
  assertEquals(args.p_sub, APPLE_SUB_A);
  assertEquals(args.p_iat, new Date((NOW_S - 30) * 1000).toISOString());
  assert(/^\\x[0-9a-f]{64}$/.test(String(args.p_replay_key)), String(args.p_replay_key));
  assertEquals(args.p_replay_expires_at, new Date((NOW_S + 600 + 60) * 1000).toISOString());
  assertEquals(db.sessionApps.get(SESSION_A)?.evidence, 'id_token_aud');
});

Deno.test('GoodParts Google tokens bind from every GoodParts azp', async () => {
  for (const azp of [GOOGLE_IOS_AZP, GOOGLE_ANDROID_AZP, GOOGLE_ANDROID_AZP_2]) {
    const { handler } = setup();
    const token = await googleToken({ azp });
    const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
    assertEquals(res.status, 200, azp);
    assertEquals(res.body.status, 'bound');
  }
});

Deno.test('Google accepts both of its issuer spellings', async () => {
  const { handler } = setup();
  const token = await googleToken({ iss: 'accounts.google.com' });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
  assertEquals(res.status, 200);
});

Deno.test('cross-app tokens are refused with 403 and write nothing', async () => {
  const cases: { provider: Provider; token: string; error: string }[] = [
    { provider: 'google', token: await googleToken({ azp: BECOMINGONE_IOS_AZP }), error: 'app_mismatch' },
    { provider: 'google', token: await googleToken({ azp: SIMPLERITUALS_IOS_AZP }), error: 'token_wrong_azp' },
    { provider: 'google', token: await googleToken({ azp: UNLISTED_AZP }), error: 'token_wrong_azp' },
    { provider: 'google', token: await googleToken({ azp: undefined }), error: 'token_wrong_azp' },
    // GoodParts never produces its iOS client id as aud; only the web client id is accepted.
    { provider: 'google', token: await googleToken({ aud: GOOGLE_IOS_AZP }), error: 'token_wrong_audience' },
    {
      provider: 'google',
      token: await googleToken({ aud: [GOOGLE_WEB_CLIENT_ID, 'other'] }),
      error: 'token_wrong_audience',
    },
    // The Services ID used for web sign-in with Apple is not this app.
    { provider: 'apple', token: await appleToken({ aud: 'com.feelingmindful.goodparts.auth' }), error: 'token_wrong_audience' },
    { provider: 'apple', token: await appleToken({ aud: 'com.feelingmindful.becomingone' }), error: 'app_mismatch' },
    { provider: 'apple', token: await appleToken({ aud: SIMPLERITUALS_BUNDLE_ID }), error: 'app_mismatch' },
  ];
  for (const { provider, token, error } of cases) {
    const { handler, service, db } = setup();
    const res = await call(handler, bindRequest({ app: 'goodparts', provider, id_token: token }));
    assertEquals(res.status, 403, error);
    assertEquals(res.body, { error }, error);
    assertEquals(service.rpcs.length, 0);
    assertEquals(db.sessionApps.size, 0);
  }
});

Deno.test('the issuer is chosen by provider, never by the token: a Google token sent as apple is 403', async () => {
  // Production key sets differ, so the signature alone would fail. With both keys trusted for both
  // providers the token can only fail on Apple's fixed iss and aud.
  for (const keys of [localKeys, sharedKeys]) {
    const { handler, service } = setup({ keys });
    const token = await googleToken();
    const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
    assertEquals(res.status, 403);
    assertEquals(service.rpcs.length, 0);
  }
  // And a token claiming Apple's issuer, signed with the Google key and sent as google, fails too.
  const { handler } = setup({ keys: sharedKeys });
  const token = await googleToken({ iss: 'https://appleid.apple.com' });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'token_wrong_issuer' });
});

Deno.test('Apple has exactly one issuer', async () => {
  const { handler } = setup();
  const token = await appleToken({ iss: 'appleid.apple.com' });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'token_wrong_issuer' });
});

Deno.test('alg none and HS256 tokens are refused', async () => {
  const enc = (value: unknown) => base64url.encode(new TextEncoder().encode(JSON.stringify(value)));
  const none = `${enc({ alg: 'none', typ: 'JWT' })}.${enc(appleClaims())}.`;
  const hs256 = await new SignJWT(appleClaims())
    .setProtectedHeader({ alg: 'HS256', kid: 'apple-test-key' })
    .sign(new TextEncoder().encode('a-shared-secret-of-at-least-32-bytes!!'));
  for (const token of [none, hs256]) {
    const { handler, service } = setup();
    const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
    assertEquals(res.status, 403);
    assertEquals(res.body, { error: 'token_invalid' });
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('only RS256 is accepted: a PS256 token from a key in the provider set is 403 token_invalid', async () => {
  // jose would verify this token if the algorithms pin were dropped: the key is in Apple's set and
  // its JWK names PS256. Only `algorithms: ['RS256']` refuses it.
  const { privateKey, publicKey } = await generateKeyPair('PS256', { extractable: true });
  const ps256Jwk = { ...(await exportJWK(publicKey)), kid: 'apple-ps256-key', alg: 'PS256', use: 'sig' };
  const keys: KeySource = (provider) => createLocalJWKSet({ keys: [KEYS[provider].jwk, ps256Jwk] });
  const token = await new SignJWT(appleClaims())
    .setProtectedHeader({ alg: 'PS256', kid: 'apple-ps256-key' })
    .sign(privateKey);
  const { handler, service } = setup({ keys });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'token_invalid' });
  assertEquals(service.rpcs.length, 0);
});

Deno.test('a token signed by a key outside the provider set is 403 token_invalid', async () => {
  const stranger = await keyFor('apple-test-key');
  const token = await new SignJWT(appleClaims())
    .setProtectedHeader({ alg: 'RS256', kid: 'apple-test-key' })
    .sign(stranger.privateKey);
  const { handler } = setup();
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'token_invalid' });
});

Deno.test('an expired token is 403 token_expired', async () => {
  const { handler } = setup();
  const token = await appleToken({ iat: NOW_S - 300, exp: NOW_S - 120 });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'token_expired' });
});

Deno.test('a token older than ten minutes is 403 token_too_old even when unexpired', async () => {
  const { handler } = setup();
  const token = await googleToken({ iat: NOW_S - 11 * 60 - 61, exp: NOW_S + 3600 });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'token_too_old' });
});

Deno.test('token age is checked at its boundary: 600 s plus the 60 s clock tolerance', async () => {
  // jose refuses a token when age - clockTolerance > maxTokenAge, so the last accepted age is 660 s.
  // 660 accepted and 661 refused pin the sum exactly: a second looser or tighter fails one of them.
  const cases = [
    { age: 600 + 60 - 1, status: 200 },
    { age: 600 + 60, status: 200 },
    { age: 600 + 60 + 1, status: 403, error: 'token_too_old' },
  ];
  for (const { age, status, error } of cases) {
    const { handler } = setup();
    const token = await googleToken({ iat: NOW_S - age, exp: NOW_S + 3600 });
    const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
    assertEquals(res.status, status, `age ${age}`);
    if (error) assertEquals(res.body, { error }, `age ${age}`);
  }
});

Deno.test('a token missing iat, exp or sub is refused', async () => {
  for (const missing of ['iat', 'exp', 'sub']) {
    const { handler, service } = setup();
    const token = await appleToken({ [missing]: undefined });
    const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
    assertEquals(res.status, 403, missing);
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('a provider key set that cannot be fetched is 503 provider_keys_unavailable, not a refused token', async () => {
  // What createRemoteJWKSet throws when Apple's or Google's JWKS endpoint is down. A 403 would read
  // as a final refusal, and the token is past its ten minutes before anyone retries.
  const outages: { name: string; error: unknown }[] = [
    { name: 'timeout', error: new errors.JWKSTimeout() },
    { name: 'malformed set', error: new errors.JWKSInvalid('JSON Web Key Set malformed') },
    { name: 'non-200', error: new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response') },
    { name: 'network', error: new TypeError('error sending request for url (https://appleid.apple.com/auth/keys)') },
  ];
  for (const provider of ['apple', 'google'] as const) {
    for (const { name, error } of outages) {
      const keys: KeySource = () => () => Promise.reject(error);
      const { handler, service } = setup({ keys });
      const token = provider === 'apple' ? await appleToken() : await googleToken();
      const res = await call(handler, bindRequest({ app: 'goodparts', provider, id_token: token }));
      assertEquals(res.status, 503, `${provider} ${name}`);
      assertEquals(res.body, { error: 'provider_keys_unavailable' }, `${provider} ${name}`);
      assertEquals(service.rpcs.length, 0);
    }
  }
});

Deno.test('a key set that answers but holds no matching key is still 403 token_invalid', async () => {
  // A fetched set with no key for the token's kid, and a bad signature, say nothing about an outage.
  const noMatch: KeySource = () => () => Promise.reject(new errors.JWKSNoMatchingKey());
  const stranger = await keyFor('apple-test-key');
  const forged = await new SignJWT(appleClaims())
    .setProtectedHeader({ alg: 'RS256', kid: 'apple-test-key' })
    .sign(stranger.privateKey);
  for (const [keys, token] of [[noMatch, await appleToken()], [localKeys, forged]] as const) {
    const { handler } = setup({ keys });
    const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
    assertEquals(res.status, 403);
    assertEquals(res.body, { error: 'token_invalid' });
  }
});

/** The production key source (jose's createRemoteJWKSet) with its HTTP fetch replaced. */
function remoteKeysVia(fetchJwks: (url: string) => Promise<Response>) {
  const urls: string[] = [];
  const keys: KeySource = (provider) =>
    createRemoteJWKSet(new URL(`https://jwks.test/${provider}`), {
      [customFetch]: (url: string) => {
        urls.push(url);
        return fetchJwks(url);
      },
    });
  return { keys, urls };
}

Deno.test('the real remote key set failing to fetch is 503 provider_keys_unavailable', async () => {
  // Drives jose's own createRemoteJWKSet, so the classification is held to what it really throws.
  const outages: { name: string; fetchJwks: (url: string) => Promise<Response> }[] = [
    { name: 'fetch throws', fetchJwks: (url) => Promise.reject(new TypeError(`error sending request for url (${url})`)) },
    { name: 'HTTP 503', fetchJwks: () => Promise.resolve(new Response('unavailable', { status: 503 })) },
  ];
  for (const provider of ['apple', 'google'] as const) {
    for (const { name, fetchJwks } of outages) {
      const { keys, urls } = remoteKeysVia(fetchJwks);
      const { handler, service } = setup({ keys });
      const token = provider === 'apple' ? await appleToken() : await googleToken();
      const res = await call(handler, bindRequest({ app: 'goodparts', provider, id_token: token }));
      assertEquals(res.status, 503, `${provider} ${name}`);
      assertEquals(res.body, { error: 'provider_keys_unavailable' }, `${provider} ${name}`);
      assertEquals(urls, [`https://jwks.test/${provider}`], `${provider} ${name}`);
      assertEquals(service.rpcs.length, 0);
    }
  }
});

Deno.test('the real remote key set answering 200 without the token\'s kid is 403 token_invalid', async () => {
  // A valid set that simply lacks the kid is an answer about the token, not an outage.
  const other = await keyFor('some-other-kid');
  const { keys, urls } = remoteKeysVia(() =>
    Promise.resolve(
      new Response(JSON.stringify({ keys: [other.jwk] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
  );
  const { handler, service } = setup({ keys });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: await appleToken() }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'token_invalid' });
  assertEquals(urls, ['https://jwks.test/apple']);
  assertEquals(service.rpcs.length, 0);
});

// ---------------------------------------------------------------------------------------------
// Nonce, by provider (D3).

Deno.test('Apple nonce (GoodParts): no claim and no raw nonce binds (pre-1.0.4); a raw nonce needs the claim; a claim needs the raw nonce whose sha256 hex it is', async () => {
  const raw = 'raw-nonce-0123456789';
  const hashed = await sha256Hex(raw);
  assertEquals(hashed, await sha256Hex(raw));
  assert(/^[0-9a-f]{64}$/.test(hashed));

  const cases: { claim?: string; nonce?: string; status: number; error?: string }[] = [
    { status: 200 }, // no claim, no raw nonce: a build before 1.0.4
    // The 1.0.4 shape with the claim gone: a genuine token always echoes the hash the sheet was
    // given, so a raw nonce beside a claimless token is not a GoodParts sign-in (goodparts-6dg).
    { nonce: raw, status: 403, error: 'nonce_missing' },
    { claim: hashed, nonce: raw, status: 200 }, // GoodParts 1.0.4
    { claim: hashed, status: 403, error: 'nonce_mismatch' }, // claim but no raw nonce
    { claim: hashed, nonce: 'another-raw-nonce', status: 403, error: 'nonce_mismatch' },
    { claim: hashed.toUpperCase(), nonce: raw, status: 403, error: 'nonce_mismatch' },
    { claim: raw, nonce: raw, status: 403, error: 'nonce_mismatch' }, // the raw nonce is not the claim
  ];
  for (const { claim, nonce, status, error } of cases) {
    const { handler } = setup();
    const token = await appleToken(claim === undefined ? {} : { nonce: claim });
    const body: Record<string, unknown> = { app: 'goodparts', provider: 'apple', id_token: token };
    if (nonce !== undefined) body.nonce = nonce;
    const res = await call(handler, bindRequest(body));
    assertEquals(res.status, status, JSON.stringify({ claim, nonce }));
    if (error) assertEquals(res.body, { error });
  }
});

// goodparts-6dg: the nonce-less path is a kill switch for GoodParts. Off (the default), a token
// with no claim and no raw nonce still binds, logged as apple_nonce_absent so the share of old
// runtimes can be read from the logs. On (APPLE_NONCE_REQUIRED_APPS lists goodparts), it is 403
// nonce_required. The other apps' Apple paths are untouched either way.
const NONCE_REQUIRED_ENV = { ...ENV, APPLE_NONCE_REQUIRED_APPS: 'goodparts' };

async function captureWarnings<T>(run: () => Promise<T>): Promise<{ result: T; logged: string[] }> {
  const logged: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => logged.push(args.map((a) => JSON.stringify(a) ?? String(a)).join(' '));
  try {
    return { result: await run(), logged };
  } finally {
    console.warn = original;
  }
}

Deno.test('GoodParts, switch off: a nonce-less Apple token binds and is logged apple_nonce_absent with the uid only', async () => {
  const { handler, service } = setup();
  const token = await appleToken();
  const { result: res, logged } = await captureWarnings(() =>
    call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }))
  );
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'goodparts', evidence: 'id_token_aud', status: 'bound' });
  assertEquals(service.rpcs.length, 1);
  assertEquals(logged.length, 1);
  assert(logged[0].includes('apple_nonce_absent'), logged[0]);
  assert(logged[0].includes(USER_A), logged[0]);
  assert(!logged[0].includes('eyJ'), `a JWT reached the logs: ${logged[0]}`);
});

Deno.test('GoodParts, switch off: a token with the claim and its raw nonce is not logged as absent', async () => {
  const raw = 'raw-nonce-0123456789';
  const { handler } = setup();
  const token = await appleToken({ nonce: await sha256Hex(raw) });
  const { result: res, logged } = await captureWarnings(() =>
    call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token, nonce: raw }))
  );
  assertEquals(res.status, 200);
  assertEquals(logged, []);
});

Deno.test('GoodParts, switch on: a nonce-less Apple token is 403 nonce_required; with the claim and raw nonce it binds', async () => {
  const raw = 'raw-nonce-0123456789';
  const refused = setup({ env: NONCE_REQUIRED_ENV });
  const claimless = await appleToken();
  const { result: res, logged } = await captureWarnings(() =>
    call(refused.handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: claimless }))
  );
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'nonce_required' });
  assertEquals(refused.service.rpcs.length, 0);
  assertEquals(logged.length, 1);
  assert(logged[0].includes('nonce_required'), logged[0]);

  const bound = setup({ env: NONCE_REQUIRED_ENV });
  const token = await appleToken({ nonce: await sha256Hex(raw) });
  const ok = await call(bound.handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token, nonce: raw }));
  assertEquals(ok.status, 200);
  assertEquals(ok.body, { app: 'goodparts', evidence: 'id_token_aud', status: 'bound' });

  // A raw nonce beside a claimless token is still nonce_missing, not nonce_required: the two
  // codes tell an old runtime from a tampered 1.0.4 request.
  const missing = setup({ env: NONCE_REQUIRED_ENV });
  const res2 = await call(
    missing.handler,
    bindRequest({ app: 'goodparts', provider: 'apple', id_token: claimless, nonce: raw }),
  );
  assertEquals(res2.status, 403);
  assertEquals(res2.body, { error: 'nonce_missing' });
});

Deno.test('the switch reads APPLE_NONCE_REQUIRED_APPS as a comma list of known apps; unknown names and case are tolerated', () => {
  assertEquals([...nonceRequiredAppsFrom(undefined)], []);
  assertEquals([...nonceRequiredAppsFrom('')], []);
  assertEquals([...nonceRequiredAppsFrom('goodparts')], ['goodparts']);
  assertEquals([...nonceRequiredAppsFrom(' GoodParts , shanks ,nope')], ['goodparts', 'shanks']);
});

Deno.test('switch on for goodparts: Shanks, BecomingOne and Simple Rituals nonce-less Apple tokens still bind, unlogged', async () => {
  for (const [app, aud] of [
    ['shanks', SHANKS_BUNDLE_ID],
    ['becomingone', BECOMINGONE_BUNDLE_ID],
    ['simplerituals', SIMPLERITUALS_BUNDLE_ID],
  ] as const) {
    const { handler } = setup({ env: NONCE_REQUIRED_ENV });
    const token = await appleToken({ aud });
    const { result: res, logged } = await captureWarnings(() =>
      call(handler, bindRequest({ app, provider: 'apple', id_token: token }))
    );
    assertEquals(res.status, 200, app);
    assertEquals(res.body, { app, evidence: 'id_token_aud', status: 'bound' });
    assertEquals(logged, [], app);
    // And a raw nonce beside a claimless token is not refused for them either (GoodParts-only rule).
    const other = setup({ env: NONCE_REQUIRED_ENV });
    const res2 = await call(other.handler, bindRequest({ app, provider: 'apple', id_token: token, nonce: 'raw' }));
    assertEquals(res2.status, 200, `${app} with a stray raw nonce`);
  }
});

Deno.test('Google nonce is ignored: an iOS-shaped token with an unknown nonce binds', async () => {
  const { handler } = setup();
  const token = await googleToken({ azp: GOOGLE_IOS_AZP, nonce: 'appauth-generated-nonce-the-app-never-sees' });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
  assertEquals(res.status, 200);
  const withWrongRaw = await call(
    setup().handler,
    bindRequest({ app: 'goodparts', provider: 'google', id_token: token, nonce: 'something-else' }),
  );
  assertEquals(withWrongRaw.status, 200);
});

// ---------------------------------------------------------------------------------------------
// Shanks Awareness Training (GOO-1009): asserted for anonymous sessions, Apple by its own bundle id,
// never Google, and never another app's token.

Deno.test('Shanks bundle id is the one in apps/shanks-awareness/app.json', () => {
  assertEquals(SHANKS_APPLE_BUNDLE_ID, SHANKS_BUNDLE_ID);
});

Deno.test('Shanks: an anonymous caller binds by assertion; a permanent caller is 403 not_anonymous', async () => {
  const db = seed();
  db.anonymous.set(USER_A, true);
  const anon = setup({ db, user: { id: USER_A, is_anonymous: true } });
  const res = await call(anon.handler, bindRequest({ app: 'shanks' }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'shanks', evidence: 'asserted', status: 'bound' });
  assertEquals(anon.service.rpcs[0].args.p_app, 'shanks');
  assertEquals(anon.service.rpcs[0].args.p_evidence, 'asserted');
  assertEquals(db.sessionApps.get(SESSION_A)?.app, 'shanks');

  const permanent = setup({ user: { id: USER_A, is_anonymous: false } });
  const refused = await call(permanent.handler, bindRequest({ app: 'shanks' }));
  assertEquals(refused.status, 403);
  assertEquals(refused.body, { error: 'not_anonymous' });
  assertEquals(permanent.service.rpcs.length, 0);
});

Deno.test('Shanks: an asserted shanks session cannot then bind as goodparts (409 conflict)', async () => {
  const db = seed();
  db.anonymous.set(USER_A, true);
  const { handler } = setup({ db, user: { id: USER_A, is_anonymous: true } });
  assertEquals((await call(handler, bindRequest({ app: 'shanks' }))).status, 200);
  const res = await call(handler, bindRequest({ app: 'goodparts' }));
  assertEquals(res.status, 409);
  assertEquals(db.sessionApps.get(SESSION_A)?.app, 'shanks');
});

Deno.test('Shanks Apple token with its nonce binds: 200 bound as shanks, evidence id_token_aud', async () => {
  const raw = 'shanks-raw-nonce-0123456789';
  const { handler, service, db } = setup();
  const token = await appleToken({ aud: SHANKS_BUNDLE_ID, nonce: await sha256Hex(raw) });
  const res = await call(handler, bindRequest({ app: 'shanks', provider: 'apple', id_token: token, nonce: raw }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'shanks', evidence: 'id_token_aud', status: 'bound' });
  assertEquals(service.rpcs[0].args.p_app, 'shanks');
  assertEquals(service.rpcs[0].args.p_provider, 'apple');
  assertEquals(service.rpcs[0].args.p_sub, APPLE_SUB_A);
  assertEquals(db.sessionApps.get(SESSION_A), { app: 'shanks', evidence: 'id_token_aud', user_id: USER_A });
});

Deno.test('Shanks Apple token upgrades an asserted shanks session in place', async () => {
  const db = seed();
  db.sessionApps.set(SESSION_A, { app: 'shanks', evidence: 'asserted', user_id: USER_A });
  const { handler } = setup({ db });
  const token = await appleToken({ aud: SHANKS_BUNDLE_ID });
  const res = await call(handler, bindRequest({ app: 'shanks', provider: 'apple', id_token: token }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'shanks', evidence: 'id_token_aud', status: 'upgraded' });
});

Deno.test('Shanks Apple nonce: a claim with no or the wrong raw nonce is 403 nonce_mismatch', async () => {
  const raw = 'shanks-raw-nonce-0123456789';
  const token = await appleToken({ aud: SHANKS_BUNDLE_ID, nonce: await sha256Hex(raw) });
  for (const nonce of [undefined, 'another-raw-nonce']) {
    const { handler, service } = setup();
    const body: Record<string, unknown> = { app: 'shanks', provider: 'apple', id_token: token };
    if (nonce !== undefined) body.nonce = nonce;
    const res = await call(handler, bindRequest(body));
    assertEquals(res.status, 403, String(nonce));
    assertEquals(res.body, { error: 'nonce_mismatch' });
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('cross-app refusal both ways: Shanks and GoodParts Apple tokens only bind their own app', async () => {
  const cases: { app: string; aud: string }[] = [
    { app: 'goodparts', aud: SHANKS_BUNDLE_ID }, // a Shanks token cannot bind GoodParts
    { app: 'shanks', aud: APPLE_BUNDLE_ID }, // a GoodParts token cannot bind Shanks
  ];
  for (const { app, aud } of cases) {
    const { handler, service, db } = setup();
    const token = await appleToken({ aud });
    const res = await call(handler, bindRequest({ app, provider: 'apple', id_token: token }));
    assertEquals(res.status, 403, `${aud} as ${app}`);
    assertEquals(res.body, { error: 'app_mismatch' });
    assertEquals(service.rpcs.length, 0);
    assertEquals(db.sessionApps.size, 0);
  }
});

Deno.test('Apple audiences that are not an app bundle id are refused for shanks too', async () => {
  const auds: (string | string[])[] = [
    APPLE_SERVICES_ID,
    'com.feelingmindful.awareness.auth',
    'com.feelingmindful.becomingone.auth',
    'com.feelingmindful.simplerituals.auth',
    'com.feelingmindful.roster.auth',
    [SHANKS_BUNDLE_ID, APPLE_BUNDLE_ID], // an array aud is never one app's token
    [SHANKS_BUNDLE_ID],
    [BECOMINGONE_BUNDLE_ID],
  ];
  for (const aud of auds) {
    for (const app of ['shanks', 'goodparts', 'becomingone', 'simplerituals', 'roster']) {
      const { handler, service } = setup();
      const token = await appleToken({ aud });
      const res = await call(handler, bindRequest({ app, provider: 'apple', id_token: token }));
      assertEquals(res.status, 403, `${JSON.stringify(aud)} as ${app}`);
      assertEquals(res.body, { error: 'token_wrong_audience' });
      assertEquals(service.rpcs.length, 0);
    }
  }
});

Deno.test('Shanks has no Google client: every Google token is refused for shanks', async () => {
  const cases: { azp?: string; error: string }[] = [
    // GoodParts' own azps map to goodparts, so asking for shanks is a mismatch.
    { azp: GOOGLE_IOS_AZP, error: 'app_mismatch' },
    { azp: GOOGLE_ANDROID_AZP, error: 'app_mismatch' },
    { azp: GOOGLE_ANDROID_AZP_2, error: 'app_mismatch' },
    { azp: BECOMINGONE_IOS_AZP, error: 'app_mismatch' },
    { azp: SIMPLERITUALS_IOS_AZP, error: 'token_wrong_azp' },
    { azp: '775330661162-shanksshanksshanksshanksshanks00.apps.googleusercontent.com', error: 'token_wrong_azp' },
    { azp: undefined, error: 'token_wrong_azp' },
  ];
  for (const { azp, error } of cases) {
    const { handler, service, db } = setup();
    const token = await googleToken({ azp });
    const res = await call(handler, bindRequest({ app: 'shanks', provider: 'google', id_token: token }));
    assertEquals(res.status, 403, String(azp));
    assertEquals(res.body, { error }, String(azp));
    assertEquals(service.rpcs.length, 0);
    assertEquals(db.sessionApps.size, 0);
  }
});

// ---------------------------------------------------------------------------------------------
// BecomingOne (BOI-24): asserted for anonymous sessions, Apple by its own bundle id, Google by its
// iOS azp under the shared web client aud, and never another app's token.

Deno.test('BecomingOne ids are the ones in apps/becomingone config', () => {
  assertEquals(BECOMINGONE_APPLE_BUNDLE_ID, BECOMINGONE_BUNDLE_ID);
  assertEquals(GOOGLE_AZP_APPS[BECOMINGONE_IOS_AZP], 'becomingone');
  assertEquals(Object.hasOwn(GOOGLE_AZP_APPS, SIMPLERITUALS_IOS_AZP), false);
});

Deno.test('BecomingOne: an anonymous caller binds by assertion; a permanent caller is 403 not_anonymous', async () => {
  const db = seed();
  db.anonymous.set(USER_A, true);
  const anon = setup({ db, user: { id: USER_A, is_anonymous: true } });
  const res = await call(anon.handler, bindRequest({ app: 'becomingone' }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'becomingone', evidence: 'asserted', status: 'bound' });
  assertEquals(anon.service.rpcs[0].args.p_app, 'becomingone');
  assertEquals(anon.service.rpcs[0].args.p_evidence, 'asserted');
  assertEquals(db.sessionApps.get(SESSION_A)?.app, 'becomingone');

  const permanent = setup({ user: { id: USER_A, is_anonymous: false } });
  const refused = await call(permanent.handler, bindRequest({ app: 'becomingone' }));
  assertEquals(refused.status, 403);
  assertEquals(refused.body, { error: 'not_anonymous' });
  assertEquals(permanent.service.rpcs.length, 0);
});

Deno.test('BecomingOne: an asserted becomingone session cannot then bind as another app (409 conflict)', async () => {
  for (const other of ['goodparts', 'shanks', 'simplerituals']) {
    const db = seed();
    db.anonymous.set(USER_A, true);
    const { handler } = setup({ db, user: { id: USER_A, is_anonymous: true } });
    assertEquals((await call(handler, bindRequest({ app: 'becomingone' }))).status, 200);
    const res = await call(handler, bindRequest({ app: other }));
    assertEquals(res.status, 409, other);
    assertEquals(db.sessionApps.get(SESSION_A)?.app, 'becomingone');
  }
});

Deno.test('BecomingOne Apple token with its nonce binds: 200 bound as becomingone, evidence id_token_aud', async () => {
  const raw = 'becomingone-raw-nonce-0123456789';
  const { handler, service, db } = setup();
  const token = await appleToken({ aud: BECOMINGONE_BUNDLE_ID, nonce: await sha256Hex(raw) });
  const res = await call(handler, bindRequest({ app: 'becomingone', provider: 'apple', id_token: token, nonce: raw }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'becomingone', evidence: 'id_token_aud', status: 'bound' });
  assertEquals(service.rpcs[0].args.p_app, 'becomingone');
  assertEquals(service.rpcs[0].args.p_provider, 'apple');
  assertEquals(db.sessionApps.get(SESSION_A), { app: 'becomingone', evidence: 'id_token_aud', user_id: USER_A });
});

Deno.test('BecomingOne Apple nonce: a claim with no or the wrong raw nonce is 403 nonce_mismatch', async () => {
  const raw = 'becomingone-raw-nonce-0123456789';
  const token = await appleToken({ aud: BECOMINGONE_BUNDLE_ID, nonce: await sha256Hex(raw) });
  for (const nonce of [undefined, 'another-raw-nonce']) {
    const { handler, service } = setup();
    const body: Record<string, unknown> = { app: 'becomingone', provider: 'apple', id_token: token };
    if (nonce !== undefined) body.nonce = nonce;
    const res = await call(handler, bindRequest(body));
    assertEquals(res.status, 403, String(nonce));
    assertEquals(res.body, { error: 'nonce_mismatch' });
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('BecomingOne Google token from its iOS client binds, and upgrades an asserted session', async () => {
  const fresh = setup();
  const token = await googleToken({ azp: BECOMINGONE_IOS_AZP });
  const res = await call(fresh.handler, bindRequest({ app: 'becomingone', provider: 'google', id_token: token }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'becomingone', evidence: 'id_token_aud', status: 'bound' });
  assertEquals(fresh.service.rpcs[0].args.p_provider, 'google');

  const db = seed();
  db.sessionApps.set(SESSION_A, { app: 'becomingone', evidence: 'asserted', user_id: USER_A });
  const asserted = setup({ db });
  const upgraded = await call(asserted.handler, bindRequest({ app: 'becomingone', provider: 'google', id_token: token }));
  assertEquals(upgraded.status, 200);
  assertEquals(upgraded.body, { app: 'becomingone', evidence: 'id_token_aud', status: 'upgraded' });
});

Deno.test('BecomingOne Google tokens with any other azp are refused', async () => {
  const cases: { azp?: string; error: string }[] = [
    { azp: GOOGLE_IOS_AZP, error: 'app_mismatch' },
    { azp: GOOGLE_ANDROID_AZP, error: 'app_mismatch' },
    { azp: GOOGLE_ANDROID_AZP_2, error: 'app_mismatch' },
    { azp: SIMPLERITUALS_IOS_AZP, error: 'token_wrong_azp' },
    { azp: UNLISTED_AZP, error: 'token_wrong_azp' },
    { azp: 'constructor', error: 'token_wrong_azp' },
    { azp: undefined, error: 'token_wrong_azp' },
  ];
  for (const { azp, error } of cases) {
    const { handler, service, db } = setup();
    const token = await googleToken({ azp });
    const res = await call(handler, bindRequest({ app: 'becomingone', provider: 'google', id_token: token }));
    assertEquals(res.status, 403, String(azp));
    assertEquals(res.body, { error }, String(azp));
    assertEquals(service.rpcs.length, 0);
    assertEquals(db.sessionApps.size, 0);
  }
});

Deno.test('cross-app refusal every way: each Apple token binds only its own app', async () => {
  const auds: Record<string, string> = {
    goodparts: APPLE_BUNDLE_ID,
    shanks: SHANKS_BUNDLE_ID,
    becomingone: BECOMINGONE_BUNDLE_ID,
    simplerituals: SIMPLERITUALS_BUNDLE_ID,
    roster: ROSTER_BUNDLE_ID,
  };
  for (const [tokenApp, aud] of Object.entries(auds)) {
    for (const app of Object.keys(auds)) {
      const { handler, service, db } = setup();
      const token = await appleToken({ aud });
      const res = await call(handler, bindRequest({ app, provider: 'apple', id_token: token }));
      if (app === tokenApp) {
        assertEquals(res.status, 200, `${aud} as ${app}`);
        assertEquals(db.sessionApps.get(SESSION_A)?.app, app);
      } else {
        assertEquals(res.status, 403, `${aud} as ${app}`);
        assertEquals(res.body, { error: 'app_mismatch' });
        assertEquals(service.rpcs.length, 0);
        assertEquals(db.sessionApps.size, 0);
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Simple Rituals (SIM-236, ADR 022 D12): asserted for anonymous sessions and Apple by its own
// bundle id. It is Apple-only (GOO-822), so every Google token is refused for it.

Deno.test('Simple Rituals binds by its bundle id from apps/simplerituals config, and by no Google client', () => {
  assertEquals(SIMPLERITUALS_APPLE_BUNDLE_ID, SIMPLERITUALS_BUNDLE_ID);
  assertEquals(Object.values(GOOGLE_AZP_APPS).includes('simplerituals'), false);
});

Deno.test('Simple Rituals: an anonymous caller binds by assertion; a permanent caller is 403 not_anonymous', async () => {
  const db = seed();
  db.anonymous.set(USER_A, true);
  const anon = setup({ db, user: { id: USER_A, is_anonymous: true } });
  const res = await call(anon.handler, bindRequest({ app: 'simplerituals' }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'simplerituals', evidence: 'asserted', status: 'bound' });
  assertEquals(anon.service.rpcs[0].args.p_app, 'simplerituals');
  assertEquals(anon.service.rpcs[0].args.p_evidence, 'asserted');
  assertEquals(db.sessionApps.get(SESSION_A)?.app, 'simplerituals');

  const permanent = setup({ user: { id: USER_A, is_anonymous: false } });
  const refused = await call(permanent.handler, bindRequest({ app: 'simplerituals' }));
  assertEquals(refused.status, 403);
  assertEquals(refused.body, { error: 'not_anonymous' });
  assertEquals(permanent.service.rpcs.length, 0);
});

Deno.test('Simple Rituals: an asserted simplerituals session cannot then bind as another app (409 conflict)', async () => {
  for (const other of ['goodparts', 'shanks', 'becomingone']) {
    const db = seed();
    db.anonymous.set(USER_A, true);
    const { handler } = setup({ db, user: { id: USER_A, is_anonymous: true } });
    assertEquals((await call(handler, bindRequest({ app: 'simplerituals' }))).status, 200);
    const res = await call(handler, bindRequest({ app: other }));
    assertEquals(res.status, 409, other);
    assertEquals(db.sessionApps.get(SESSION_A)?.app, 'simplerituals');
  }
});

Deno.test('Simple Rituals Apple token binds, with or without its nonce, and upgrades an asserted session', async () => {
  const fresh = setup();
  const plain = await appleToken({ aud: SIMPLERITUALS_BUNDLE_ID });
  const res = await call(fresh.handler, bindRequest({ app: 'simplerituals', provider: 'apple', id_token: plain }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'simplerituals', evidence: 'id_token_aud', status: 'bound' });
  assertEquals(fresh.service.rpcs[0].args.p_provider, 'apple');
  assertEquals(fresh.db.sessionApps.get(SESSION_A), { app: 'simplerituals', evidence: 'id_token_aud', user_id: USER_A });

  const raw = 'simplerituals-raw-nonce-0123456789';
  const db = seed();
  db.sessionApps.set(SESSION_A, { app: 'simplerituals', evidence: 'asserted', user_id: USER_A });
  const asserted = setup({ db });
  const token = await appleToken({ aud: SIMPLERITUALS_BUNDLE_ID, nonce: await sha256Hex(raw) });
  const upgraded = await call(asserted.handler, bindRequest({ app: 'simplerituals', provider: 'apple', id_token: token, nonce: raw }));
  assertEquals(upgraded.status, 200);
  assertEquals(upgraded.body, { app: 'simplerituals', evidence: 'id_token_aud', status: 'upgraded' });
});

Deno.test('Simple Rituals Apple nonce: a claim with no or the wrong raw nonce is 403 nonce_mismatch', async () => {
  const raw = 'simplerituals-raw-nonce-0123456789';
  const token = await appleToken({ aud: SIMPLERITUALS_BUNDLE_ID, nonce: await sha256Hex(raw) });
  for (const nonce of [undefined, 'another-raw-nonce']) {
    const { handler, service } = setup();
    const body: Record<string, unknown> = { app: 'simplerituals', provider: 'apple', id_token: token };
    if (nonce !== undefined) body.nonce = nonce;
    const res = await call(handler, bindRequest(body));
    assertEquals(res.status, 403, String(nonce));
    assertEquals(res.body, { error: 'nonce_mismatch' });
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('Simple Rituals is Apple-only: every Google token is refused for simplerituals', async () => {
  const cases: { azp?: string; error: string }[] = [
    { azp: GOOGLE_IOS_AZP, error: 'app_mismatch' },
    { azp: GOOGLE_ANDROID_AZP, error: 'app_mismatch' },
    { azp: BECOMINGONE_IOS_AZP, error: 'app_mismatch' },
    { azp: SIMPLERITUALS_IOS_AZP, error: 'token_wrong_azp' },
    { azp: UNLISTED_AZP, error: 'token_wrong_azp' },
    { azp: undefined, error: 'token_wrong_azp' },
  ];
  for (const { azp, error } of cases) {
    const { handler, service, db } = setup();
    const token = await googleToken({ azp });
    const res = await call(handler, bindRequest({ app: 'simplerituals', provider: 'google', id_token: token }));
    assertEquals(res.status, 403, String(azp));
    assertEquals(res.body, { error }, String(azp));
    assertEquals(service.rpcs.length, 0);
    assertEquals(db.sessionApps.size, 0);
  }
});

// ---------------------------------------------------------------------------------------------
// The rpc's verdicts.

Deno.test('another user\'s valid GoodParts token against my session is 403 identity_mismatch and writes nothing', async () => {
  const { handler, db } = setup();
  const token = await googleToken({ sub: GOOGLE_SUB_B });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'identity_mismatch' });
  assertEquals(db.sessionApps.size, 0);
});

Deno.test('replay: the same token on a second session is 403 replayed', async () => {
  const { handler, db } = setup();
  const token = await appleToken();
  const first = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(first.status, 200);
  // The same session again is idempotent.
  const same = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(same.status, 200);
  assertEquals(same.body.status, 'already_bound');
  const second = await call(
    handler,
    bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }, { session_id: SESSION_A2 }),
  );
  assertEquals(second.status, 403);
  assertEquals(second.body, { error: 'replayed' });
  assertEquals(db.sessionApps.has(SESSION_A2), false);
});

/** Flip the unused low bits of the final base64url character of the signature segment. */
function flipTrailingBits(token: string): string {
  const [h, p, s] = token.split('.');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const unusedBits = (s.length * 6) % 8;
  assert(unusedBits > 0, 'the signature segment has no unused trailing bits');
  const last = alphabet.indexOf(s[s.length - 1]);
  const flipped = alphabet[last ^ ((1 << unusedBits) - 1)];
  return `${h}.${p}.${s.slice(0, -1)}${flipped}`;
}

Deno.test('replay key is the hash of the decoded signature, so re-encoding the signature does not evade it', async () => {
  const token = await appleToken();
  const twin = flipTrailingBits(token);
  assertNotEquals(twin, token);
  const key = await replayKeyOf(token);
  assert(key !== null);
  assertEquals(await replayKeyOf(twin), key);
  // A different token has a different key.
  assertNotEquals(await replayKeyOf(await appleToken({ iat: NOW_S - 31 })), key);
});

Deno.test('replay through the handler: the re-encoded twin on a second session is 403 replayed', async () => {
  const { handler } = setup();
  const token = await appleToken();
  const first = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(first.status, 200);
  const twin = flipTrailingBits(token);
  const res = await call(
    handler,
    bindRequest({ app: 'goodparts', provider: 'apple', id_token: twin }, { session_id: SESSION_A2 }),
  );
  // Whatever jose makes of the twin, it must never bind a second session.
  assertEquals(res.status, 403);
});

Deno.test('replay_expires_at is exp plus 60 s, and never earlier than a minute from now', () => {
  assertEquals(replayExpiresAt(NOW_S + 600, NOW), new Date((NOW_S + 660) * 1000).toISOString());
  assertEquals(replayExpiresAt(NOW_S - 30, NOW), new Date(NOW + 60_000).toISOString());
});

Deno.test('a session minted before the token is 403 session_older_than_token', async () => {
  const db = seed();
  db.sessions.set(SESSION_A, { user_id: USER_A, created_at: NOW - 5 * 60_000, not_after: null });
  const { handler } = setup({ db });
  const token = await appleToken({ iat: NOW_S - 60 });
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'session_older_than_token' });
});

Deno.test('the first bind is immutable: a session bound to another app is 409 conflict', async () => {
  const db = seed();
  db.sessionApps.set(SESSION_A, { app: 'becomingone', evidence: 'id_token_aud', user_id: USER_A });
  const { handler } = setup({ db });
  const token = await googleToken();
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'google', id_token: token }));
  assertEquals(res.status, 409);
  assertEquals(res.body, { error: 'conflict' });
  assertEquals(db.sessionApps.get(SESSION_A)?.app, 'becomingone');
});

Deno.test('an asserted bind upgrades to id_token_aud on the same session and app: 200 upgraded', async () => {
  const db = seed();
  db.sessionApps.set(SESSION_A, { app: 'goodparts', evidence: 'asserted', user_id: USER_A });
  const { handler } = setup({ db });
  const token = await appleToken();
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'goodparts', evidence: 'id_token_aud', status: 'upgraded' });
  assertEquals(db.sessionApps.get(SESSION_A)?.evidence, 'id_token_aud');
});

Deno.test('a session that ended is 401 session_gone', async () => {
  const db = seed();
  db.sessions.set(SESSION_A, { user_id: USER_A, created_at: NOW - 5_000, not_after: NOW - 1 });
  const { handler } = setup({ db });
  const token = await appleToken();
  const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }));
  assertEquals(res.status, 401);
  assertEquals(res.body, { error: 'session_gone' });
});

Deno.test('an rpc failure or an unknown verdict is 500 internal, and no token reaches the logs', async () => {
  const logged: string[] = [];
  const originals = { warn: console.warn, error: console.error, log: console.log };
  const capture = (...args: unknown[]) => logged.push(args.map((a) => JSON.stringify(a) ?? String(a)).join(' '));
  console.warn = capture;
  console.error = capture;
  console.log = capture;
  const token = await appleToken();
  try {
    const jwt = callerJwt({ sub: USER_A, session_id: SESSION_A, role: 'authenticated' });
    const verdicts = [
      { data: null, error: { code: 'PGRST202', message: `boom ${token}` } },
      { data: { status: 'something_new' }, error: null },
      { data: { status: 'invalid' }, error: null },
      { data: null, error: null },
    ];
    for (const verdict of verdicts) {
      const { handler } = setup({ rpc: () => verdict });
      const res = await call(handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }, jwt));
      assertEquals(res.status, 500, JSON.stringify(verdict));
      assertEquals(res.body, { error: 'internal' });
    }
    const throwing = setup({
      rpc: () => {
        throw new Error(`thrown ${token}`);
      },
    });
    const res = await call(
      throwing.handler,
      bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }, jwt),
    );
    assertEquals(res.status, 500);
    // A refused token is logged too, still without the token.
    await call(setup().handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: `${token}x` }, jwt));
    // The nonce refusals and the nonce_absent line carry neither the token nor the raw nonce.
    await call(setup().handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token, nonce: RAW_NONCE }, jwt));
    await call(setup().handler, bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }, jwt));
    await call(
      setup({ env: NONCE_REQUIRED_ENV }).handler,
      bindRequest({ app: 'goodparts', provider: 'apple', id_token: token }, jwt),
    );
  } finally {
    Object.assign(console, originals);
  }
  assert(logged.length > 0, 'failures are logged');
  const [, , signature] = token.split('.');
  for (const line of logged) {
    assert(!line.includes('eyJ'), `a JWT reached the logs: ${line}`);
    assert(!line.includes(signature.slice(0, 16)), `a signature reached the logs: ${line}`);
    assert(!line.includes(RAW_NONCE), `a raw nonce reached the logs: ${line}`);
  }
});
const RAW_NONCE = 'raw-nonce-that-must-not-be-logged';

Deno.test('appleAppFor refuses an accepted audience the app map does not cover (list and map diverge)', () => {
  // An audience can be accepted by the verification tuple yet missing from the aud -> app map if the
  // two ever drift apart; that must refuse, not bind to an undefined app.
  assertEquals(appleAppFor('com.example.listed-only', ['com.example.listed-only'], {}), 'token_wrong_audience');
  assertEquals(appleAppFor('com.example.unlisted', [], { 'com.example.unlisted': 'shanks' }), 'token_wrong_audience');
  assertEquals(appleAppFor('com.feelingmindful.awareness'), 'shanks');
  assertEquals(appleAppFor('com.feelingmindful.goodparts'), 'goodparts');
  assertEquals(appleAppFor('com.feelingmindful.becomingone'), 'becomingone');
  assertEquals(appleAppFor('com.feelingmindful.simplerituals'), 'simplerituals');
  assertEquals(appleAppFor('com.feelingmindful.simplerituals.auth'), 'token_wrong_audience');
});

// ---------------------------------------------------------------------------------------------
// The Roster (decision 038, goodparts-tqm): Apple by its own bundle id. It has no Google OAuth
// client yet, so every Google token is refused for it until its azp entries are added.

Deno.test('The Roster binds by its bundle id from apps/roster config, and by no Google client', () => {
  assertEquals(ROSTER_APPLE_BUNDLE_ID, ROSTER_BUNDLE_ID);
  assertEquals(appleAppFor(ROSTER_BUNDLE_ID), 'roster');
  assertEquals(appleAppFor('com.feelingmindful.roster.auth'), 'token_wrong_audience');
  assertEquals(Object.values(GOOGLE_AZP_APPS).includes('roster'), false);
});

Deno.test('The Roster Apple token binds to roster, and upgrades an asserted session', async () => {
  const fresh = setup();
  const token = await appleToken({ aud: ROSTER_BUNDLE_ID });
  const res = await call(fresh.handler, bindRequest({ app: 'roster', provider: 'apple', id_token: token }));
  assertEquals(res.status, 200);
  assertEquals(res.body, { app: 'roster', evidence: 'id_token_aud', status: 'bound' });
  assertEquals(fresh.service.rpcs[0].args.p_app, 'roster');
  assertEquals(fresh.db.sessionApps.get(SESSION_A), { app: 'roster', evidence: 'id_token_aud', user_id: USER_A });

  const db = seed();
  db.sessionApps.set(SESSION_A, { app: 'roster', evidence: 'asserted', user_id: USER_A });
  const asserted = setup({ db });
  const upgraded = await call(asserted.handler, bindRequest({ app: 'roster', provider: 'apple', id_token: token }));
  assertEquals(upgraded.status, 200);
  assertEquals(upgraded.body, { app: 'roster', evidence: 'id_token_aud', status: 'upgraded' });
});

Deno.test('The Roster: another app\'s Apple token is refused for roster, and a Roster token for every other app', async () => {
  for (const aud of [APPLE_BUNDLE_ID, SHANKS_BUNDLE_ID, BECOMINGONE_BUNDLE_ID, SIMPLERITUALS_BUNDLE_ID]) {
    const { handler, service, db } = setup();
    const token = await appleToken({ aud });
    const res = await call(handler, bindRequest({ app: 'roster', provider: 'apple', id_token: token }));
    assertEquals(res.status, 403, aud);
    assertEquals(res.body, { error: 'app_mismatch' });
    assertEquals(service.rpcs.length, 0);
    assertEquals(db.sessionApps.size, 0);
  }
  const roster = await appleToken({ aud: ROSTER_BUNDLE_ID });
  for (const app of ['goodparts', 'shanks', 'becomingone', 'simplerituals']) {
    const { handler, service } = setup();
    const res = await call(handler, bindRequest({ app, provider: 'apple', id_token: roster }));
    assertEquals(res.status, 403, app);
    assertEquals(res.body, { error: 'app_mismatch' });
    assertEquals(service.rpcs.length, 0);
  }
});

Deno.test('The Roster has no Google client: every Google token is refused for roster', async () => {
  const cases: { azp?: string; error: string }[] = [
    { azp: GOOGLE_IOS_AZP, error: 'app_mismatch' },
    { azp: BECOMINGONE_IOS_AZP, error: 'app_mismatch' },
    { azp: UNLISTED_AZP, error: 'token_wrong_azp' },
    { azp: undefined, error: 'token_wrong_azp' },
  ];
  for (const { azp, error } of cases) {
    const { handler, service, db } = setup();
    const token = await googleToken({ azp });
    const res = await call(handler, bindRequest({ app: 'roster', provider: 'google', id_token: token }));
    assertEquals(res.status, 403, String(azp));
    assertEquals(res.body, { error }, String(azp));
    assertEquals(service.rpcs.length, 0);
    assertEquals(db.sessionApps.size, 0);
  }
});
