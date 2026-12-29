import { assert, assertEquals, assertRejects, assertThrows } from 'jsr:@std/assert@1';
import {
  assertWorkerLlmUrl,
  BedrockConfigError,
  bedrockEndpointFrom,
  bedrockFailure,
  EDGE_AUTH_HEADER,
  EDGE_AUTH_TTL_SECONDS,
  proxyAuthHeaders,
  WORKER_LLM_URL,
} from './bedrock.ts';
import {
  BEDROCK_EMBED_MODEL,
  createHandler,
  EMBED_DIMENSIONS,
  queryFromBody,
  recordLlmCall,
  retryTransient,
  titanEmbedding,
  titanEmbedRequest,
  TransientError,
  validEmbedding,
} from './handler.ts';

// --- Bedrock (GOO-873) -------------------------------------------------------------
//
// bedrock.ts is byte-identical to recall-answer's and suggest-part-names' copies (the worker's
// gateway-privacy-contract test holds that); recall-answer's suite tests it in full.

Deno.test('the embedding model and width are pinned constants', () => {
  // Every vector compared with this one must come from the same model at the same width. GOO-874
  // stores Titan vectors in the embedding_1024 columns, and the web MCP route sends a 1024-wide
  // query to search_entries_1024 by its length (SEARCH_RPC_BY_WIDTH). Changing either constant
  // is a re-embed, not a config edit.
  assertEquals(BEDROCK_EMBED_MODEL, 'amazon.titan-embed-text-v2:0');
  assertEquals(EMBED_DIMENSIONS, 1024);
});

/** The edges' shared key in these tests: synthetic, 64 characters. */
const EDGE_SECRET = 'e'.repeat(64);

function hexOf(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The signature the worker expects (llm-proxy/edge-auth.ts), recomputed independently. */
async function expectedSignature(sub: string, model: string, body: string, expiry: number): Promise<string> {
  const enc = new TextEncoder();
  const digest = hexOf(await crypto.subtle.digest('SHA-256', enc.encode(body)));
  const key = await crypto.subtle.importKey('raw', enc.encode(EDGE_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hexOf(await crypto.subtle.sign('HMAC', key, enc.encode(`v1.${sub}.${model}.${digest}.${expiry}`)));
}

Deno.test('the Titan request is the agreed shape: the proxy route, the caller token, 1024 normalized', async () => {
  const authorization = `Bearer ${jwtWith({ sub: CALLER })}`;
  const [url, init] = await titanEmbedRequest({ authorization, baseUrl: WORKER_LLM_URL, edgeSecret: EDGE_SECRET }, 'a phrase');
  assertEquals(url, 'https://worker.goodparts.ai/llm/v1/invoke/amazon.titan-embed-text-v2%3A0');
  assertEquals(init.method, 'POST');
  assertEquals(new Headers(init.headers).get('Authorization'), authorization);
  assertEquals(new Headers(init.headers).get('Content-Type'), 'application/json');
  assertEquals(JSON.parse(String(init.body)), { inputText: 'a phrase', dimensions: 1024, normalize: true });
});

Deno.test('the edge signs the exact body for this caller and model, as the worker verifies it (review of #1207)', async () => {
  const authorization = `Bearer ${jwtWith({ sub: CALLER })}`;
  const endpoint = { authorization, baseUrl: WORKER_LLM_URL, edgeSecret: EDGE_SECRET };
  const nowMs = 1_800_000_000_000;
  const body = '{"inputText":"a phrase"}';
  const headers = await proxyAuthHeaders(endpoint, BEDROCK_EMBED_MODEL, body, nowMs);
  const expiry = nowMs / 1000 + EDGE_AUTH_TTL_SECONDS;
  assertEquals(headers.Authorization, authorization);
  assertEquals(headers[EDGE_AUTH_HEADER], `v1.${expiry}.${await expectedSignature(CALLER, BEDROCK_EMBED_MODEL, body, expiry)}`);
  // A token that names no subject cannot be signed for: refused before any request.
  await assertRejects(
    () => proxyAuthHeaders({ ...endpoint, authorization: 'Bearer opaque' }, BEDROCK_EMBED_MODEL, body),
    BedrockConfigError,
  );
});

Deno.test('bedrockEndpointFrom needs the caller token and the edge key, and fails closed on the proxy URL', () => {
  const envOf = (vars: Record<string, string>) => (name: string) => ({ LLM_PROXY_EDGE_SECRET: EDGE_SECRET, ...vars })[name];
  assertEquals(bedrockEndpointFrom(envOf({}), 'Bearer t'), { authorization: 'Bearer t', baseUrl: WORKER_LLM_URL, edgeSecret: EDGE_SECRET });
  assertEquals(bedrockEndpointFrom(envOf({ WORKER_LLM_URL: `${WORKER_LLM_URL}/` }), 'Bearer t').baseUrl, WORKER_LLM_URL);
  for (const token of [null, '', 'Basic abc', 'Bearer ']) {
    assertThrows(() => bedrockEndpointFrom(envOf({}), token), BedrockConfigError, undefined, String(token));
  }
  // No edge key, or a short one: no request is built at all, as without the old Bedrock key.
  for (const secret of ['', 'short']) {
    assertThrows(() => bedrockEndpointFrom(envOf({ LLM_PROXY_EDGE_SECRET: secret }), 'Bearer t'), BedrockConfigError);
  }
  for (const url of [
    'https://bedrock-runtime.us-east-1.amazonaws.com',
    'https://worker.goodparts.ai.evil.test/llm/v1',
    'http://worker.goodparts.ai/llm/v1',
    'https://worker.goodparts.ai/vault/v1',
  ]) {
    assertThrows(() => bedrockEndpointFrom(envOf({ WORKER_LLM_URL: url }), 'Bearer t'), BedrockConfigError, undefined, url);
  }
  assertThrows(() => assertWorkerLlmUrl('https://x@worker.goodparts.ai/llm/v1'), BedrockConfigError);
});

Deno.test('titanEmbedding accepts exactly 1024 finite numbers and throws otherwise', () => {
  const ok = Array(1024).fill(0.01);
  assertEquals(titanEmbedding({ embedding: ok, inputTextTokenCount: 3 }), ok);
  const withNaN = Array(1024).fill(0);
  withNaN[3] = Number.NaN;
  for (const bad of [
    { embedding: Array(1536).fill(0) },
    { embedding: Array(1023).fill(0) },
    { embedding: withNaN },
    { embedding: 'nope' },
    { data: [{ embedding: ok }] }, // the gateway's shape is not Titan's
    null,
    [],
  ]) {
    const thrown = assertThrows(() => titanEmbedding(bad));
    // Permanent: retrying the same request gets the same vector back.
    assert(!(thrown instanceof TransientError));
  }
});

Deno.test('Bedrock failures classify transient vs permanent, including x-amzn-errortype', async () => {
  const failure = (status: number, headers: Record<string, string> = {}, body: unknown = {}) =>
    bedrockFailure(new Response(JSON.stringify(body), { status, headers }));
  for (const status of [429, 500, 503]) assert((await failure(status)) instanceof TransientError, `${status}`);
  for (const status of [400, 401, 403, 404]) assert(!((await failure(status)) instanceof TransientError), `${status}`);
  assert((await failure(400, { 'x-amzn-errortype': 'ModelNotReadyException:http://x' })) instanceof TransientError);
  assert((await failure(400, {}, { __type: 'com.amazon#ThrottlingException' })) instanceof TransientError);
  const invalid = await failure(400, { 'x-amzn-errortype': 'ValidationException:http://internal.amazon.com/x' });
  assert(!(invalid instanceof TransientError));
  assertEquals(invalid.message, 'Bedrock 400 ValidationException');
});

Deno.test('embed-query validates its trust-boundary inputs', () => {
  assertEquals(queryFromBody({ query: '  recurring conflict  ' }), 'recurring conflict');
  assertEquals(queryFromBody({ query: '' }), null);
  assertEquals(queryFromBody({ query: 'x'.repeat(1001) }), null);
  assertEquals(validEmbedding(Array(1024).fill(0)), true);
  assertEquals(validEmbedding(Array(1023).fill(0)), false);
  assertEquals(validEmbedding(Array(1536).fill(0)), false);
});

Deno.test('embed-query measures the query it will actually send', () => {
  // The length check used to run on the RAW string, so a 999-character query arriving
  // with whitespace around it was rejected against a limit it was not over.
  const padded = `  ${'x'.repeat(999)}  `;
  assertEquals(padded.length > 1000, true);
  assertEquals(queryFromBody({ query: padded }), 'x'.repeat(999));

  // The limit still binds on the trimmed string, which is what goes upstream.
  assertEquals(queryFromBody({ query: `  ${'x'.repeat(1001)}  ` }), null);
  assertEquals(queryFromBody({ query: 'x'.repeat(1000) }), 'x'.repeat(1000));
});

Deno.test('embed-query rejects a body that is not an object with a usable query', () => {
  assertEquals(queryFromBody(null), null);
  assertEquals(queryFromBody([{ query: 'x' }]), null);
  assertEquals(queryFromBody('query'), null);
  assertEquals(queryFromBody({ query: 42 }), null);
  assertEquals(queryFromBody({}), null);
  assertEquals(queryFromBody({ query: '   ' }), null);
});

Deno.test('validEmbedding rejects non-finite values', () => {
  // A NaN reaching the halfvec cast fails in Postgres rather than here, which surfaces
  // as an opaque 500 a long way from its cause.
  const withNaN = Array(1024).fill(0);
  withNaN[7] = Number.NaN;
  assertEquals(validEmbedding(withNaN), false);

  const withInfinity = Array(1024).fill(0);
  withInfinity[7] = Number.POSITIVE_INFINITY;
  assertEquals(validEmbedding(withInfinity), false);

  assertEquals(validEmbedding('not an array'), false);
  assertEquals(validEmbedding(null), false);
});

// --- Retry behaviour (GOO-425) ---------------------------------------------------
//
// Asserts what the retry DOES, not that the word appears in the source. The repo-wide
// contract test greps every call site for the invariant; it cannot tell correct handling
// from present handling.

Deno.test('retryTransient retries a transient failure and returns the later success', async () => {
  let calls = 0;
  const out = await retryTransient(() => {
    calls++;
    if (calls < 3) return Promise.reject(new TransientError('Bedrock 503'));
    return Promise.resolve('vector');
  });
  assertEquals(calls, 3);
  assertEquals(out, 'vector');
});

Deno.test('retryTransient gives up after the attempt budget', async () => {
  let calls = 0;
  let threw = false;
  try {
    await retryTransient(() => {
      calls++;
      return Promise.reject(new TransientError('Bedrock 503'));
    });
  } catch {
    threw = true;
  }
  assertEquals(calls, 3);
  assertEquals(threw, true);
});

Deno.test('retryTransient does not retry a permanent failure', async () => {
  let calls = 0;
  let threw = false;
  try {
    await retryTransient(() => {
      calls++;
      return Promise.reject(new Error('400 bad request'));
    });
  } catch {
    threw = true;
  }
  // One attempt only: a permanent error must surface immediately rather than costing
  // the user three round trips before the same answer.
  assertEquals(calls, 1);
  assertEquals(threw, true);
});

// --- llm_calls telemetry (GOO-974) -------------------------------------------------
//
// The row goes through record_edge_llm_call, the fenced service-role RPC (migration
// 20261007000080), never a direct insert: the RPC refuses a row for an account that is gone or
// whose GoodParts data was deleted after the request started, and it requires an origin.

const SERVICE_ENV: Record<string, string> = { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'service-key' };
const serviceEnv = (name: string) => SERVICE_ENV[name];
const ROW = {
  stage: 'embed-query',
  model: BEDROCK_EMBED_MODEL,
  provider: 'bedrock',
  user_id: 'u-974',
  prompt_tokens: 7,
  completion_tokens: null,
  total_tokens: 7,
  cost_usd: null,
  latency_ms: 42,
};

function stubRpc(status = 200, body: unknown = true) {
  const urls: string[] = [];
  const bodies: unknown[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    bodies.push(JSON.parse(String(init?.body)));
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { urls, bodies, restore: () => { globalThis.fetch = original; } };
}

Deno.test('the llm_calls row goes through the fenced RPC with its origin and the request start', async () => {
  const { urls, bodies, restore } = stubRpc();
  try {
    await recordLlmCall(ROW, Date.UTC(2026, 9, 7, 12), serviceEnv);
  } finally {
    restore();
  }
  assertEquals(urls, ['http://db.test/rest/v1/rpc/record_edge_llm_call']);
  assertEquals(bodies[0], {
    p_uid: 'u-974',
    p_started_at: '2026-10-07T12:00:00.000Z',
    p_origin: 'edge:embed-query',
    p_stage: 'embed-query',
    p_model: BEDROCK_EMBED_MODEL,
    p_provider: 'bedrock',
    p_prompt_tokens: 7,
    p_completion_tokens: null,
    p_total_tokens: 7,
    p_reasoning_tokens: null,
    p_cost_usd: null,
    p_latency_ms: 42,
  });
});

/** Every console.warn line written while `fn` runs. */
async function captureWarnings(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

Deno.test('a failed llm_calls record never throws and logs the error code only', async () => {
  const { restore } = stubRpc(500, { code: 'P0001', message: 'a search phrase' });
  let lines: string[];
  try {
    lines = await captureWarnings(() => recordLlmCall(ROW, Date.now(), serviceEnv));
  } finally {
    restore();
  }
  assertEquals(lines, ['recordLlmCall failed (non-fatal): P0001']);
});

Deno.test('a refused llm_calls record never throws and is logged as refused', async () => {
  const { restore } = stubRpc(200, false);
  let lines: string[];
  try {
    lines = await captureWarnings(() => recordLlmCall(ROW, Date.now(), serviceEnv));
  } finally {
    restore();
  }
  assertEquals(lines, ['embed-query: llm_calls record refused: account or GoodParts data deleted']);
});

// --- handler wiring (GOO-974) ------------------------------------------------------
//
// The whole handler, through createHandler with an injected env and clock, against a fetch that
// answers auth, Titan and the RPC by URL. The record is collected from EdgeRuntime.waitUntil, so
// the test awaits exactly the task the runtime would keep alive.

const CALLER = '00000000-0000-4000-8000-000000000974';
const REQUEST_START = Date.UTC(2026, 9, 7, 12);
const HANDLER_ENV: Record<string, string> = {
  SUPABASE_URL: 'http://db.test',
  SUPABASE_ANON_KEY: 'anon-key',
  LLM_PROXY_EDGE_SECRET: EDGE_SECRET,
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
};

/** What active_processing_withdrawals answers: no active episode, unless a test says otherwise. */
interface WithdrawalAnswer {
  status: number;
  body: unknown;
}
const NO_WITHDRAWAL: WithdrawalAnswer = { status: 200, body: [] };

/** What collection_grant_refused answers: false (the gate is off or the grant is live), unless a test says otherwise. */
const GRANT_OPEN: WithdrawalAnswer = { status: 200, body: false };

function stubRoutes(
  clock: { now: number },
  withdrawals: WithdrawalAnswer = NO_WITHDRAWAL,
  grant: WithdrawalAnswer = GRANT_OPEN,
) {
  const rpcBodies: Record<string, unknown>[] = [];
  const grantCalls: { body: unknown; apikey: string | null }[] = [];
  const withdrawalBodies: Record<string, unknown>[] = [];
  const titanCalls: string[] = [];
  const titanAuth: (string | null)[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const reply = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    if (url.endsWith('/auth/v1/user')) return reply({ id: CALLER, aud: 'authenticated' });
    if (url.includes('/rest/v1/rpc/active_processing_withdrawals')) {
      const body = input instanceof Request ? null : init?.body;
      withdrawalBodies.push(JSON.parse(String(body)));
      return Promise.resolve(new Response(JSON.stringify(withdrawals.body), { status: withdrawals.status }));
    }
    if (url.includes('/rest/v1/rpc/collection_grant_refused')) {
      grantCalls.push({ body: JSON.parse(String(init?.body)), apikey: new Headers(init?.headers).get('apikey') });
      return Promise.resolve(new Response(JSON.stringify(grant.body), { status: grant.status }));
    }
    if (url.includes('/rest/v1/rpc/record_edge_llm_call')) {
      rpcBodies.push(JSON.parse(String(init?.body)));
      return reply(true);
    }
    if (url.startsWith(`${WORKER_LLM_URL}/invoke/`)) {
      titanCalls.push(url);
      titanAuth.push(new Headers(init?.headers).get('Authorization'));
      // The model call takes a while, so a record stamped with the clock now would be later.
      clock.now += 5_000;
      return reply({ embedding: Array(EMBED_DIMENSIONS).fill(0.01), inputTextTokenCount: 7 });
    }
    return Promise.resolve(new Response('unexpected', { status: 599 }));
  }) as typeof fetch;
  return { rpcBodies, withdrawalBodies, grantCalls, titanCalls, titanAuth, restore: () => { globalThis.fetch = original; } };
}

async function withWaitUntil(fn: (handed: Promise<unknown>[]) => Promise<void>): Promise<void> {
  const g = globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } };
  const previous = g.EdgeRuntime;
  const handed: Promise<unknown>[] = [];
  g.EdgeRuntime = { waitUntil: (p) => { handed.push(p); } };
  try {
    await fn(handed);
  } finally {
    g.EdgeRuntime = previous;
  }
}

/** An unsigned JWT with these claims. getUser is stubbed, so only the payload matters. */
function jwtWith(claims: Record<string, unknown>): string {
  const segment = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${segment({ alg: 'HS256', typ: 'JWT' })}.${segment(claims)}.sig`;
}

const search = (claims: Record<string, unknown> = {}) =>
  new Request('http://localhost/embed-query', {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwtWith({ sub: CALLER, ...claims })}` },
    body: JSON.stringify({ query: 'a search phrase' }),
  });

Deno.test('the handler records the caller and the request start through record_edge_llm_call', async () => {
  const clock = { now: REQUEST_START };
  const { rpcBodies, restore } = stubRoutes(clock);
  try {
    await withWaitUntil(async (handed) => {
      const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
      const res = await handler(search());
      assertEquals(res.status, 200);
      assertEquals(((await res.json()) as { embedding: number[] }).embedding.length, EMBED_DIMENSIONS);
      assertEquals(handed.length, 1);
      await Promise.all(handed);
    });
  } finally {
    restore();
  }
  assertEquals(rpcBodies.length, 1);
  assertEquals(rpcBodies[0].p_uid, CALLER);
  assertEquals(rpcBodies[0].p_started_at, new Date(REQUEST_START).toISOString());
  assertEquals(rpcBodies[0].p_origin, 'edge:embed-query');
  assertEquals(rpcBodies[0].p_prompt_tokens, 7);
});

// --- App scope (GOO-856) ------------------------------------------------------------
//
// app-scope.ts is byte-identical to recall-answer's copy, whose suite tests it in full and holds
// the four copies together. These cover the wiring: refused before Titan or any record.

Deno.test('a GoodParts or unbound session is embedded', async () => {
  for (const claims of [{}, { app: 'goodparts' }]) {
    const clock = { now: REQUEST_START };
    const { restore } = stubRoutes(clock);
    try {
      await withWaitUntil(async (handed) => {
        const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
        assertEquals((await handler(search(claims))).status, 200, JSON.stringify(claims));
        await Promise.all(handed);
      });
    } finally {
      restore();
    }
  }
});

Deno.test('another app\'s session is refused with 403 app_not_allowed, before Titan or a record', async () => {
  for (const app of ['becomingone', 'meditation', 'simplerituals']) {
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url.endsWith('/auth/v1/user')) {
        return Promise.resolve(new Response(JSON.stringify({ id: CALLER, aud: 'authenticated' }), { status: 200 }));
      }
      return Promise.resolve(new Response('unexpected', { status: 599 }));
    }) as typeof fetch;
    try {
      await withWaitUntil(async (handed) => {
        const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => REQUEST_START });
        const res = await handler(search({ app }));
        assertEquals(res.status, 403, app);
        assertEquals(await res.json(), { error: 'app_not_allowed' });
        assertEquals(handed.length, 0);
      });
    } finally {
      globalThis.fetch = original;
    }
    assertEquals(urls.map((url) => new URL(url).pathname), ['/auth/v1/user'], app);
  }
});

Deno.test('a hanging or throwing recorder never changes the response', async () => {
  const recorders = [
    () => new Promise<void>(() => {}),
    () => {
      throw new Error('recorder blew up');
    },
    () => Promise.reject(new Error('recorder rejected')),
  ];
  for (const record of recorders) {
    const clock = { now: REQUEST_START };
    const { restore } = stubRoutes(clock);
    try {
      await withWaitUntil(async (handed) => {
        const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now, record });
        const res = await handler(search());
        assertEquals(res.status, 200);
        assertEquals(((await res.json()) as { embedding: number[] }).embedding.length, EMBED_DIMENSIONS);
        assertEquals(handed.length, 1);
      });
    } finally {
      restore();
    }
  }
});

Deno.test('no service credentials: the record is skipped without a request', async () => {
  const { urls, restore } = stubRpc();
  try {
    await recordLlmCall(ROW, Date.now(), () => undefined);
  } finally {
    restore();
  }
  assertEquals(urls, []);
});

// --- Withdrawals (GOO-1021) ---------------------------------------------------------
//
// The query is journal-derived text on its way to Bedrock, so an account that has withdrawn
// GoodParts processing in either scope is refused here too, not only by the connector before it
// calls this function. A check that cannot answer refuses.

Deno.test('an account with no active withdrawal is asked about by its own id and embedded', async () => {
  const clock = { now: REQUEST_START };
  const { withdrawalBodies, titanCalls, restore } = stubRoutes(clock);
  try {
    await withWaitUntil(async (handed) => {
      const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
      assertEquals((await handler(search())).status, 200);
      await Promise.all(handed);
    });
  } finally {
    restore();
  }
  assertEquals(withdrawalBodies, [{ p_expected_uid: CALLER, p_app: 'goodparts' }]);
  assertEquals(titanCalls.length, 1);
});

Deno.test('the model call goes to the worker proxy with the caller\'s own token, and no key (goodparts-2td)', async () => {
  const clock = { now: REQUEST_START };
  const { titanCalls, titanAuth, restore } = stubRoutes(clock);
  const request = search();
  try {
    await withWaitUntil(async (handed) => {
      const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
      assertEquals((await handler(request)).status, 200);
      await Promise.all(handed);
    });
  } finally {
    restore();
  }
  assertEquals(titanCalls, ['https://worker.goodparts.ai/llm/v1/invoke/amazon.titan-embed-text-v2%3A0']);
  assertEquals(titanAuth, [request.headers.get('Authorization')]);
});

Deno.test('an active withdrawal in either scope is refused with 403 before Titan or a record', async () => {
  for (const scope of ['collection', 'optional_sharing']) {
    const clock = { now: REQUEST_START };
    const episode = { scope, app: 'goodparts', reinstated_at: null, requested_at: '2026-10-09T00:00:00+00:00' };
    const { rpcBodies, titanCalls, restore } = stubRoutes(clock, { status: 200, body: [episode] });
    try {
      await withWaitUntil(async (handed) => {
        const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
        const res = await handler(search());
        assertEquals(res.status, 403, scope);
        assertEquals(await res.json(), { error: 'processing_withdrawn' });
        assertEquals(handed.length, 0);
      });
    } finally {
      restore();
    }
    assertEquals(titanCalls.length, 0, scope);
    assertEquals(rpcBodies.length, 0, scope);
  }
});

Deno.test('a withdrawal check that cannot answer refuses with 503 before Titan', async () => {
  const answers: WithdrawalAnswer[] = [
    { status: 500, body: { code: 'XX000', message: 'boom' } },
    { status: 404, body: { code: 'PGRST202', message: 'not found' } },
    { status: 200, body: { scope: 'collection' } },
    { status: 200, body: null },
  ];
  for (const answer of answers) {
    const clock = { now: REQUEST_START };
    const { titanCalls, restore } = stubRoutes(clock, answer);
    try {
      await withWaitUntil(async (handed) => {
        const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
        const res = await handler(search());
        assertEquals(res.status, 503, JSON.stringify(answer));
        assertEquals(await res.json(), { error: 'withdrawal_check_unavailable' });
        assertEquals(handed.length, 0);
      });
    } finally {
      restore();
    }
    assertEquals(titanCalls.length, 0, JSON.stringify(answer));
  }
});

// ---------------------------------------------------------------------------------------------
// The collection-grant gate (GOO-1020 D). recall-answer's suite tests collection-gate.ts in full.

async function gated(grant: WithdrawalAnswer, env: Record<string, string> = HANDLER_ENV) {
  const clock = { now: REQUEST_START };
  const routes = stubRoutes(clock, NO_WITHDRAWAL, grant);
  let status = 0;
  let body: unknown = null;
  try {
    await withWaitUntil(async (handed) => {
      const handler = createHandler({ env: (name) => env[name], now: () => clock.now });
      const res = await handler(search());
      status = res.status;
      body = await res.json();
      await Promise.all(handed);
    });
  } finally {
    routes.restore();
  }
  return { status, body, ...routes };
}

Deno.test('the gate off (collection_grant_refused answers false) embeds as before, asked with the service key', async () => {
  const { status, grantCalls, titanCalls } = await gated(GRANT_OPEN);
  assertEquals(status, 200);
  assertEquals(grantCalls, [{ body: { p_uid: CALLER }, apikey: 'service-key' }]);
  assertEquals(titanCalls.length, 1);
});

Deno.test('the gate on without a grant refuses 403 collection_grant_missing before Titan or a record', async () => {
  const { status, body, titanCalls, rpcBodies } = await gated({ status: 200, body: true });
  assertEquals(status, 403);
  assertEquals(body, { error: 'collection_grant_missing' });
  assertEquals(titanCalls.length, 0);
  assertEquals(rpcBodies.length, 0);
});

Deno.test('a gate that cannot be read refuses 503 collection_gate_unavailable before Titan', async () => {
  for (const grant of [{ status: 500, body: { message: 'boom' } }, { status: 200, body: null }]) {
    const { status, body, titanCalls } = await gated(grant);
    assertEquals(status, 503, JSON.stringify(grant));
    assertEquals(body, { error: 'collection_gate_unavailable' });
    assertEquals(titanCalls.length, 0);
  }
});

Deno.test('a deploy without the service key is server_misconfigured before the caller is looked up', async () => {
  const { SUPABASE_SERVICE_ROLE_KEY: _omitted, ...env } = HANDLER_ENV;
  const { status, body, grantCalls, titanCalls } = await gated(GRANT_OPEN, env);
  assertEquals(status, 500);
  assertEquals(body, { error: 'server_misconfigured' });
  assertEquals(grantCalls.length + titanCalls.length, 0);
});
