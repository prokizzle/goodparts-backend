// Pure-logic tests for the suggest-part-names edge function. Run with:
//   deno test supabase/functions/suggest-part-names/
import { assertEquals } from 'jsr:@std/assert@1';
import { buildUser, clampLimit, extractJsonObject, handler, parseSuggestions } from './handler.ts';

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

// Handler branches that return before touching Supabase/OpenRouter (no network).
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
// Note: the env fail-fast branch (missing SUPABASE_URL/ANON_KEY/OPENROUTER_API_KEY
// → 500 server_misconfigured) isn't unit-tested on purpose — reading Deno.env would
// force the whole suite to require --allow-env. It's a trivial guard verified on
// deploy; keeping the suite permission-free lets `deno test <dir>` run flag-free.
