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
  extractJsonObject,
  handler,
  parseSuggestions,
} from './handler.ts';

const post = (body?: unknown, auth = false) =>
  new Request('http://localhost/suggest-part-names', {
    method: 'POST',
    headers: auth ? { Authorization: 'Bearer test' } : {},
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
    await callBedrock(CFG, 'sys', 'usr', null);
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
    out = await callBedrock(CFG, 'sys', 'usr', null);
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
      await callBedrock(CFG, 'sys', 'usr', null);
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
    out = await callBedrock(CFG, 'sys', 'usr', null);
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
    await callBedrock(CFG, 'sys', 'usr', null);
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
    out = await callBedrock(CFG, 'sys', 'usr', null);
  } finally {
    restore();
  }
  assertEquals(bodies.length, 2);
  assertEquals(out.includes('The Guard'), true);
});

Deno.test('a permanent 400 is not retried', async () => {
  const { bodies, restore } = stubFetch([{ status: 400, body: { error: 'bad request' } }]);
  try {
    await callBedrock(CFG, 'sys', 'usr', null);
  } catch {
    // expected
  } finally {
    restore();
  }
  assertEquals(bodies.length, 1);
});
