// Pure-logic tests for the suggest-part-names edge function. Run with:
//   deno test supabase/functions/suggest-part-names/
import { assertEquals } from 'jsr:@std/assert@1';
import {
  buildUser,
  callGateway,
  clampLimit,
  extractJsonObject,
  handler,
  parseSuggestions,
  servingProviderFromResponse,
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

// Handler branches that return before touching Supabase/the AI Gateway (no network).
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
// Note: the env fail-fast branch (missing SUPABASE_URL/ANON_KEY/AI_GATEWAY_API_KEY
// → 500 server_misconfigured) isn't unit-tested on purpose — reading Deno.env would
// force the whole suite to require --allow-env. It's a trivial guard verified on
// deploy; keeping the suite permission-free lets `deno test <dir>` run flag-free.

// --- Gateway behaviour (GOO-425) -------------------------------------------------
//
// These stub globalThis.fetch and pass an explicit GatewayConfig, so they assert what
// the call actually DOES rather than that a keyword appears in the source. The repo-wide
// contract test (worker/src/__tests__/gateway-privacy-contract.test.ts) greps every call
// site for these invariants; it cannot tell whether the handling is correct, only that it
// is present. Both checks are wanted — grep for totality, these for behaviour.

const CFG = { apiKey: 'k', baseUrl: 'https://gw.test/v1', model: 'test/model' };

/** Replace fetch with a scripted sequence of responses; returns the captured bodies. */
function stubFetch(responses: Array<{ status?: number; body: unknown }>) {
  const bodies: Array<Record<string, unknown>> = [];
  const original = globalThis.fetch;
  let i = 0;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return Promise.resolve(
      new Response(JSON.stringify(next.body), { status: next.status ?? 200 }),
    );
  }) as typeof fetch;
  return { bodies, restore: () => { globalThis.fetch = original; } };
}

const completion = (content: string, finish = 'stop') => ({
  choices: [{ message: { content }, finish_reason: finish }],
});

Deno.test('gateway request disables reasoning with effort:none, not enabled:false', async () => {
  const { bodies, restore } = stubFetch([{ body: completion('{"suggestions":[]}') }]);
  try {
    await callGateway(CFG, 'sys', 'usr', null);
  } finally {
    restore();
  }
  // enabled:false only hides the reasoning text — the model still spends the completion
  // budget thinking, which is what truncated this call's JSON against max_tokens 500.
  assertEquals(bodies[0].reasoning, { effort: 'none' });
});

Deno.test('gateway request carries per-request ZDR and the non-CN provider allowlist', async () => {
  const { bodies, restore } = stubFetch([{ body: completion('{"suggestions":[]}') }]);
  try {
    await callGateway(CFG, 'sys', 'usr', null);
  } finally {
    restore();
  }
  // The allowlist and order are hand-maintained copies of the worker's
  // gatewayZdrOptions (GOO-390, 2026-08-14 incident); the worker's
  // gateway-privacy-contract test holds all copies element-equal.
  assertEquals(bodies[0].providerOptions, {
    gateway: {
      zeroDataRetention: true,
      disallowPromptTraining: true,
      only: ['fireworks', 'baseten', 'togetherai', 'azure', 'deepinfra', 'digitalocean', 'openai'],
      order: ['deepinfra', 'digitalocean', 'azure'],
    },
  });
});

Deno.test('provider extraction reads the nested gateway chat shape', () => {
  assertEquals(
    servingProviderFromResponse({
      choices: [
        {
          message: {
            provider_metadata: { gateway: { routing: { resolvedProvider: 'azure' } } },
          },
        },
      ],
    } as Parameters<typeof servingProviderFromResponse>[0]),
    'azure',
  );
  // Legacy top-level shape still wins when present.
  assertEquals(servingProviderFromResponse({ provider: 'Novita' }), 'Novita');
});

Deno.test('a truncated response is retried once with a doubled budget', async () => {
  const { bodies, restore } = stubFetch([
    { body: completion('{"sugg', 'length') },
    { body: completion('{"suggestions":[{"name":"The Critic"}]}') },
  ]);
  let out = '';
  try {
    out = await callGateway(CFG, 'sys', 'usr', null);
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
    await callGateway(CFG, 'sys', 'usr', null);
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
    out = await callGateway(CFG, 'sys', 'usr', null);
  } finally {
    restore();
  }
  assertEquals(bodies.length, 2);
  assertEquals(out.includes('The Guard'), true);
});

Deno.test('a permanent 400 is not retried', async () => {
  const { bodies, restore } = stubFetch([{ status: 400, body: { error: 'bad request' } }]);
  try {
    await callGateway(CFG, 'sys', 'usr', null);
  } catch {
    // expected
  } finally {
    restore();
  }
  assertEquals(bodies.length, 1);
});
