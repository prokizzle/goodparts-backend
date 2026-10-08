// apple-revoke (GOO-837). No test reaches Apple or Supabase: getUser is a fake (or the real
// supabase-js client over a fake fetch), every Apple endpoint is a scripted fake fetch, and the
// Sign in with Apple key is a P-256 pair generated in this file. Synthetic ids only.
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { AuthApiError, AuthRetryableFetchError, AuthUnknownError, createClient, type SupabaseClient } from '@supabase/supabase-js';
import { base64url, decodeProtectedHeader, exportPKCS8, generateKeyPair, type JWTPayload, jwtVerify } from 'jose';
import { type AppleRevokeDeps, createHandler } from './handler.ts';
import {
  APPLE_CLIENTS,
  APPLE_REVOKE_URL,
  APPLE_TOKEN_URL,
  appleClientFor,
  buildClientSecret,
  CLIENT_SECRET_TTL_SECONDS,
} from './apple.ts';

// ---------------------------------------------------------------------------------------------
// Fixtures.

const NOW = Date.parse('2026-10-08T12:00:00Z');
const NOW_S = Math.floor(NOW / 1000);
const CLIENT_ID = 'com.feelingmindful.goodparts';
const USER_A = '00000000-0000-4000-8000-00000000000a';
const APPLE_SUB_A = '000111.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.0001';
const APPLE_SUB_B = '000222.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.0002';
const TEAM_ID = 'TEAM000001';
const KEY_ID = 'KEY0000001';
const AUTH_CODE = 'c0de.authorization.code.sentinel-value-0001';
const REFRESH_TOKEN = 'r.refresh-token-sentinel-0001';
const ACCESS_TOKEN = 'a.access-token-sentinel-0001';

const { privateKey: APPLE_PRIVATE, publicKey: APPLE_PUBLIC } = await generateKeyPair('ES256', { extractable: true });
const PRIVATE_KEY_PEM = await exportPKCS8(APPLE_PRIVATE);
/** How a .p8 key often arrives through a single-line secret store: literal "\n" escapes. */
const PRIVATE_KEY_ESCAPED = PRIVATE_KEY_PEM.trim().split('\n').join('\\n');

const ENV: Record<string, string> = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  APPLE_REVOKE_TEAM_ID: TEAM_ID,
  APPLE_REVOKE_GOODPARTS_KEY_ID: KEY_ID,
  APPLE_REVOKE_GOODPARTS_PRIVATE_KEY: PRIVATE_KEY_PEM,
};

const enc = (value: unknown) => base64url.encode(new TextEncoder().encode(JSON.stringify(value)));

/** An unsigned-looking JWT: only its payload is ever read. */
function jwtWith(payload: Record<string, unknown>): string {
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}.c2lnbmF0dXJlLXNlbnRpbmVs`;
}

const callerJwt = (extra: Record<string, unknown> = {}) =>
  jwtWith({ sub: USER_A, role: 'authenticated', session_id: '10000000-0000-4000-8000-00000000000a', ...extra });

const appleIdToken = (claims: JWTPayload = {}) =>
  jwtWith({ iss: 'https://appleid.apple.com', aud: CLIENT_ID, sub: APPLE_SUB_A, iat: NOW_S, exp: NOW_S + 600, ...claims });

const APPLE_IDENTITY = { id: APPLE_SUB_A, provider: 'apple', identity_data: { sub: APPLE_SUB_A } };
const GOOGLE_IDENTITY = { id: '100000000000000000001', provider: 'google', identity_data: { sub: '100000000000000000001' } };
const DEFAULT_USER = { id: USER_A, identities: [GOOGLE_IDENTITY, APPLE_IDENTITY] };

// ---------------------------------------------------------------------------------------------
// Fakes.

interface FetchCall {
  url: string;
  form: URLSearchParams;
}

type Reply = () => Response | Promise<Response>;

const jsonReply = (status: number, body: unknown): Reply => () =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const TOKENS_OK = (claims: JWTPayload = {}, extra: Record<string, unknown> = {}) =>
  jsonReply(200, {
    access_token: ACCESS_TOKEN,
    refresh_token: REFRESH_TOKEN,
    id_token: appleIdToken(claims),
    token_type: 'Bearer',
    expires_in: 3600,
    ...extra,
  });

interface Setup {
  env?: Record<string, string | undefined>;
  user?: unknown;
  getUser?: () => Promise<{ data: { user: unknown }; error: unknown }>;
  token?: Reply;
  revoke?: Reply;
  timeoutMs?: number;
}

function setup(options: Setup = {}) {
  const fetches: FetchCall[] = [];
  const jwts: string[] = [];
  const env = options.env ?? ENV;
  const client = {
    auth: {
      getUser: (jwt?: string) => {
        jwts.push(String(jwt));
        if (options.getUser) return options.getUser();
        const user = options.user === undefined ? DEFAULT_USER : options.user;
        return Promise.resolve({ data: { user }, error: null });
      },
    },
  } as unknown as SupabaseClient;
  const fetchFake = async (input: string, init: RequestInit) => {
    const form = new URLSearchParams(String(init.body ?? ''));
    fetches.push({ url: input, form });
    assertEquals(init.method, 'POST');
    assertEquals(new Headers(init.headers).get('content-type'), 'application/x-www-form-urlencoded');
    if (input === APPLE_TOKEN_URL) return await (options.token ?? TOKENS_OK())();
    if (input === APPLE_REVOKE_URL) return await (options.revoke ?? (() => new Response(null, { status: 200 })))();
    throw new Error(`unexpected fetch ${input}`);
  };
  const deps: AppleRevokeDeps = {
    env: (name) => env[name],
    serviceClient: () => client,
    fetch: fetchFake,
    now: () => NOW,
    appleTimeoutMs: options.timeoutMs ?? 10_000,
  };
  return { handler: createHandler(deps), fetches, jwts };
}

function revokeRequest(
  body: unknown = { client_id: CLIENT_ID, authorization_code: AUTH_CODE },
  jwt: string | null = callerJwt(),
  method = 'POST',
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (jwt !== null) headers.Authorization = `Bearer ${jwt}`;
  return new Request('https://example.supabase.co/functions/v1/apple-revoke', {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function call(handler: (req: Request) => Promise<Response>, req: Request) {
  const res = await handler(req);
  const text = await res.text();
  assertEquals(res.headers.get('Cache-Control'), 'no-store', `no-store on ${res.status}`);
  const isJson = res.headers.get('Content-Type')?.includes('application/json') ?? false;
  return { status: res.status, text, body: isJson ? JSON.parse(text) : null, headers: res.headers };
}

const tokenCalls = (fetches: FetchCall[]) => fetches.filter((f) => f.url === APPLE_TOKEN_URL);
const revokeCalls = (fetches: FetchCall[]) => fetches.filter((f) => f.url === APPLE_REVOKE_URL);

// ---------------------------------------------------------------------------------------------
// Transport and request shape.

Deno.test('OPTIONS answers the CORS preflight; other methods are 405', async () => {
  const { handler, fetches } = setup();
  const pre = await call(handler, revokeRequest(undefined, null, 'OPTIONS'));
  assertEquals(pre.status, 200);
  assertEquals(pre.text, 'ok');
  assertEquals(pre.headers.get('Access-Control-Allow-Origin'), '*');
  assert(pre.headers.get('Access-Control-Allow-Headers')?.includes('authorization'));
  assert(pre.headers.get('Access-Control-Allow-Methods')?.includes('POST'));
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const res = await call(handler, revokeRequest(undefined, callerJwt(), method));
    assertEquals(res.status, 405, method);
    assertEquals(res.body, { error: 'method_not_allowed' });
  }
  assertEquals(fetches.length, 0);
});

Deno.test('a missing or malformed Authorization header is 401 not_authenticated', async () => {
  const { handler, fetches, jwts } = setup();
  assertEquals((await call(handler, revokeRequest(undefined, null))).body, { error: 'not_authenticated' });
  const basic = revokeRequest();
  basic.headers.set('Authorization', 'Basic abc');
  const res = await call(handler, basic);
  assertEquals(res.status, 401);
  assertEquals(res.body, { error: 'not_authenticated' });
  const empty = revokeRequest();
  empty.headers.set('Authorization', 'Bearer ');
  assertEquals((await call(handler, empty)).status, 401);
  assertEquals(jwts.length, 0);
  assertEquals(fetches.length, 0);
});

Deno.test('a body that is not a valid revoke request is 400 invalid_request', async () => {
  const bodies: unknown[] = [
    'not json',
    '[]',
    'null',
    '"string"',
    {},
    { client_id: CLIENT_ID },
    { authorization_code: AUTH_CODE },
    { client_id: 42, authorization_code: AUTH_CODE },
    { client_id: CLIENT_ID, authorization_code: '' },
    { client_id: CLIENT_ID, authorization_code: 7 },
    { client_id: CLIENT_ID, authorization_code: 'x'.repeat(4097) },
  ];
  for (const body of bodies) {
    const { handler, fetches, jwts } = setup();
    const res = await call(handler, revokeRequest(body));
    assertEquals(res.status, 400, JSON.stringify(body));
    assertEquals(res.body, { error: 'invalid_request' });
    assertEquals(jwts.length, 0);
    assertEquals(fetches.length, 0);
  }
});

Deno.test('a 4096-character authorization code is accepted', async () => {
  const { handler, fetches } = setup();
  const res = await call(handler, revokeRequest({ client_id: CLIENT_ID, authorization_code: 'x'.repeat(4096) }));
  assertEquals(res.status, 204);
  assertEquals(tokenCalls(fetches)[0].form.get('code'), 'x'.repeat(4096));
});

Deno.test('a client_id outside the registry is 400 unknown_client', async () => {
  for (const clientId of ['com.feelingmindful.simplerituals', 'com.feelingmindful.becomingone', 'constructor', '__proto__', '']) {
    const { handler, fetches, jwts } = setup();
    const res = await call(handler, revokeRequest({ client_id: clientId, authorization_code: AUTH_CODE }));
    assertEquals(res.status, 400, clientId);
    assertEquals(res.body, { error: 'unknown_client' });
    assertEquals(jwts.length, 0);
    assertEquals(fetches.length, 0);
  }
});

Deno.test('the registry holds GoodParts only, with its own key names', () => {
  assertEquals(Object.keys(APPLE_CLIENTS), [CLIENT_ID]);
  assertEquals(appleClientFor(CLIENT_ID), {
    app: 'goodparts',
    keyIdEnv: 'APPLE_REVOKE_GOODPARTS_KEY_ID',
    privateKeyEnv: 'APPLE_REVOKE_GOODPARTS_PRIVATE_KEY',
  });
  assertEquals(appleClientFor('toString'), null);
});

Deno.test('missing Supabase env is 500 server_misconfigured', async () => {
  for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
    const { handler, fetches, jwts } = setup({ env: { ...ENV, [name]: undefined } });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 500, name);
    assertEquals(res.body, { error: 'server_misconfigured' });
    assertEquals(jwts.length, 0);
    assertEquals(fetches.length, 0);
  }
});

// ---------------------------------------------------------------------------------------------
// The caller.

Deno.test('getUser verifies the bearer JWT itself', async () => {
  const { handler, jwts } = setup();
  const jwt = callerJwt();
  assertEquals((await call(handler, revokeRequest(undefined, jwt))).status, 204);
  assertEquals(jwts, [jwt]);
});

Deno.test('getUser refusing the JWT is 401 not_authenticated', async () => {
  const refusals: { name: string; getUser: () => Promise<{ data: { user: unknown }; error: unknown }> }[] = [
    { name: '401', getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('bad', 401, 'bad_jwt') }) },
    { name: '403', getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('bad', 403, 'bad_jwt') }) },
    {
      name: 'session_not_found',
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('gone', 403, 'session_not_found') }),
    },
    { name: 'no user', getUser: () => Promise.resolve({ data: { user: null }, error: null }) },
    { name: 'plain error', getUser: () => Promise.resolve({ data: { user: null }, error: { message: 'bad jwt' } }) },
  ];
  for (const { name, getUser } of refusals) {
    const { handler, fetches } = setup({ getUser });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 401, name);
    assertEquals(res.body, { error: 'not_authenticated' }, name);
    assertEquals(fetches.length, 0);
  }
});

Deno.test('getUser failing transiently is 503 auth_unavailable', async () => {
  const failures: { name: string; getUser: () => Promise<{ data: { user: unknown }; error: unknown }> }[] = [
    { name: 'throws', getUser: () => Promise.reject(new TypeError('error sending request')) },
    {
      name: 'retryable',
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthRetryableFetchError('fetch failed', 0) }),
    },
    { name: 'status 0', getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('x', 0, undefined) }) },
    { name: '500', getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('x', 500, undefined) }) },
    { name: '503', getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('x', 503, undefined) }) },
    { name: '429', getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('x', 429, undefined) }) },
    { name: '408', getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError('x', 408, undefined) }) },
    {
      name: 'unknown',
      getUser: () => Promise.resolve({ data: { user: null }, error: new AuthUnknownError('Unexpected token <', new SyntaxError()) }),
    },
  ];
  for (const { name, getUser } of failures) {
    const { handler, fetches } = setup({ getUser });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 503, name);
    assertEquals(res.body, { error: 'auth_unavailable' }, name);
    assertEquals(fetches.length, 0);
  }
});

Deno.test('GoTrue rate limiting or answering non-JSON is 503 auth_unavailable (real client)', async () => {
  const replies: { name: string; reply: () => Response }[] = [
    { name: '429', reply: jsonReply(429, { code: 429, error_code: 'over_request_rate_limit', msg: 'slow' }) as () => Response },
    { name: '502', reply: jsonReply(502, { msg: 'bad gateway' }) as () => Response },
    { name: 'html', reply: () => new Response('<html>Bad</html>', { status: 400, headers: { 'Content-Type': 'text/html' } }) },
  ];
  for (const { name, reply } of replies) {
    const paths: string[] = [];
    const appleFetches: string[] = [];
    const deps: AppleRevokeDeps = {
      env: (n) => ENV[n],
      serviceClient: (url, key) =>
        createClient(url, key, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
          global: {
            fetch: (input: RequestInfo | URL) => {
              paths.push(new URL(input instanceof Request ? input.url : input).pathname);
              return Promise.resolve(reply());
            },
          },
        }),
      fetch: (input) => {
        appleFetches.push(input);
        return Promise.resolve(new Response(null, { status: 500 }));
      },
      now: () => NOW,
      appleTimeoutMs: 10_000,
    };
    const res = await call(createHandler(deps), revokeRequest());
    assertEquals(res.status, 503, name);
    assertEquals(res.body, { error: 'auth_unavailable' }, name);
    assertEquals(paths, ['/auth/v1/user'], name);
    assertEquals(appleFetches.length, 0, name);
  }
});

Deno.test('GoTrue refusing the JWT is 401 not_authenticated (real client)', async () => {
  const deps: AppleRevokeDeps = {
    env: (n) => ENV[n],
    serviceClient: (url, key) =>
      createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { fetch: () => Promise.resolve(jsonReply(403, { code: 403, error_code: 'bad_jwt', msg: 'invalid JWT' })() as Response) },
      }),
    fetch: () => Promise.reject(new Error('apple must not be called')),
    now: () => NOW,
    appleTimeoutMs: 10_000,
  };
  const res = await call(createHandler(deps), revokeRequest());
  assertEquals(res.status, 401);
  assertEquals(res.body, { error: 'not_authenticated' });
});

Deno.test('a caller with no Apple identity is 403 apple_identity_required', async () => {
  const users = [
    { id: USER_A, identities: [GOOGLE_IDENTITY] },
    { id: USER_A, identities: [] },
    { id: USER_A },
    { id: USER_A, identities: [{ provider: 'apple', id: '', identity_data: {} }] },
  ];
  for (const user of users) {
    const { handler, fetches } = setup({ user });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 403, JSON.stringify(user));
    assertEquals(res.body, { error: 'apple_identity_required' });
    assertEquals(fetches.length, 0);
  }
});

Deno.test("the Apple sub falls back to identity_data.sub when the identity's id is absent", async () => {
  const user = { id: USER_A, identities: [{ provider: 'apple', identity_data: { sub: APPLE_SUB_A } }] };
  const { handler, fetches } = setup({ user });
  assertEquals((await call(handler, revokeRequest())).status, 204);
  assertEquals(revokeCalls(fetches).length, 1);
});

Deno.test('an app claim for another app is 403 app_mismatch; a matching or absent claim continues', async () => {
  const mismatch = setup();
  const res = await call(mismatch.handler, revokeRequest(undefined, callerJwt({ app: 'shanks' })));
  assertEquals(res.status, 403);
  assertEquals(res.body, { error: 'app_mismatch' });
  assertEquals(mismatch.fetches.length, 0);

  const matching = setup();
  assertEquals((await call(matching.handler, revokeRequest(undefined, callerJwt({ app: 'goodparts' })))).status, 204);
  const absent = setup();
  assertEquals((await call(absent.handler, revokeRequest(undefined, callerJwt()))).status, 204);
});

// ---------------------------------------------------------------------------------------------
// Secrets and the client secret.

Deno.test('a missing or empty Apple secret is 503 apple_revoke_not_configured, before any call to Apple', async () => {
  for (const name of ['APPLE_REVOKE_TEAM_ID', 'APPLE_REVOKE_GOODPARTS_KEY_ID', 'APPLE_REVOKE_GOODPARTS_PRIVATE_KEY']) {
    for (const value of [undefined, '', '   ']) {
      const { handler, fetches } = setup({ env: { ...ENV, [name]: value } });
      const res = await call(handler, revokeRequest());
      assertEquals(res.status, 503, `${name}=${JSON.stringify(value)}`);
      assertEquals(res.body, { error: 'apple_revoke_not_configured' });
      assertEquals(fetches.length, 0);
    }
  }
});

Deno.test('a private key that will not import is 503 apple_revoke_not_configured, before any call to Apple', async () => {
  const { handler, fetches } = setup({ env: { ...ENV, APPLE_REVOKE_GOODPARTS_PRIVATE_KEY: 'not a key' } });
  const res = await call(handler, revokeRequest());
  assertEquals(res.status, 503);
  assertEquals(res.body, { error: 'apple_revoke_not_configured' });
  assertEquals(fetches.length, 0);
});

Deno.test('the client secret is an ES256 JWT that verifies with the key and carries the right claims', async () => {
  const { handler, fetches } = setup();
  assertEquals((await call(handler, revokeRequest())).status, 204);
  const secrets = fetches.map((f) => f.form.get('client_secret'));
  assertEquals(secrets.length, 2);
  assertEquals(secrets[0], secrets[1]);
  const secret = String(secrets[0]);
  assertEquals(decodeProtectedHeader(secret), { alg: 'ES256', kid: KEY_ID });
  const { payload } = await jwtVerify(secret, APPLE_PUBLIC, {
    algorithms: ['ES256'],
    issuer: TEAM_ID,
    subject: CLIENT_ID,
    audience: 'https://appleid.apple.com',
    currentDate: new Date(NOW),
  });
  assertEquals(payload.iat, NOW_S);
  assertEquals(payload.exp, NOW_S + CLIENT_SECRET_TTL_SECONDS);
  assertEquals(CLIENT_SECRET_TTL_SECONDS, 300);
});

Deno.test('a private key with literal "\\n" escapes works', async () => {
  assert(!PRIVATE_KEY_ESCAPED.includes('\n') && PRIVATE_KEY_ESCAPED.includes('\\n'));
  const { handler, fetches } = setup({ env: { ...ENV, APPLE_REVOKE_GOODPARTS_PRIVATE_KEY: PRIVATE_KEY_ESCAPED } });
  assertEquals((await call(handler, revokeRequest())).status, 204);
  const secret = String(tokenCalls(fetches)[0].form.get('client_secret'));
  await jwtVerify(secret, APPLE_PUBLIC, { currentDate: new Date(NOW) });
  // And directly.
  const direct = await buildClientSecret(CLIENT_ID, { teamId: TEAM_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY_ESCAPED }, NOW_S);
  await jwtVerify(direct, APPLE_PUBLIC, { currentDate: new Date(NOW) });
});

// ---------------------------------------------------------------------------------------------
// The exchange.

Deno.test('the exchange posts the code with the client secret and no redirect_uri', async () => {
  const { handler, fetches } = setup();
  assertEquals((await call(handler, revokeRequest())).status, 204);
  const [exchange] = tokenCalls(fetches);
  assertEquals(fetches[0].url, APPLE_TOKEN_URL);
  assertEquals(exchange.form.get('client_id'), CLIENT_ID);
  assertEquals(exchange.form.get('code'), AUTH_CODE);
  assertEquals(exchange.form.get('grant_type'), 'authorization_code');
  assert(exchange.form.get('client_secret'));
  assertEquals(exchange.form.has('redirect_uri'), false);
  assertEquals([...exchange.form.keys()].sort(), ['client_id', 'client_secret', 'code', 'grant_type']);
});

Deno.test('a failed exchange is 502 apple_exchange_failed and nothing is revoked', async () => {
  const replies: { name: string; reply: Reply }[] = [
    { name: '400', reply: jsonReply(400, { error: 'invalid_grant' }) },
    { name: '500', reply: jsonReply(500, { error: 'server_error' }) },
    { name: 'network', reply: () => Promise.reject(new TypeError('error sending request')) },
    { name: 'non-JSON', reply: () => new Response('<html>oops</html>', { status: 200 }) },
    { name: 'JSON array', reply: jsonReply(200, []) },
    { name: 'JSON null', reply: jsonReply(200, null) },
  ];
  for (const { name, reply } of replies) {
    const { handler, fetches } = setup({ token: reply });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 502, name);
    assertEquals(res.body, { error: 'apple_exchange_failed' }, name);
    assertEquals(revokeCalls(fetches).length, 0, name);
  }
});

Deno.test('an exchange that outlasts the timeout is 502 apple_exchange_failed', async () => {
  const hang: Reply = () => new Promise<Response>(() => {});
  // The fake never settles; only the handler's own abort can end the wait.
  const { handler } = setup({ timeoutMs: 20, token: hang });
  const res = await call(handler, revokeRequest());
  assertEquals(res.status, 502);
  assertEquals(res.body, { error: 'apple_exchange_failed' });
});

Deno.test("an id_token for another Apple user is 403 apple_account_mismatch and nothing is revoked", async () => {
  const replies: { name: string; reply: Reply }[] = [
    { name: 'other sub', reply: TOKENS_OK({ sub: APPLE_SUB_B }) },
    { name: 'no sub', reply: TOKENS_OK({ sub: undefined }) },
    { name: 'no id_token', reply: TOKENS_OK({}, { id_token: undefined }) },
    { name: 'garbage id_token', reply: TOKENS_OK({}, { id_token: 'not.a-jwt' }) },
  ];
  for (const { name, reply } of replies) {
    const { handler, fetches } = setup({ token: reply });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 403, name);
    assertEquals(res.body, { error: 'apple_account_mismatch' }, name);
    assertEquals(tokenCalls(fetches).length, 1, name);
    assertEquals(revokeCalls(fetches).length, 0, name);
  }
});

Deno.test('an id_token for another client is 403 apple_account_mismatch and nothing is revoked', async () => {
  for (const aud of ['com.feelingmindful.awareness', 'com.feelingmindful.goodparts.auth', [CLIENT_ID, 'x'], undefined]) {
    const { handler, fetches } = setup({ token: TOKENS_OK({ aud }) });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 403, JSON.stringify(aud));
    assertEquals(res.body, { error: 'apple_account_mismatch' });
    assertEquals(revokeCalls(fetches).length, 0);
  }
});

// ---------------------------------------------------------------------------------------------
// The revoke.

Deno.test('the refresh token is revoked in preference to the access token', async () => {
  const { handler, fetches } = setup();
  const res = await call(handler, revokeRequest());
  assertEquals(res.status, 204);
  assertEquals(res.text, '');
  const [revoke] = revokeCalls(fetches);
  assertEquals(revoke.form.get('client_id'), CLIENT_ID);
  assertEquals(revoke.form.get('token'), REFRESH_TOKEN);
  assertEquals(revoke.form.get('token_type_hint'), 'refresh_token');
  assert(revoke.form.get('client_secret'));
  assertEquals([...revoke.form.keys()].sort(), ['client_id', 'client_secret', 'token', 'token_type_hint']);
});

Deno.test('with no refresh token the access token is revoked', async () => {
  for (const refresh of [undefined, '']) {
    const { handler, fetches } = setup({ token: TOKENS_OK({}, { refresh_token: refresh }) });
    assertEquals((await call(handler, revokeRequest())).status, 204);
    const [revoke] = revokeCalls(fetches);
    assertEquals(revoke.form.get('token'), ACCESS_TOKEN);
    assertEquals(revoke.form.get('token_type_hint'), 'access_token');
  }
});

Deno.test('no revocable token is 502 apple_revoke_failed', async () => {
  const { handler, fetches } = setup({ token: TOKENS_OK({}, { refresh_token: undefined, access_token: undefined }) });
  const res = await call(handler, revokeRequest());
  assertEquals(res.status, 502);
  assertEquals(res.body, { error: 'apple_revoke_failed' });
  assertEquals(revokeCalls(fetches).length, 0);
});

Deno.test('a failed revoke is 502 apple_revoke_failed', async () => {
  const replies: { name: string; reply: Reply }[] = [
    { name: '400', reply: jsonReply(400, { error: 'invalid_client' }) },
    { name: '503', reply: () => new Response('unavailable', { status: 503 }) },
    { name: 'network', reply: () => Promise.reject(new TypeError('error sending request')) },
  ];
  for (const { name, reply } of replies) {
    const { handler } = setup({ revoke: reply });
    const res = await call(handler, revokeRequest());
    assertEquals(res.status, 502, name);
    assertEquals(res.body, { error: 'apple_revoke_failed' }, name);
  }
});

Deno.test('a revoke that outlasts the timeout is 502 apple_revoke_failed', async () => {
  const { handler } = setup({ timeoutMs: 20, revoke: () => new Promise<Response>(() => {}) });
  const res = await call(handler, revokeRequest());
  assertEquals(res.status, 502);
  assertEquals(res.body, { error: 'apple_revoke_failed' });
});

Deno.test('an unexpected throw is 503 apple_revoke_unavailable', async () => {
  const deps: AppleRevokeDeps = {
    env: (name) => ENV[name],
    serviceClient: () => {
      throw new Error('boom');
    },
    fetch: () => Promise.reject(new Error('unused')),
    now: () => NOW,
    appleTimeoutMs: 10_000,
  };
  const res = await call(createHandler(deps), revokeRequest());
  assertEquals(res.status, 503);
  assertEquals(res.body, { error: 'apple_revoke_unavailable' });
});

// ---------------------------------------------------------------------------------------------
// Logs.

Deno.test('no path logs the code, a token, the client secret, the private key or the caller JWT', async () => {
  const logged: string[] = [];
  const originals = { warn: console.warn, error: console.error, log: console.log, info: console.info, debug: console.debug };
  const capture = (...args: unknown[]) =>
    logged.push(args.map((a) => (a instanceof Error ? `${a.name} ${a.message} ${a.stack}` : JSON.stringify(a) ?? String(a))).join(' '));
  Object.assign(console, { warn: capture, error: capture, log: capture, info: capture, debug: capture });
  const secrets: string[] = [];
  const jwt = callerJwt();
  try {
    const scenarios: Setup[] = [
      {},
      { token: TOKENS_OK({ sub: APPLE_SUB_B }) },
      { token: TOKENS_OK({ aud: 'com.other' }) },
      { token: jsonReply(400, { error: `invalid_grant ${AUTH_CODE}` }) },
      { token: () => Promise.reject(new TypeError(`error ${AUTH_CODE}`)) },
      { token: TOKENS_OK({}, { refresh_token: undefined, access_token: undefined }) },
      { revoke: jsonReply(400, { error: `bad ${REFRESH_TOKEN}` }) },
      { revoke: () => Promise.reject(new TypeError(`error ${REFRESH_TOKEN}`)) },
      { env: { ...ENV, APPLE_REVOKE_GOODPARTS_PRIVATE_KEY: undefined } },
      { env: { ...ENV, APPLE_REVOKE_GOODPARTS_PRIVATE_KEY: `broken ${PRIVATE_KEY_ESCAPED}` } },
      { getUser: () => Promise.reject(new TypeError(`fetch ${jwt}`)) },
      { getUser: () => Promise.resolve({ data: { user: null }, error: new AuthApiError(`bad ${jwt}`, 401, 'bad_jwt') }) },
      { user: { id: USER_A, identities: [GOOGLE_IDENTITY] } },
      { timeoutMs: 5, token: () => new Promise<Response>(() => {}) },
    ];
    for (const scenario of scenarios) {
      const { handler, fetches } = setup(scenario);
      await call(handler, revokeRequest(undefined, jwt));
      for (const f of fetches) {
        const secret = f.form.get('client_secret');
        if (secret) secrets.push(secret);
      }
    }
    const appMismatch = setup();
    await call(appMismatch.handler, revokeRequest(undefined, callerJwt({ app: 'shanks' })));
  } finally {
    Object.assign(console, originals);
  }
  assert(logged.length > 0, 'failures are logged');
  assert(secrets.length > 0);
  const pemBody = PRIVATE_KEY_PEM.split('\n')[1];
  const forbidden = [AUTH_CODE, REFRESH_TOKEN, ACCESS_TOKEN, jwt, jwt.split('.')[1], pemBody, 'PRIVATE KEY', ...secrets];
  for (const line of logged) {
    assert(!line.includes('eyJ'), `a JWT reached the logs: ${line}`);
    for (const value of forbidden) assert(!line.includes(value), `a secret reached the logs: ${line}`);
  }
  // The missing secret is named, never valued.
  assert(logged.some((line) => line.includes('APPLE_REVOKE_GOODPARTS_PRIVATE_KEY')));
  assert(logged.some((line) => line.includes('apple_key_invalid')));
});
