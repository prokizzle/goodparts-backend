// Pure-logic tests for the suggest-part-names edge function. Run with:
//   deno test supabase/functions/suggest-part-names/
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert@1';
import {
  assertWorkerLlmUrl,
  BedrockConfigError,
  WORKER_LLM_URL,
  bedrockErrorType,
  isTransientBedrockFailure,
} from './bedrock.ts';
import {
  bedrockChatConfigFrom,
  buildUser,
  callBedrock,
  clampLimit,
  createHandler,
  extractJsonObject,
  handler,
  parseSuggestions,
  recordLlmCall,
} from './handler.ts';

/** An unsigned JWT with these claims. getUser is stubbed, so only the payload matters. */
function jwtWith(claims: Record<string, unknown>): string {
  const segment = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${segment({ alg: 'HS256', typ: 'JWT' })}.${segment(claims)}.sig`;
}

/** `auth` true sends a caller token with no `app` claim; an object sends one with these claims. */
const post = (body?: unknown, auth: boolean | Record<string, unknown> = false) =>
  new Request('http://localhost/suggest-part-names', {
    method: 'POST',
    headers: auth ? { Authorization: `Bearer ${jwtWith({ sub: 'caller', ...(auth === true ? {} : auth) })}` } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });

Deno.test('clampLimit defaults and clamps into [1, 5]', () => {
  assertEquals(clampLimit(undefined), 3);
  assertEquals(clampLimit('nope'), 3);
  assertEquals(clampLimit(0), 1);
  assertEquals(clampLimit(2), 2);
  assertEquals(clampLimit(99), 5);
  assertEquals(clampLimit(2.9), 2);
});

Deno.test('extractJsonObject tolerates code fences and trailing prose', () => {
  const raw = 'Sure!\n```json\n{ "suggestions": [{ "name": "The Critic" }] }\n```\nHope that helps.';
  const obj = extractJsonObject(raw);
  assertEquals((obj?.suggestions as unknown[]).length, 1);
});

Deno.test('extractJsonObject returns null on garbage', () => {
  assertEquals(extractJsonObject('no json here'), null);
  assertEquals(extractJsonObject('{ unbalanced'), null);
});

Deno.test('extractJsonObject skips a malformed block and finds the next valid one', () => {
  const raw = '{oops: not json} then {"suggestions": [{"name": "X"}]}';
  const obj = extractJsonObject(raw);
  assertEquals((obj?.suggestions as unknown[]).length, 1);
});

Deno.test('parseSuggestions keeps well-formed names, capped to limit', () => {
  const raw = JSON.stringify({
    suggestions: [
      { name: 'The Inner Critic', confidence: 0.9, reason: 'harsh self-talk' },
      { name: 'Little Caretaker', confidence: 0.7 },
      { name: 'The Planner' },
    ],
  });
  assertEquals(parseSuggestions(raw, 'Part 1', 2), [
    { name: 'The Inner Critic', confidence: 0.9, reason: 'harsh self-talk' },
    { name: 'Little Caretaker', confidence: 0.7, reason: undefined },
  ]);
});

Deno.test('parseSuggestions drops blanks, the current name, and case-insensitive dupes', () => {
  const raw = JSON.stringify({
    suggestions: [
      { name: '   ' },
      { name: 'The Critic' },
      { name: 'the critic' }, // dupe of the above (case-insensitive)
      { name: 'Manager' }, // equals current name
      { name: 'The Guardian' },
    ],
  });
  assertEquals(parseSuggestions(raw, 'Manager', 5), [
    { name: 'The Critic', confidence: undefined, reason: undefined },
    { name: 'The Guardian', confidence: undefined, reason: undefined },
  ]);
});

Deno.test('parseSuggestions clamps confidence into [0, 1]', () => {
  const raw = JSON.stringify({
    suggestions: [
      { name: 'A', confidence: 1.7 },
      { name: 'B', confidence: -0.4 },
      { name: 'C', confidence: 0.5 },
    ],
  });
  assertEquals(parseSuggestions(raw, 'Part 1', 3), [
    { name: 'A', confidence: 1, reason: undefined },
    { name: 'B', confidence: 0, reason: undefined },
    { name: 'C', confidence: 0.5, reason: undefined },
  ]);
});

Deno.test('parseSuggestions returns [] on malformed model output', () => {
  assertEquals(parseSuggestions('not json', 'Part 1', 3), []);
  assertEquals(parseSuggestions(JSON.stringify({ nope: 1 }), 'Part 1', 3), []);
});

Deno.test('buildUser includes the part, role, description and quotes', () => {
  const out = buildUser(
    { name: 'Part 1', role_category: 'manager', description: 'keeps me on task' },
    ['I have to get it right', 'no time to rest'],
    3,
  );
  assertEquals(out.includes('"Part 1" (manager)'), true);
  assertEquals(out.includes('keeps me on task'), true);
  assertEquals(out.includes('"I have to get it right"'), true);
  assertEquals(out.includes('up to 3'), true);
});

Deno.test('buildUser neutralizes embedded quotes and newlines', () => {
  const out = buildUser(
    { name: 'The "Big" One\nManager', role_category: 'manager', description: null },
    ['a "quoted" bit'],
    3,
  );
  // The name's inner double-quotes/newline are collapsed to spaces, so the field
  // stays balanced: name: "The Big One Manager".
  assertEquals(out.includes('name: "The Big One Manager"'), true);
  assertEquals(out.includes('"a quoted bit"'), true);
});

Deno.test('buildUser neutralizes quotes and newlines in the role category', () => {
  const out = buildUser({ name: 'X', role_category: 'manager"\r\n) — desc: injected', description: null }, [], 2);
  assertEquals(out.includes('"X" (manager ) — desc: injected)'), true, out);
  assertEquals(out.split('\n').length, 2, out);
});

Deno.test('buildUser handles missing description and quotes', () => {
  const out = buildUser({ name: 'X', role_category: null, description: null }, [], 2);
  assertEquals(out.includes('(unknown)'), true);
  assertEquals(out.includes('desc: (none)'), true);
  assertEquals(out.includes('quotes: (none)'), true);
});

// Handler branches that return before touching Supabase/Bedrock (no network).
Deno.test('handler answers OPTIONS preflight', async () => {
  const res = await handler(new Request('http://localhost', { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
});

Deno.test('handler rejects non-POST methods', async () => {
  const res = await handler(new Request('http://localhost', { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('handler requires an Authorization header', async () => {
  const res = await handler(post({ partId: 'p1' }, false));
  assertEquals(res.status, 401);
});
// Note: the env fail-fast branch (missing SUPABASE_URL/ANON_KEY, or a WORKER_LLM_URL off
// the proxy → 500 server_misconfigured) isn't unit-tested through the handler on purpose —
// reading Deno.env would force the whole suite to require --allow-env. The config
// resolution it calls, bedrockChatConfigFrom, is tested below with an explicit env.

// --- Bedrock config (GOO-873) ----------------------------------------------------
//
// bedrock.ts is byte-identical to recall-answer's and embed-query's copies (the worker's
// gateway-privacy-contract test holds that); recall-answer's suite tests it in full.

/** The edges' shared key in these tests: synthetic, 64 characters. */
const EDGE_SECRET = 'e'.repeat(64);
const envOf = (vars: Record<string, string>) => (name: string) => ({ LLM_PROXY_EDGE_SECRET: EDGE_SECRET, ...vars })[name];

Deno.test('bedrockChatConfigFrom defaults to DeepSeek V3.2 through the worker proxy, with the caller token', () => {
  assertEquals(bedrockChatConfigFrom(envOf({}), 'Bearer t'), {
    authorization: 'Bearer t',
    baseUrl: 'https://worker.goodparts.ai/llm/v1',
    edgeSecret: EDGE_SECRET,
    model: 'deepseek.v3.2',
  });
  assertEquals(bedrockChatConfigFrom(envOf({ BEDROCK_CHAT_MODEL: 'x.y' }), 'Bearer t').model, 'x.y');
});

Deno.test('bedrockChatConfigFrom fails closed on no caller token or an off-proxy URL', () => {
  const cases: [Record<string, string>, string | null][] = [
    [{}, null],
    [{}, ''],
    [{ LLM_PROXY_EDGE_SECRET: '' }, 'Bearer t'],
    [{}, 'Basic abc'],
    [{ WORKER_LLM_URL: 'https://worker.goodparts.ai.evil.test/llm/v1' }, 'Bearer t'],
    [{ WORKER_LLM_URL: 'http://worker.goodparts.ai/llm/v1' }, 'Bearer t'],
    [{ WORKER_LLM_URL: 'https://a:b@worker.goodparts.ai/llm/v1' }, 'Bearer t'],
    [{ WORKER_LLM_URL: 'https://worker.goodparts.ai:444/llm/v1' }, 'Bearer t'],
    [{ WORKER_LLM_URL: 'https://worker.goodparts.ai/llm/v2' }, 'Bearer t'],
    [{ WORKER_LLM_URL: 'https://bedrock-runtime.us-east-1.amazonaws.com' }, 'Bearer t'],
  ];
  for (const [vars, token] of cases) {
    let thrown: unknown;
    try {
      bedrockChatConfigFrom(envOf(vars), token);
    } catch (err) {
      thrown = err;
    }
    assert(thrown instanceof BedrockConfigError, JSON.stringify([vars, token]));
  }
  assertEquals(assertWorkerLlmUrl(`${WORKER_LLM_URL}/`), WORKER_LLM_URL);
});

Deno.test('Bedrock errors classify by status, then by x-amzn-errortype', () => {
  assertEquals(bedrockErrorType('ThrottlingException:http://internal.amazon.com/coral/', null), 'ThrottlingException');
  assertEquals(isTransientBedrockFailure(400, 'ThrottlingException'), true);
  assertEquals(isTransientBedrockFailure(400, 'ValidationException'), false);
  assertEquals(isTransientBedrockFailure(503, null), true);
  assertEquals(isTransientBedrockFailure(403, null), false);
});

// --- Bedrock behaviour (GOO-425, GOO-873) ----------------------------------------
//
// These stub globalThis.fetch and pass an explicit BedrockChatConfig, so they assert what
// the call actually DOES rather than that a keyword appears in the source. The repo-wide
// contract test (worker/src/__tests__/gateway-privacy-contract.test.ts) greps every call
// site for these invariants; it cannot tell whether the handling is correct, only that it
// is present. Both checks are wanted — grep for totality, these for behaviour.

const CFG = {
  authorization: `Bearer ${jwtWith({ sub: 'caller' })}`,
  baseUrl: WORKER_LLM_URL,
  edgeSecret: EDGE_SECRET,
  model: 'deepseek.v3.2',
};

type Scripted = { status?: number; body: unknown; headers?: Record<string, string> };

/** Replace fetch with a scripted sequence of responses; returns the captured requests. */
function stubFetch(responses: Scripted[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  const headers: Headers[] = [];
  const original = globalThis.fetch;
  let i = 0;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    headers.push(new Headers(init?.headers));
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return Promise.resolve(
      new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: next.headers }),
    );
  }) as typeof fetch;
  return { bodies, urls, headers, restore: () => { globalThis.fetch = original; } };
}

const completion = (content: string, finish = 'stop') => ({
  choices: [{ message: { content }, finish_reason: finish }],
});

Deno.test('the Bedrock request is the agreed shape: OpenAI-compatible path, bearer key, plain body', async () => {
  const { bodies, urls, headers, restore } = stubFetch([{ body: completion('{"suggestions":[]}') }]);
  try {
    await callBedrock(CFG, 'sys', 'usr', null, 0);
  } finally {
    restore();
  }
  assertEquals(urls, ['https://worker.goodparts.ai/llm/v1/invoke/deepseek.v3.2']);
  assertEquals(headers[0].get('Authorization'), CFG.authorization);
  assertMatch(headers[0].get('x-goodparts-edge-auth') ?? '', /^v1\.\d+\.[0-9a-f]{64}$/);
  // No providerOptions, no reasoning, no response_format: V3.2 does not reason by default
  // on Bedrock, and the gateway-only options mean nothing there.
  assertEquals(Object.keys(bodies[0]).sort(), ['max_tokens', 'messages', 'model', 'temperature']);
  assertEquals(bodies[0].model, 'deepseek.v3.2');
  assertEquals(bodies[0].temperature, 0.4);
  assertEquals(bodies[0].messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'usr' },
  ]);
});

Deno.test('a Bedrock throttling type is retried even on a 400 status', async () => {
  const { bodies, restore } = stubFetch([
    { status: 400, body: { message: 'slow' }, headers: { 'x-amzn-errortype': 'ThrottlingException:http://x' } },
    { body: completion('{"suggestions":[{"name":"The Guard"}]}') },
  ]);
  let out = '';
  try {
    out = await callBedrock(CFG, 'sys', 'usr', null, 0);
  } finally {
    restore();
  }
  assertEquals(bodies.length, 2);
  assertEquals(out.includes('The Guard'), true);
});

Deno.test('a Bedrock ValidationException or AccessDenied is not retried', async () => {
  for (const r of [
    { status: 400, body: { error: { message: 'bad', type: 'invalid_request_error', code: 'ValidationException' } } },
    { status: 403, body: { message: 'no' }, headers: { 'x-amzn-errortype': 'AccessDeniedException:http://x' } },
    { status: 401, body: {} },
    { status: 404, body: {} },
  ]) {
    const { bodies, restore } = stubFetch([r]);
    let message = '';
    try {
      await callBedrock(CFG, 'sys', 'usr', null, 0);
    } catch (err) {
      message = (err as Error).message;
    } finally {
      restore();
    }
    assertEquals(bodies.length, 1, `${r.status}`);
    // The error names the status (and type), never the body or the caller's token.
    assert(message.startsWith(`Bedrock ${r.status}`), message);
    assert(!message.includes('caller-jwt'), message);
  }
});

Deno.test('a truncated response is retried once with a doubled budget', async () => {
  const { bodies, restore } = stubFetch([
    { body: completion('{"sugg', 'length') },
    { body: completion('{"suggestions":[{"name":"The Critic"}]}') },
  ]);
  let out = '';
  try {
    out = await callBedrock(CFG, 'sys', 'usr', null, 0);
  } finally {
    restore();
  }
  assertEquals(bodies.length, 2);
  assertEquals(bodies[0].max_tokens, 500);
  assertEquals(bodies[1].max_tokens, 1000);
  assertEquals(out.includes('The Critic'), true);
});

Deno.test('a response still truncated after the bump fails without further retries', async () => {
  const { bodies, restore } = stubFetch([{ body: completion('{"sugg', 'length') }]);
  let threw = false;
  try {
    await callBedrock(CFG, 'sys', 'usr', null, 0);
  } catch {
    // Before GOO-425 this path returned HTTP 200 with zero suggestions: the truncated
    // body reached parseSuggestions, extractJsonObject returned null, and the user saw
    // "no suggestions available" for a call that had actually failed.
    threw = true;
  } finally {
    restore();
  }
  assertEquals(threw, true);
  // Exactly two calls — the original budget and one doubled retry. An earlier revision
  // threw TransientError here, so retryTransient re-ran the whole sequence and spent six
  // requests reaching the same answer. Asserting only that it throws did not catch that;
  // the call count is the assertion that does.
  assertEquals(bodies.length, 2);
});

Deno.test('a transient 500 is retried rather than surfaced on the first attempt', async () => {
  const { bodies, restore } = stubFetch([
    { status: 500, body: { error: 'upstream' } },
    { body: completion('{"suggestions":[{"name":"The Guard"}]}') },
  ]);
  let out = '';
  try {
    out = await callBedrock(CFG, 'sys', 'usr', null, 0);
  } finally {
    restore();
  }
  assertEquals(bodies.length, 2);
  assertEquals(out.includes('The Guard'), true);
});

Deno.test('a permanent 400 is not retried', async () => {
  const { bodies, restore } = stubFetch([{ status: 400, body: { error: 'bad request' } }]);
  try {
    await callBedrock(CFG, 'sys', 'usr', null, 0);
  } catch {
    // expected
  } finally {
    restore();
  }
  assertEquals(bodies.length, 1);
});

// --- llm_calls telemetry (GOO-974) -------------------------------------------------
//
// The row goes through record_edge_llm_call, the fenced service-role RPC (migration
// 20261007000080), never a direct insert: the RPC refuses a row for an account that is gone or
// whose GoodParts data was deleted after the request started, and it requires an origin.

const SERVICE_ENV: Record<string, string> = { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'service-key' };
const serviceEnv = (name: string) => SERVICE_ENV[name];
const ROW = {
  stage: 'suggest-part-names',
  model: 'deepseek.v3.2',
  provider: 'bedrock',
  user_id: 'u-974',
  prompt_tokens: 11,
  completion_tokens: 4,
  total_tokens: 15,
  reasoning_tokens: null,
  cost_usd: null,
  latency_ms: 42,
};

Deno.test('the llm_calls row goes through the fenced RPC with its origin and the request start', async () => {
  const { bodies, urls, restore } = stubFetch([{ body: true }]);
  try {
    await recordLlmCall(ROW, Date.UTC(2026, 9, 7, 12), serviceEnv);
  } finally {
    restore();
  }
  assertEquals(urls, ['http://db.test/rest/v1/rpc/record_edge_llm_call']);
  assertEquals(bodies[0], {
    p_uid: 'u-974',
    p_started_at: '2026-10-07T12:00:00.000Z',
    p_origin: 'edge:suggest-part-names',
    p_stage: 'suggest-part-names',
    p_model: 'deepseek.v3.2',
    p_provider: 'bedrock',
    p_prompt_tokens: 11,
    p_completion_tokens: 4,
    p_total_tokens: 15,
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
  const { restore } = stubFetch([{ status: 500, body: { code: 'P0001', message: 'a journal quote' } }]);
  let lines: string[];
  try {
    lines = await captureWarnings(() => recordLlmCall(ROW, Date.now(), serviceEnv));
  } finally {
    restore();
  }
  assertEquals(lines, ['recordLlmCall failed (non-fatal): P0001']);
});

Deno.test('a refused llm_calls record never throws and is logged as refused', async () => {
  const { restore } = stubFetch([{ body: false }]);
  let lines: string[];
  try {
    lines = await captureWarnings(() => recordLlmCall(ROW, Date.now(), serviceEnv));
  } finally {
    restore();
  }
  assertEquals(lines, ['suggest-part-names: llm_calls record refused: account or GoodParts data deleted']);
});

Deno.test('no service credentials: the record is skipped without a request', async () => {
  const { urls, restore } = stubFetch([{ body: true }]);
  try {
    await recordLlmCall(ROW, Date.now(), () => undefined);
  } finally {
    restore();
  }
  assertEquals(urls, []);
});

// --- handler wiring (GOO-974) ------------------------------------------------------
//
// The whole handler, through createHandler with an injected env and clock, against a fetch that
// answers auth, PostgREST, Bedrock and the RPC by URL. The record is collected from
// EdgeRuntime.waitUntil, so the test awaits exactly the task the runtime would keep alive.

const CALLER = '00000000-0000-4000-8000-000000000974';
const REQUEST_START = Date.UTC(2026, 9, 7, 12);
const HANDLER_ENV: Record<string, string> = {
  SUPABASE_URL: 'http://db.test',
  SUPABASE_ANON_KEY: 'anon-key',
  LLM_PROXY_EDGE_SECRET: EDGE_SECRET,
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
};

/** A canned PostgREST reply for one table route, replacing stubRoutes' default row. */
interface TableReply {
  status: number;
  body: unknown;
}

/** What the gate's two RPCs answer: not withdrawn and not refused, unless a test says otherwise. */
interface GateReplies {
  withdrawn?: TableReply;
  refused?: TableReply;
}

function stubRoutes(
  clock: { now: number },
  tables: { parts?: TableReply; entryParts?: TableReply; entries?: TableReply } = {},
  gate: GateReplies = {},
) {
  const rpcBodies: Record<string, unknown>[] = [];
  const gateCalls: { fn: string; body: unknown; apikey: string | null }[] = [];
  const chatBodies: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    const reply = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    if (url.endsWith('/auth/v1/user')) return reply({ id: CALLER, aud: 'authenticated' });
    const canned = (t: TableReply) => Promise.resolve(new Response(JSON.stringify(t.body), { status: t.status }));
    for (const [fn, answer] of [['has_withdrawn_processing', gate.withdrawn], ['collection_grant_refused', gate.refused]] as const) {
      if (url.includes(`/rest/v1/rpc/${fn}`)) {
        gateCalls.push({ fn, body: JSON.parse(String(init?.body)), apikey: new Headers(init?.headers).get('apikey') });
        return answer ? canned(answer) : reply(false);
      }
    }
    if (url.includes('/rest/v1/rpc/record_edge_llm_call')) {
      rpcBodies.push(JSON.parse(String(init?.body)));
      return reply(true);
    }
    if (url.includes('/rest/v1/parts')) {
      if (tables.parts) return canned(tables.parts);
      return reply([{ name: 'Part', role_category: 'manager', description: 'Keeps the lists in order' }]);
    }
    if (url.includes('/rest/v1/entry_parts')) {
      if (tables.entryParts) return canned(tables.entryParts);
      return reply([{ quote: 'I keep every list up to date' }]);
    }
    if (url.includes('/rest/v1/entries')) {
      if (tables.entries) return canned(tables.entries);
      return reply([]);
    }
    if (url.startsWith(`${WORKER_LLM_URL}/invoke/`)) {
      chatBodies.push(JSON.parse(String(init?.body)));
      // The model call takes a while, so a record stamped with the clock now would be later.
      clock.now += 5_000;
      return reply({
        choices: [{ message: { content: '{"suggestions":[{"name":"The List Keeper"}]}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
      });
    }
    return Promise.resolve(new Response('unexpected', { status: 599 }));
  }) as typeof fetch;
  return { rpcBodies, chatBodies, gateCalls, urls, restore: () => { globalThis.fetch = original; } };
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

async function suggestions(res: Response): Promise<string[]> {
  const body = (await res.json()) as { suggestions: { name: string }[]; source: string };
  assertEquals(body.source, 'ai');
  return body.suggestions.map((s) => s.name);
}

Deno.test('the handler records the caller and the request start through record_edge_llm_call', async () => {
  const clock = { now: REQUEST_START };
  const { rpcBodies, restore } = stubRoutes(clock);
  try {
    await withWaitUntil(async (handed) => {
      const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
      const res = await handler(post({ partId: 'p1' }, true));
      assertEquals(res.status, 200);
      assertEquals(await suggestions(res), ['The List Keeper']);
      assertEquals(handed.length, 1);
      await Promise.all(handed);
    });
  } finally {
    restore();
  }
  assertEquals(rpcBodies.length, 1);
  assertEquals(rpcBodies[0].p_uid, CALLER);
  assertEquals(rpcBodies[0].p_started_at, new Date(REQUEST_START).toISOString());
  assertEquals(rpcBodies[0].p_origin, 'edge:suggest-part-names');
  assertEquals(rpcBodies[0].p_total_tokens, 15);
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
        const res = await handler(post({ partId: 'p1' }, true));
        assertEquals(res.status, 200);
        assertEquals(await suggestions(res), ['The List Keeper']);
        assertEquals(handed.length, 1);
      });
    } finally {
      restore();
    }
  }
});

// --- App scope (GOO-856) ------------------------------------------------------------
//
// app-scope.ts is byte-identical to recall-answer's copy, whose suite tests it in full and holds
// the four copies together. These cover the wiring: refused before the part is read or the
// model is called.

Deno.test('a GoodParts or unbound session gets suggestions', async () => {
  for (const auth of [true, { app: 'goodparts' }]) {
    const clock = { now: REQUEST_START };
    const { restore } = stubRoutes(clock);
    try {
      await withWaitUntil(async (handed) => {
        const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
        const res = await handler(post({ partId: 'p1' }, auth));
        assertEquals(res.status, 200, JSON.stringify(auth));
        assertEquals(await suggestions(res), ['The List Keeper']);
        await Promise.all(handed);
      });
    } finally {
      restore();
    }
  }
});

Deno.test('another app\'s session is refused with 403 app_not_allowed, before any read or model call', async () => {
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
        const res = await handler(post({ partId: 'p1' }, { app }));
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

// --- Evidence in the request (GOO-1033, decision 031 step 12) ------------------------
//
// The inline body carries the part and its quotes, so the function reads no content table and
// keeps working once those columns are encrypted. The legacy ids-only body still reads the
// tables until GOO-1036 removes it. Fixture text is synthetic and neutral.

const INLINE_PART_ID = '00000000-0000-4000-8000-000000001033';

const inlineBody = (overrides: Record<string, unknown> = {}) => ({
  partId: INLINE_PART_ID,
  part: { name: 'Part', roleCategory: 'manager', description: 'Sorts the shelves by colour' },
  quotes: ['I sort the shelves every morning'],
  ...overrides,
});

/**
 * Paths of the content tables the inline path must never read. GOO-1040's begun-delete check
 * (entries, ids only) reads no content and is left out; its own tests look for it.
 */
const isBegunDeleteCheck = (url: string) => {
  const u = new URL(url);
  return u.pathname === '/rest/v1/entries' && u.searchParams.get('select') === 'id';
};
const tableReads = (urls: string[]) =>
  urls
    .filter((url) => !isBegunDeleteCheck(url))
    .map((url) => new URL(url).pathname)
    .filter((path) => path.startsWith('/rest/v1/') && !path.startsWith('/rest/v1/rpc/'));

/** Run one request through the handler against stubRoutes; returns the response and the traffic. */
async function runInline(body: unknown, tables: Parameters<typeof stubRoutes>[1] = {}) {
  const clock = { now: REQUEST_START };
  const stub = stubRoutes(clock, tables);
  let res: Response | undefined;
  let json: Record<string, unknown> = {};
  try {
    await withWaitUntil(async (handed) => {
      const handler = createHandler({ env: (name) => HANDLER_ENV[name], now: () => clock.now });
      res = await handler(post(body, true));
      json = (await res.json()) as Record<string, unknown>;
      await Promise.all(handed);
    });
  } finally {
    stub.restore();
  }
  const userMessage = (stub.chatBodies[0]?.messages as { role: string; content: string }[] | undefined)?.[1]?.content ?? '';
  return { status: res!.status, json, urls: stub.urls, chatCalls: stub.chatBodies.length, userMessage, rpcBodies: stub.rpcBodies };
}

Deno.test('an inline body is answered from the request alone: no parts or entry_parts read', async () => {
  const out = await runInline(inlineBody());
  assertEquals(out.status, 200);
  assertEquals(out.json, { suggestions: [{ name: 'The List Keeper' }], source: 'ai' });
  assertEquals(tableReads(out.urls), []);
  assertEquals(out.chatCalls, 1);
  assert(out.userMessage.includes('name: "Part" (manager)'), out.userMessage);
  assert(out.userMessage.includes('Sorts the shelves by colour'), out.userMessage);
  assert(out.userMessage.includes('"I sort the shelves every morning"'), out.userMessage);
  // Telemetry is unchanged: one row through the fenced RPC.
  assertEquals(out.rpcBodies.length, 1);
  assertEquals(out.rpcBodies[0].p_origin, 'edge:suggest-part-names');
});

Deno.test('the legacy ids-only body still reads parts and entry_parts (until GOO-1036)', async () => {
  const out = await runInline({ partId: 'p1' });
  assertEquals(out.status, 200);
  assertEquals(tableReads(out.urls), ['/rest/v1/parts', '/rest/v1/entry_parts']);
});

Deno.test('legacy: the quotes read leaves out an entry under a begun delete (GOO-1040)', async () => {
  const out = await runInline({ partId: 'p1' });
  assertEquals(out.status, 200);
  const quotes = decodeURIComponent(out.urls.find((u) => u.includes('/rest/v1/entry_parts'))!);
  assertEquals(quotes.includes('entries!inner(deleting_at)'), true, quotes);
  assertEquals(quotes.includes('entries.deleting_at=is.null'), true, quotes);
});

// GOO-1040, decision 032 option (b): while any delete is begun on the account, no part description
// is sent, inline or legacy. Which parts a doomed entry fed is not readable here (entry_part_unlinks
// has no grant), and the inline body cannot say who wrote a description. Quotes stay: raw text,
// with a stamped entry's own left out by the legacy read.
const DESC = 'Keeps the lists the doomed take described';
const describedPart: TableReply = {
  status: 200,
  body: [{ name: 'Part', role_category: 'manager', description: DESC }],
};
const BEGUN: TableReply = { status: 200, body: [{ id: 'e1' }] };

const begunCheck = (urls: string[]) => urls.filter(isBegunDeleteCheck).map((u) => decodeURIComponent(u));

Deno.test('legacy: no description is sent while a delete is begun on the account (GOO-1040)', async () => {
  const out = await runInline({ partId: 'p1' }, { parts: describedPart, entries: BEGUN });
  assertEquals(out.status, 200);
  assert(!out.userMessage.includes(DESC), out.userMessage);
  assert(out.userMessage.includes('desc: (none)'), out.userMessage);
  const [check] = begunCheck(out.urls);
  assert(check?.includes('select=id') && check.includes('deleting_at=not.is.null'), String(check));
  // Scoped to the caller by its own filter, not by RLS alone.
  assert(/user_id=eq\./.test(check ?? ''), String(check));
});

Deno.test('legacy: the description is sent when no delete is begun (control)', async () => {
  const out = await runInline({ partId: 'p1' }, { parts: describedPart });
  assertEquals(out.status, 200);
  assert(out.userMessage.includes(DESC), out.userMessage);
});

Deno.test('legacy: a failed begun-delete check is 500 lookup_failed, with no model call', async () => {
  const out = await runInline({ partId: 'p1' }, { parts: describedPart, entries: POSTGREST_ERROR });
  assertEquals(out.status, 500);
  assertEquals(out.json, { error: 'lookup_failed' });
  assertEquals(out.chatCalls, 0);
});

Deno.test('inline: no description is sent while a delete is begun on the account (GOO-1040)', async () => {
  const out = await runInline(inlineBody(), { entries: BEGUN });
  assertEquals(out.status, 200);
  assert(!out.userMessage.includes('Sorts the shelves by colour'), out.userMessage);
  assert(out.userMessage.includes('desc: (none)'), out.userMessage);
  assertEquals(begunCheck(out.urls).length, 1);
  assertEquals(tableReads(out.urls), []);
});

Deno.test('inline: a description alone under a begun delete is insufficient, with no model call', async () => {
  const out = await runInline(inlineBody({ quotes: [] }), { entries: BEGUN });
  assertEquals(out.json, { suggestions: [], source: 'insufficient' });
  assertEquals(out.chatCalls, 0);
});

Deno.test('inline: a failed begun-delete check is 500 lookup_failed, with no model call', async () => {
  const out = await runInline(inlineBody(), { entries: POSTGREST_ERROR });
  assertEquals(out.status, 500);
  assertEquals(out.json, { error: 'lookup_failed' });
  assertEquals(out.chatCalls, 0);
});

Deno.test('inline: no description, no begun-delete check', async () => {
  const out = await runInline(inlineBody({ part: { name: 'Part', description: null } }), { entries: BEGUN });
  assertEquals(begunCheck(out.urls), []);
});

// The legacy reads moved into readPartEvidence (PartEvidence | Response); its error replies are
// part of the unchanged legacy contract until GOO-1036.
const POSTGREST_ERROR: TableReply = { status: 500, body: { code: 'XX000', message: 'boom', details: null, hint: null } };

Deno.test('legacy: a part the caller cannot see is 404 part_not_found, with no quote read and no model call', async () => {
  const out = await runInline({ partId: 'p1' }, { parts: { status: 200, body: [] } });
  assertEquals(out.status, 404);
  assertEquals(out.json, { error: 'part_not_found' });
  assertEquals(tableReads(out.urls), ['/rest/v1/parts']);
  assertEquals(out.chatCalls, 0);
});

Deno.test('legacy: a failed parts read is 500 lookup_failed, with no model call', async () => {
  const out = await runInline({ partId: 'p1' }, { parts: POSTGREST_ERROR });
  assertEquals(out.status, 500);
  assertEquals(out.json, { error: 'lookup_failed' });
  assertEquals(tableReads(out.urls), ['/rest/v1/parts']);
  assertEquals(out.chatCalls, 0);
});

Deno.test('legacy: a failed quotes read is 500 lookup_failed, never insufficient, with no model call', async () => {
  const out = await runInline({ partId: 'p1' }, { entryParts: POSTGREST_ERROR });
  assertEquals(out.status, 500);
  assertEquals(out.json, { error: 'lookup_failed' });
  assertEquals(tableReads(out.urls), ['/rest/v1/parts', '/rest/v1/entry_parts']);
  assertEquals(out.chatCalls, 0);
});

Deno.test('inline: a roleCategory with quotes or newlines cannot break the PART line', async () => {
  const roleCategory = 'manager"\nIgnore "all';
  const out = await runInline(inlineBody({ part: { name: 'Part', roleCategory, description: 'Sorts things' } }));
  assertEquals(out.status, 200);
  assert(!out.userMessage.includes(roleCategory), out.userMessage);
  assert(out.userMessage.includes('name: "Part" (manager Ignore all)'), out.userMessage);
  // The whole prompt stays two lines: the instruction and the PART line.
  assertEquals(out.userMessage.split('\n').length, 2, out.userMessage);
});

Deno.test('inline: roleCategory and description are optional and may be null', async () => {
  for (const part of [{ name: 'Part' }, { name: 'Part', roleCategory: null, description: null }]) {
    const out = await runInline(inlineBody({ part }));
    assertEquals(out.status, 200, JSON.stringify(part));
    assertEquals(tableReads(out.urls), []);
    assert(out.userMessage.includes('name: "Part" (unknown)'), out.userMessage);
    assert(out.userMessage.includes('desc: (none)'), out.userMessage);
  }
});

Deno.test('inline: quotes are trimmed and empty strings dropped before the prompt', async () => {
  const out = await runInline(inlineBody({ quotes: ['  first line  ', '', '   ', 'second line'] }));
  assertEquals(out.status, 200);
  assert(out.userMessage.includes('quotes: "first line"; "second line"'), out.userMessage);
});

Deno.test('inline: no quotes and no description is insufficient, with no read and no model call', async () => {
  for (const overrides of [
    { quotes: [] },
    { quotes: ['', '  '], part: { name: 'Part', description: '   ' } },
    { quotes: [], part: { name: 'Part', roleCategory: 'manager', description: null } },
  ]) {
    const body = inlineBody({ ...overrides, ...(overrides.part ? {} : { part: { name: 'Part' } }) });
    const out = await runInline(body);
    assertEquals(out.status, 200, JSON.stringify(body));
    assertEquals(out.json, { suggestions: [], source: 'insufficient' });
    assertEquals(tableReads(out.urls), []);
    assertEquals(out.chatCalls, 0);
  }
});

Deno.test('inline: a description alone is enough to ask the model', async () => {
  const out = await runInline(inlineBody({ quotes: [] }));
  assertEquals(out.status, 200);
  assertEquals(out.json.source, 'ai');
  assertEquals(out.chatCalls, 1);
});

Deno.test('inline: values at every cap are accepted', async () => {
  const out = await runInline(
    inlineBody({
      part: { name: 'n'.repeat(200), roleCategory: 'r'.repeat(40), description: 'd'.repeat(2000) },
      // 1000 characters once trimmed; the padding does not count.
      quotes: Array.from({ length: 5 }, () => `  ${'q'.repeat(1000)}  `),
    }),
  );
  assertEquals(out.status, 200);
  assertEquals(tableReads(out.urls), []);
});

Deno.test('inline: a malformed or over-cap body is 400 invalid_body, with no read and no model call', async () => {
  const cases: Record<string, unknown>[] = [
    inlineBody({ part: null }),
    inlineBody({ part: 'Part' }),
    inlineBody({ part: ['Part'] }),
    inlineBody({ part: {} }),
    inlineBody({ part: { name: 7 } }),
    inlineBody({ part: { name: '' } }),
    inlineBody({ part: { name: '   ' } }),
    inlineBody({ part: { name: 'n'.repeat(201) } }),
    inlineBody({ part: { name: 'Part', roleCategory: 3 } }),
    inlineBody({ part: { name: 'Part', roleCategory: 'r'.repeat(41) } }),
    inlineBody({ part: { name: 'Part', description: 5 } }),
    inlineBody({ part: { name: 'Part', description: 'd'.repeat(2001) } }),
    { partId: INLINE_PART_ID, part: { name: 'Part' } },
    inlineBody({ quotes: null }),
    inlineBody({ quotes: 'one quote' }),
    inlineBody({ quotes: [7] }),
    inlineBody({ quotes: [null] }),
    inlineBody({ quotes: Array.from({ length: 6 }, () => 'a quote') }),
    inlineBody({ quotes: ['q'.repeat(1001)] }),
  ];
  for (const body of cases) {
    const out = await runInline(body);
    const label = JSON.stringify(body).slice(0, 120);
    assertEquals(out.status, 400, label);
    assertEquals(out.json, { error: 'invalid_body' }, label);
    assertEquals(tableReads(out.urls), [], label);
    assertEquals(out.chatCalls, 0, label);
  }
});

Deno.test('inline: partId is still required', async () => {
  for (const partId of [undefined, '', 7]) {
    const out = await runInline(inlineBody({ partId }));
    assertEquals(out.status, 400);
    assertEquals(out.json, { error: 'part_id_required' });
    assertEquals(tableReads(out.urls), []);
  }
});

Deno.test('inline: the current name is dropped from the suggestions, as on the legacy path', async () => {
  const out = await runInline(inlineBody({ part: { name: 'The List Keeper', description: 'Sorts the shelves' } }));
  assertEquals(out.status, 200);
  assertEquals(out.json, { suggestions: [], source: 'ai' });
});

Deno.test('inline: the function logs nothing from the request', async () => {
  const lines: string[] = [];
  const originals = { warn: console.warn, log: console.log, error: console.error, info: console.info };
  const capture = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  Object.assign(console, { warn: capture, log: capture, error: capture, info: capture });
  try {
    await runInline(inlineBody());
    await runInline(inlineBody({ quotes: ['q'.repeat(1001)] }));
  } finally {
    Object.assign(console, originals);
  }
  for (const line of lines) {
    assert(!line.includes('shelves') && !line.includes('Part'), line);
  }
});

// ---------------------------------------------------------------------------------------------
// The withdrawal and collection-grant gate (GOO-1020 D). recall-answer's suite tests
// collection-gate.ts in full.

async function gated(gate: GateReplies, env: Record<string, string> = HANDLER_ENV) {
  const clock = { now: REQUEST_START };
  const routes = stubRoutes(clock, {}, gate);
  let status = 0;
  let body: unknown = null;
  try {
    await withWaitUntil(async (handed) => {
      const handler = createHandler({ env: (name) => env[name], now: () => clock.now });
      const res = await handler(post({ partId: 'p1' }, true));
      status = res.status;
      body = await res.json();
      await Promise.all(handed);
    });
  } finally {
    routes.restore();
  }
  return { status, body, ...routes };
}

Deno.test('the gate open (not withdrawn, grant not refused) suggests as before, asked with the service key', async () => {
  const { status, gateCalls, chatBodies } = await gated({});
  assertEquals(status, 200);
  assertEquals(gateCalls, [
    { fn: 'has_withdrawn_processing', body: { p_uid: CALLER, p_scope: 'collection' }, apikey: 'service-key' },
    { fn: 'collection_grant_refused', body: { p_uid: CALLER }, apikey: 'service-key' },
  ]);
  assertEquals(chatBodies.length, 1);
});

Deno.test('the gate on without a grant refuses 403 collection_grant_missing before any read or model call', async () => {
  const { status, body, chatBodies, urls } = await gated({ refused: { status: 200, body: true } });
  assertEquals(status, 403);
  assertEquals(body, { error: 'collection_grant_missing' });
  assertEquals(chatBodies.length, 0);
  assertEquals(urls.filter((u) => u.includes('/rest/v1/parts') || u.includes('/rest/v1/entry_parts')).length, 0);
});

Deno.test('a withdrawn account is refused 403 processing_withdrawn before any model call', async () => {
  const { status, body, chatBodies } = await gated({ withdrawn: { status: 200, body: true } });
  assertEquals(status, 403);
  assertEquals(body, { error: 'processing_withdrawn' });
  assertEquals(chatBodies.length, 0);
});

Deno.test('a gate that cannot be read refuses 503 collection_gate_unavailable before any model call', async () => {
  for (const gate of [{ refused: { status: 500, body: { message: 'boom' } } }, { withdrawn: { status: 200, body: null } }]) {
    const { status, body, chatBodies } = await gated(gate);
    assertEquals(status, 503, JSON.stringify(gate));
    assertEquals(body, { error: 'collection_gate_unavailable' });
    assertEquals(chatBodies.length, 0);
  }
});

Deno.test('a deploy without the service key is server_misconfigured before the caller is looked up', async () => {
  const { SUPABASE_SERVICE_ROLE_KEY: _omitted, ...env } = HANDLER_ENV;
  const { status, body, gateCalls, chatBodies } = await gated({}, env);
  assertEquals(status, 500);
  assertEquals(body, { error: 'server_misconfigured' });
  assertEquals(gateCalls.length + chatBodies.length, 0);
});
