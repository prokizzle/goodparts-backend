// Pure-logic tests for the suggest-part-names edge function. Run with:
//   deno test supabase/functions/suggest-part-names/
import { assert, assertEquals } from 'jsr:@std/assert@1';
import {
  assertBedrockBaseUrl,
  BEDROCK_DEFAULT_BASE_URL,
  BedrockConfigError,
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
// Note: the env fail-fast branch (missing SUPABASE_URL/ANON_KEY/BEDROCK_API_KEY
// → 500 server_misconfigured) isn't unit-tested through the handler on purpose —
// reading Deno.env would force the whole suite to require --allow-env. The config
// resolution it calls, bedrockChatConfigFrom, is tested below with an explicit env.

// --- Bedrock config (GOO-873) ----------------------------------------------------
//
// bedrock.ts is byte-identical to recall-answer's and embed-query's copies (the worker's
// gateway-privacy-contract test holds that); recall-answer's suite tests it in full.

const envOf = (vars: Record<string, string>) => (name: string) => vars[name];

Deno.test('bedrockChatConfigFrom defaults to DeepSeek V3.2 on the us-east-1 runtime', () => {
  assertEquals(bedrockChatConfigFrom(envOf({ BEDROCK_API_KEY: 'k' })), {
    apiKey: 'k',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    model: 'deepseek.v3.2',
  });
  assertEquals(bedrockChatConfigFrom(envOf({ BEDROCK_API_KEY: 'k', BEDROCK_CHAT_MODEL: 'x.y' })).model, 'x.y');
});

Deno.test('bedrockChatConfigFrom fails closed on a missing key or an off-host base URL', () => {
  const cases: Record<string, string>[] = [
    {},
    { BEDROCK_API_KEY: '' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://bedrock-runtime.us-east-1.amazonaws.com.evil.test' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://bedrock-runtime.eu-west-1.amazonaws.com' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'http://bedrock-runtime.us-east-1.amazonaws.com' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://a:b@bedrock-runtime.us-east-1.amazonaws.com' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://bedrock-runtime.us-east-1.amazonaws.com:444' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://bedrock-runtime.us-east-1.amazonaws.com/v1' },
  ];
  for (const vars of cases) {
    let thrown: unknown;
    try {
      bedrockChatConfigFrom(envOf(vars));
    } catch (err) {
      thrown = err;
    }
    assert(thrown instanceof BedrockConfigError, JSON.stringify(vars));
  }
  assertEquals(assertBedrockBaseUrl(`${BEDROCK_DEFAULT_BASE_URL}/`), BEDROCK_DEFAULT_BASE_URL);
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

const CFG = { apiKey: 'bedrock-key', baseUrl: BEDROCK_DEFAULT_BASE_URL, model: 'deepseek.v3.2' };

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
  assertEquals(urls, ['https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions']);
  assertEquals(headers[0].get('Authorization'), 'Bearer bedrock-key');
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
    // The error names the status (and type), never the body or the key.
    assert(message.startsWith(`Bedrock ${r.status}`), message);
    assert(!message.includes('bedrock-key'), message);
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
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  BEDROCK_API_KEY: 'bedrock-key',
};

function stubRoutes(clock: { now: number }) {
  const rpcBodies: Record<string, unknown>[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const reply = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    if (url.endsWith('/auth/v1/user')) return reply({ id: CALLER, aud: 'authenticated' });
    if (url.includes('/rest/v1/rpc/record_edge_llm_call')) {
      rpcBodies.push(JSON.parse(String(init?.body)));
      return reply(true);
    }
    if (url.includes('/rest/v1/parts')) {
      return reply([{ name: 'Part', role_category: 'manager', description: 'Keeps the lists in order' }]);
    }
    if (url.includes('/rest/v1/entry_parts')) return reply([{ quote: 'I keep every list up to date' }]);
    if (url.includes('/openai/v1/chat/completions')) {
      // The model call takes a while, so a record stamped with the clock now would be later.
      clock.now += 5_000;
      return reply({
        choices: [{ message: { content: '{"suggestions":[{"name":"The List Keeper"}]}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
      });
    }
    return Promise.resolve(new Response('unexpected', { status: 599 }));
  }) as typeof fetch;
  return { rpcBodies, restore: () => { globalThis.fetch = original; } };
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
  for (const app of ['becomingone', 'shanks', 'simplerituals']) {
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
