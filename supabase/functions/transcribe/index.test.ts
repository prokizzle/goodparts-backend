import { assert, assertEquals } from 'jsr:@std/assert@1';
import {
  ASSEMBLYAI_BASE,
  runProviderTranscription,
  MAX_AUDIO_BYTES,
  uploadRequest,
  createTranscriptRequest,
  pollUrl,
  deleteRequest,
  parseTranscriptText,
  pollPlan,
  exceedsMaxAudio,
  isDeclaredEmpty,
  handler,
  isUnexpectedCaller,
  EXPECTED_CALLER_HEADER,
  CLOUD_VOICE_PAUSED,
  cloudVoicePaused,
  type TranscribeEgressRow,
} from './handler.ts';

Deno.test('ASSEMBLYAI_BASE is the EU endpoint', () => {
  assertEquals(ASSEMBLYAI_BASE, 'https://api.eu.assemblyai.com');
});

Deno.test('uploadRequest posts raw bytes with the key', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const { url, init } = uploadRequest('k-123', bytes);
  assertEquals(url, 'https://api.eu.assemblyai.com/v2/upload');
  assertEquals(init.method, 'POST');
  assertEquals((init.headers as Record<string, string>).authorization, 'k-123');
  assertEquals(init.body, bytes);
});

Deno.test('createTranscriptRequest sends english audio_url json', () => {
  const { url, init } = createTranscriptRequest('k-123', 'https://cdn/audio');
  assertEquals(url, 'https://api.eu.assemblyai.com/v2/transcript');
  assertEquals(init.method, 'POST');
  const headers = init.headers as Record<string, string>;
  assertEquals(headers.authorization, 'k-123');
  assertEquals(headers['content-type'], 'application/json');
  assertEquals(JSON.parse(init.body as string), {
    audio_url: 'https://cdn/audio',
    language_code: 'en',
  });
});

Deno.test('pollUrl targets the transcript by id', () => {
  assertEquals(pollUrl('t-9'), 'https://api.eu.assemblyai.com/v2/transcript/t-9');
});

Deno.test('deleteRequest DELETEs the transcript (discard)', () => {
  const { url, init } = deleteRequest('k-123', 't-9');
  assertEquals(url, 'https://api.eu.assemblyai.com/v2/transcript/t-9');
  assertEquals(init.method, 'DELETE');
  assertEquals((init.headers as Record<string, string>).authorization, 'k-123');
});

Deno.test('parseTranscriptText reads a completed transcript', () => {
  assertEquals(parseTranscriptText({ status: 'completed', text: 'hello world' }), {
    status: 'completed',
    text: 'hello world',
    error: null,
  });
});

Deno.test('parseTranscriptText treats a genuinely empty completed text as success', () => {
  // The user said nothing — that's a valid (silent) result, not an error.
  assertEquals(parseTranscriptText({ status: 'completed', text: '' }), {
    status: 'completed',
    text: '',
    error: null,
  });
});

Deno.test('parseTranscriptText treats a completed transcript missing text as malformed', () => {
  const result = parseTranscriptText({ status: 'completed' });
  assertEquals(result.status, 'error');
  assertEquals(result.text, null);
  assertEquals(typeof result.error, 'string');
});

Deno.test('parseTranscriptText treats a non-string text on completed as malformed', () => {
  assertEquals(parseTranscriptText({ status: 'completed', text: 42 }).status, 'error');
});

Deno.test('parseTranscriptText surfaces an error status', () => {
  assertEquals(parseTranscriptText({ status: 'error', error: 'bad audio' }), {
    status: 'error',
    text: null,
    error: 'bad audio',
  });
});

Deno.test('parseTranscriptText treats an unknown/malformed body as an error', () => {
  assertEquals(parseTranscriptText(null).status, 'error');
  assertEquals(parseTranscriptText({ status: 'weird' }).status, 'error');
});

Deno.test('parseTranscriptText passes through queued/processing', () => {
  assertEquals(parseTranscriptText({ status: 'queued' }).status, 'queued');
  assertEquals(parseTranscriptText({ status: 'processing' }).status, 'processing');
});

Deno.test('pollPlan backs off and gives up after the cap', () => {
  // pollPlan(attempt) is called AFTER that attempt's poll, to decide the gap before
  // the next one. A 30-min entry can take AssemblyAI ~30-60s; worst case here is
  // 2000+3000+4000 + 21×5000 ≈ 114s across 25 total attempts (attempt 0 itself polls
  // immediately, with no upfront sleep, so this is the delay-BETWEEN-attempts bound).
  // The cap is kept well under 30 attempts (~139s) specifically to leave headroom
  // for the post-poll discard call under Supabase's ~150s Edge wall-clock limit.
  assertEquals(pollPlan(0).done, false);
  assertEquals(pollPlan(0).delayMs, 2000);
  assertEquals(pollPlan(1).delayMs, 3000);
  assertEquals(pollPlan(2).delayMs, 4000);
  assertEquals(pollPlan(3).delayMs, 5000);
  assertEquals(pollPlan(23).done, false);
  assertEquals(pollPlan(23).delayMs, 5000);
  assertEquals(pollPlan(24).done, true); // the 25th attempt already ran — give up
});

Deno.test('exceedsMaxAudio allows a missing or under-cap Content-Length', () => {
  assertEquals(exceedsMaxAudio(null), false);
  assertEquals(exceedsMaxAudio('1000'), false);
  assertEquals(exceedsMaxAudio(String(MAX_AUDIO_BYTES)), false);
});

Deno.test('exceedsMaxAudio rejects a Content-Length over the cap', () => {
  assertEquals(exceedsMaxAudio(String(MAX_AUDIO_BYTES + 1)), true);
});

Deno.test('exceedsMaxAudio treats a non-numeric Content-Length as not-yet-exceeded', () => {
  // Deferred to the post-buffering byteLength recheck in the handler, not rejected here.
  assertEquals(exceedsMaxAudio('not-a-number'), false);
});

Deno.test('isDeclaredEmpty flags a Content-Length of exactly zero', () => {
  assertEquals(isDeclaredEmpty('0'), true);
});

Deno.test('isDeclaredEmpty allows a missing, non-zero, or non-numeric Content-Length', () => {
  // A liar or an omitter isn't caught here — that's the post-upload counted() === 0
  // check in runProviderTranscription, the real enforcement this only fast-paths.
  assertEquals(isDeclaredEmpty(null), false);
  assertEquals(isDeclaredEmpty('1000'), false);
  assertEquals(isDeclaredEmpty('not-a-number'), false);
});

// Handler GUARD paths that return before touching Deno.env/Supabase/AssemblyAI (no
// network, no env access) — mirrors suggest-part-names' unit-testable surface.
Deno.test('handler answers OPTIONS preflight with CORS', async () => {
  const res = await handler(new Request('http://localhost/transcribe', { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), '*');
});

Deno.test('handler rejects non-POST methods', async () => {
  const res = await handler(new Request('http://localhost/transcribe', { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('handler requires an Authorization header', async () => {
  const res = await handler(new Request('http://localhost/transcribe', { method: 'POST' }));
  assertEquals(res.status, 401);
});

Deno.test('handler rejects an oversized body via Content-Length before touching env/network', async () => {
  const res = await handler(
    new Request('http://localhost/transcribe', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Length': String(MAX_AUDIO_BYTES + 1),
      },
    }),
  );
  assertEquals(res.status, 413);
});

Deno.test('handler rejects a declared-empty body via Content-Length with zero fetch calls', async () => {
  // '0' is unambiguous — this must return before Deno.env/Supabase/AssemblyAI, so
  // nothing (not even an incidental fetch from a Supabase client) should ever fire.
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    fetchCalls++;
    return originalFetch(...args);
  }) as typeof fetch;
  try {
    const res = await handler(
      new Request('http://localhost/transcribe', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test',
          'Content-Length': '0',
        },
      }),
    );
    assertEquals(res.status, 400);
    assertEquals(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
// Note: a *present-but-invalid* token (e.g. "Bearer test") isn't unit-tested here —
// verifying it requires reaching Deno.env (SUPABASE_URL/ANON_KEY) and then Supabase's
// getUser(), which would force this suite to require --allow-env or hit the network.
// Same tradeoff suggest-part-names makes for its env fail-fast branch; the absent-header
// case above already exercises the pre-network/pre-env 401 guard.

// --- The discard invariant, asserted as BEHAVIOUR (GOO-427) ---------------------------
//
// `deleteRequest` is covered above, but only as a pure builder: it proves the DELETE can be
// constructed, never that it is sent. The property that matters — a transcript this
// function created is discarded from the provider before it returns — had no test at all,
// on the one path carrying raw voice audio rather than derived text.
//
// These stub fetch and drive the real control flow, so removing the `finally` discard fails
// them. See also the repo-wide guard in worker/src/__tests__/provider-discard-contract.test.ts,
// which catches a NEW call site that never discards; this catches THIS one regressing.

interface StubbedCall {
  method: string;
  url: string;
}

/** Routes by "METHOD path", records every call, and 404s anything unscripted.
 *  A fetch body may now be a ReadableStream (the streaming upload) — a stub that never
 *  consumes it can deadlock a half-duplex fetch, so drain it here before responding. */
function stubFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: StubbedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    if (init?.body instanceof ReadableStream) {
      const reader = init.body.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    }
    const key = `${method} ${url.replace(ASSEMBLYAI_BASE, '')}`;
    const route = routes[key];
    if (!route) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const streamOf = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      c.close();
    },
  });

const deleted = (calls: StubbedCall[]) =>
  calls.filter((c) => c.method === 'DELETE' && c.url === `${ASSEMBLYAI_BASE}/v2/transcript/t1`);

Deno.test('a completed transcript is discarded from the provider', async () => {
  const { calls, restore } = stubFetch({
    'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
    'POST /v2/transcript': { body: { id: 't1' } },
    'GET /v2/transcript/t1': { body: { status: 'completed', text: 'the words' } },
    'DELETE /v2/transcript/t1': { body: {} },
  });
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])));
    assertEquals(res.status, 200);
    assertEquals((await res.json()).text, 'the words');
    assertEquals(deleted(calls).length, 1);
  } finally {
    restore();
  }
});

Deno.test('a provider-side transcription error is still discarded', async () => {
  const { calls, restore } = stubFetch({
    'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
    'POST /v2/transcript': { body: { id: 't1' } },
    'GET /v2/transcript/t1': { body: { status: 'error', error: 'provider said no' } },
    'DELETE /v2/transcript/t1': { body: {} },
  });
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])));
    assertEquals(res.status, 502);
    // The audio reached the provider whether or not it transcribed, so the discard is not
    // conditional on success — that is what putting it in a `finally` buys.
    assertEquals(deleted(calls).length, 1);
  } finally {
    restore();
  }
});

Deno.test('a failing poll still discards the transcript it created', async () => {
  const { calls, restore } = stubFetch({
    'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
    'POST /v2/transcript': { body: { id: 't1' } },
    'GET /v2/transcript/t1': { status: 500, body: {} },
    'DELETE /v2/transcript/t1': { body: {} },
  });
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])));
    assertEquals(res.status, 502);
    assertEquals(deleted(calls).length, 1);
  } finally {
    restore();
  }
});

// The header's documented caveat, pinned as a test rather than left as prose. This is the
// ONE path where audio can outlive the request: the upload landed, but no transcript id
// came back, so there is nothing to address a DELETE to. Asserting it keeps the gap
// visible and makes it obvious if a future change closes it — this test would start
// failing, which is the signal to update decision 004 and delete it.
Deno.test('KNOWN GAP: a failed transcript-create leaves the upload undiscarded', async () => {
  const { calls, restore } = stubFetch({
    'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
    'POST /v2/transcript': { status: 500, body: {} },
  });
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])));
    assertEquals(res.status, 502);
    assertEquals(calls.filter((c) => c.method === 'DELETE').length, 0);
  } finally {
    restore();
  }
});

// --- Streaming cap enforcement (Task 5) ------------------------------------------------
//
// arrayBuffer() used to buffer the whole body before any real size check ran. The stream
// now enforces MAX_AUDIO_BYTES as bytes actually flow through it, so an over-cap body
// aborts mid-upload rather than after being fully buffered — and, either way, never gets
// far enough to create a transcript that would need discarding.

Deno.test('an over-cap body aborts during upload with 413 and never creates a transcript', async () => {
  const { calls, restore } = stubFetch({
    'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
  });
  try {
    const big = new Uint8Array(1024);
    // MAX_AUDIO_BYTES / 1024 + 1 chunks exceeds the cap mid-stream.
    const chunks = Array.from({ length: Math.ceil(MAX_AUDIO_BYTES / 1024) + 1 }, () => big);
    const res = await runProviderTranscription('k', streamOf(...chunks));
    assertEquals(res.status, 413);
    assertEquals(calls.filter((c) => c.url.endsWith('/v2/transcript')).length, 0);
  } finally {
    restore();
  }
});

Deno.test('a zero-byte body returns 400 and never creates a transcript', async () => {
  const { calls, restore } = stubFetch({
    'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
  });
  try {
    const res = await runProviderTranscription('k', streamOf());
    assertEquals(res.status, 400);
    assertEquals(calls.filter((c) => c.url.endsWith('/v2/transcript')).length, 0);
  } finally {
    restore();
  }
});

// --- Mechanism-sensitivity: decide from state, never from error identity across fetch --
//
// Real Deno fetch does not preserve AudioTooLargeError's class identity when a request-body
// stream errors mid-upload: ext:deno_fetch catches whatever the stream errored with and
// re-throws `TypeError: fetch failed` whose `.cause` is a brand-new PLAIN Error carrying only
// the original message. `stubFetch` above is a same-realm function that drains the stream
// directly, so AudioTooLargeError surfaces to its catch as itself — it never exercises that
// wrapping, and would pass even if byteCappedStream's caller went back to `e instanceof
// AudioTooLargeError`. These tests build stubs that reproduce the real shape instead.

Deno.test('an over-cap body still 413s when fetch wraps the abort as real Deno fetch does', async () => {
  const originalFetch = globalThis.fetch;
  const calls: StubbedCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    if (init?.body instanceof ReadableStream) {
      // Drain byteCappedStream's own output. Its transform errors with AudioTooLargeError
      // once the running count passes the cap, which rejects this read — catch that and
      // re-wrap it the way ext:deno_fetch does: identity stripped, message preserved.
      try {
        const reader = init.body.getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch (streamErr) {
        throw new TypeError('fetch failed', { cause: new Error((streamErr as Error).message) });
      }
    }
    const key = `${method} ${url.replace(ASSEMBLYAI_BASE, '')}`;
    if (key === 'POST /v2/upload') {
      return new Response(JSON.stringify({ upload_url: 'https://upload/1' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  try {
    const big = new Uint8Array(1024);
    const chunks = Array.from({ length: Math.ceil(MAX_AUDIO_BYTES / 1024) + 1 }, () => big);
    const res = await runProviderTranscription('k', streamOf(...chunks));
    assertEquals(res.status, 413);
    assertEquals(calls.filter((c) => c.url.endsWith('/v2/transcript')).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('an upstream that answers before draining the body returns 502 without creating a transcript', async () => {
  // fetch can RESOLVE before the request stream finishes — a server that answers early
  // leaves counted() at a partial, under-cap value with no error ever crossing the fetch
  // boundary. completed() is what catches this: it's only set in byteCappedStream's
  // flush(), which never runs unless the stream is read all the way to `done`. The source
  // here is itself oversized (more chunks than the cap allows if it were fully drained) to
  // prove this returns 502 rather than 413 — the cap check never even gets the chance to
  // see the full count, because the response arrives first.
  const originalFetch = globalThis.fetch;
  const calls: StubbedCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    const key = `${method} ${url.replace(ASSEMBLYAI_BASE, '')}`;
    if (key === 'POST /v2/upload' && init?.body instanceof ReadableStream) {
      // Read a couple of chunks, then answer WITHOUT reaching `done` on the rest.
      const reader = init.body.getReader();
      await reader.read();
      await reader.read();
      return new Response(JSON.stringify({ upload_url: 'https://upload/1' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  try {
    const big = new Uint8Array(1024);
    const chunks = Array.from({ length: Math.ceil(MAX_AUDIO_BYTES / 1024) + 1 }, () => big);
    const res = await runProviderTranscription('k', streamOf(...chunks));
    assertEquals(res.status, 502);
    assertEquals(calls.filter((c) => c.url.endsWith('/v2/transcript')).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- The expected-caller check (GOO-678) -----------------------------------------------
//
// `invoke` reads the session token again just before it fetches, so the client's own
// pre-send ownership check is stale by the time the request goes out: a sign-in landing in
// that window sends one account's audio under another account's JWT. GOO-557 closed the
// same window on the RPC path (assert_expected_caller); these cover it here.
//
// Unlike the guard paths above, these DO reach Deno.env and Supabase's getUser() — stubbing
// fetch covers that too (getUser() is a single GET /auth/v1/user), which is what makes the
// "and no provider fetch happened" half assertable at all.

Deno.test('isUnexpectedCaller treats an absent, empty or whitespace header as no expectation', () => {
  assertEquals(isUnexpectedCaller(null, 'uid-A'), false);
  assertEquals(isUnexpectedCaller('', 'uid-A'), false);
  assertEquals(isUnexpectedCaller('   ', 'uid-A'), false);
});

Deno.test('isUnexpectedCaller accepts a matching header, ignoring surrounding whitespace', () => {
  assertEquals(isUnexpectedCaller('uid-A', 'uid-A'), false);
  assertEquals(isUnexpectedCaller(' uid-A\t', 'uid-A'), false);
});

Deno.test('isUnexpectedCaller rejects a different or malformed account', () => {
  assertEquals(isUnexpectedCaller('uid-B', 'uid-A'), true);
  // Compared as text, mirroring assert_expected_caller(): a header that is not even a uuid is
  // a mismatch rather than a cast error surfacing as some unrelated failure.
  assertEquals(isUnexpectedCaller('not-a-uuid', 'uid-A'), true);
  assertEquals(isUnexpectedCaller('uid-A', null), true);
});

const EXPECTED_ENV: Record<string, string> = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  ASSEMBLYAI_API_KEY: 'k',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
};

/** Set the four env vars the handler fails fast on, and restore whatever was there. */
function withHandlerEnv(): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(EXPECTED_ENV)) {
    previous.set(name, Deno.env.get(name));
    Deno.env.set(name, value);
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  };
}

/**
 * Answers Supabase's getUser() with `uid`, the kill switches (GOO-1019; all on unless `switches`
 * says otherwise, or a status to fail the read), plus the full AssemblyAI happy path.
 */
function stubAuthedFetch(
  uid: string,
  switches: { status: number; body: unknown } = { status: 200, body: [{ key: 'cloud_voice', enabled: true }] },
  gate: { withdrawn?: { status: number; body: unknown }; refused?: { status: number; body: unknown } } = {},
) {
  const calls: StubbedCall[] = [];
  const gateCalls: { fn: string; body: unknown; apikey: string | null }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    calls.push({ method, url });
    if (init?.body instanceof ReadableStream) {
      const reader = init.body.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    }
    if (url.startsWith(`${EXPECTED_ENV.SUPABASE_URL}/auth/v1/user`)) {
      return new Response(JSON.stringify({ id: uid, aud: 'authenticated' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    // GOO-1020: the gate's two RPCs, not withdrawn and not refused unless a test says otherwise.
    for (const [fn, answer] of [['has_withdrawn_processing', gate.withdrawn], ['collection_grant_refused', gate.refused]] as const) {
      if (url.startsWith(`${EXPECTED_ENV.SUPABASE_URL}/rest/v1/rpc/${fn}`)) {
        gateCalls.push({ fn, body: JSON.parse(String(init?.body)), apikey: new Headers(init?.headers).get('apikey') });
        const reply = answer ?? { status: 200, body: false };
        return new Response(JSON.stringify(reply.body), {
          status: reply.status,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    if (url.startsWith(`${EXPECTED_ENV.SUPABASE_URL}/rest/v1/rpc/current_kill_switches`)) {
      return new Response(JSON.stringify(switches.body), {
        status: switches.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    const routes: Record<string, unknown> = {
      'POST /v2/upload': { upload_url: 'https://upload/1' },
      'POST /v2/transcript': { id: 't1' },
      'GET /v2/transcript/t1': { status: 'completed', text: 'the words' },
      'DELETE /v2/transcript/t1': {},
    };
    const key = `${method} ${url.replace(ASSEMBLYAI_BASE, '')}`;
    if (!(key in routes)) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as typeof fetch;
  return { calls, gateCalls, restore: () => { globalThis.fetch = original; } };
}

const providerCalls = (calls: StubbedCall[]) =>
  calls.filter((c) => c.url.startsWith(ASSEMBLYAI_BASE));

/** An unsigned JWT with these claims. getUser is stubbed, so only the payload matters. */
function jwtWith(claims: Record<string, unknown>): string {
  const segment = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${segment({ alg: 'HS256', typ: 'JWT' })}.${segment(claims)}.sig`;
}

/** A take sent with a caller token carrying `claims` (no `app` claim by default). */
function postAudio(headers: Record<string, string>, claims: Record<string, unknown> = {}): Request {
  return new Request('http://localhost/transcribe', {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwtWith({ sub: 'caller', ...claims })}`, ...headers },
    body: new Uint8Array([1, 2, 3]),
  });
}

Deno.test('a header naming the authenticated caller passes through to the provider', async () => {
  const restoreEnv = withHandlerEnv();
  const { calls, restore } = stubAuthedFetch('uid-A');
  try {
    const res = await handler(postAudio({ 'x-goodparts-expected-uid': 'uid-A' }));
    assertEquals(res.status, 200);
    assertEquals((await res.json()).text, 'the words');
    assertEquals(providerCalls(calls).length > 0, true);
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test('a header naming a different account is refused with 403 session_mismatch and no provider call', async () => {
  const restoreEnv = withHandlerEnv();
  // The account that signed in DURING the client's send — the JWT resolves to uid-B while the
  // take was recorded under uid-A.
  const { calls, restore } = stubAuthedFetch('uid-B');
  try {
    const res = await handler(postAudio({ 'x-goodparts-expected-uid': 'uid-A' }));
    assertEquals(res.status, 403);
    assertEquals((await res.json()).error, 'session_mismatch');
    // The whole point of checking here rather than after the upload: no audio left the
    // function, and no AssemblyAI credit was spent.
    assertEquals(providerCalls(calls).length, 0);
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test('a whitespace-only header is no expectation, so the request proceeds as before', async () => {
  const restoreEnv = withHandlerEnv();
  const { calls, restore } = stubAuthedFetch('uid-B');
  try {
    const res = await handler(postAudio({ 'x-goodparts-expected-uid': '   ' }));
    assertEquals(res.status, 200);
    assertEquals(providerCalls(calls).length > 0, true);
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test('a malformed header is a mismatch rather than a cast error', async () => {
  const restoreEnv = withHandlerEnv();
  const { calls, restore } = stubAuthedFetch('uid-A');
  try {
    const res = await handler(postAudio({ 'x-goodparts-expected-uid': 'not-a-uuid' }));
    assertEquals(res.status, 403);
    assertEquals((await res.json()).error, 'session_mismatch');
    assertEquals(providerCalls(calls).length, 0);
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test('no header at all behaves exactly as today: older bundles are unaffected', async () => {
  const restoreEnv = withHandlerEnv();
  // A mismatch would be undetectable without a header, and that is the point — an install on
  // an older OTA bundle states nothing and keeps the previous behaviour.
  const { calls, restore } = stubAuthedFetch('uid-B');
  try {
    const res = await handler(postAudio({}));
    assertEquals(res.status, 200);
    assertEquals((await res.json()).text, 'the words');
    assertEquals(providerCalls(calls).length > 0, true);
  } finally {
    restore();
    restoreEnv();
  }
});

// --- App scope (GOO-856) ------------------------------------------------------------
//
// app-scope.ts is byte-identical to recall-answer's copy, whose suite tests it in full and holds
// the four copies together. These cover the wiring: refused before any audio leaves the function.

Deno.test('a GoodParts or unbound session is transcribed', async () => {
  for (const claims of [{}, { app: 'goodparts' }]) {
    const restoreEnv = withHandlerEnv();
    const { calls, restore } = stubAuthedFetch('uid-A');
    try {
      const res = await handler(postAudio({}, claims));
      assertEquals(res.status, 200, JSON.stringify(claims));
      assertEquals((await res.json()).text, 'the words');
      assertEquals(providerCalls(calls).length > 0, true);
    } finally {
      restore();
      restoreEnv();
    }
  }
});

Deno.test('another app\'s session is refused with 403 app_not_allowed and no provider call', async () => {
  for (const app of ['becomingone', 'meditation', 'simplerituals']) {
    const restoreEnv = withHandlerEnv();
    const { calls, restore } = stubAuthedFetch('uid-A');
    try {
      // The app check comes before the expected-caller check, so a matching header changes nothing.
      const res = await handler(postAudio({ 'x-goodparts-expected-uid': 'uid-A' }, { app }));
      assertEquals(res.status, 403, app);
      assertEquals(await res.json(), { error: 'app_not_allowed' });
      assertEquals(providerCalls(calls).length, 0, app);
    } finally {
      restore();
      restoreEnv();
    }
  }
});

Deno.test('the preflight allows the expected-caller header, so a browser does not strip it', async () => {
  const res = await handler(new Request('http://localhost/transcribe', { method: 'OPTIONS' }));
  const allowed = (res.headers.get('Access-Control-Allow-Headers') ?? '')
    .split(',')
    .map((h) => h.trim());
  assertEquals(allowed.includes(EXPECTED_CALLER_HEADER), true);
});

// --- The egress log (GOO-861) ---------------------------------------------------------------
//
// Synchronous transcription sends the caller's audio to AssemblyAI with no worker job and no
// entry, so it left no record in llm_calls. Each call that sent any audio now writes one row,
// with no content, whatever the outcome.

function egressSpy(opts: { fail?: boolean } = {}) {
  const rows: TranscribeEgressRow[] = [];
  return {
    rows,
    egress: {
      userId: 'u-1',
      record: (row: TranscribeEgressRow) => {
        rows.push(row);
        return opts.fail ? Promise.reject(new Error('insert failed')) : Promise.resolve();
      },
    },
  };
}

const COMPLETED_ROUTES = {
  'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
  'POST /v2/transcript': { body: { id: 't1' } },
  'GET /v2/transcript/t1': { body: { status: 'completed', text: 'the words' } },
  'DELETE /v2/transcript/t1': { body: {} },
};

Deno.test('a completed transcription writes one egress row naming the caller, with no content', async () => {
  const { restore } = stubFetch(COMPLETED_ROUTES);
  const spy = egressSpy();
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])), spy.egress);
    assertEquals(res.status, 200);
    assertEquals(spy.rows.length, 1);
    const [row] = spy.rows;
    assertEquals(typeof row.latency_ms, 'number');
    assertEquals(Number.isNaN(Date.parse(row.started_at)), false);
    assertEquals({ ...row, latency_ms: 0, started_at: '' }, {
      origin: 'edge:transcribe',
      stage: 'transcribe',
      model: 'assemblyai',
      provider: 'assemblyai',
      user_id: 'u-1',
      started_at: '',
      latency_ms: 0,
    });
  } finally {
    restore();
  }
});

Deno.test('audio that reached the provider is logged even when the transcript is never created', async () => {
  const { restore } = stubFetch({
    'POST /v2/upload': { body: { upload_url: 'https://upload/1' } },
    'POST /v2/transcript': { status: 500, body: {} },
  });
  const spy = egressSpy();
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1])), spy.egress);
    assertEquals(res.status, 502);
    assertEquals(spy.rows.length, 1);
  } finally {
    restore();
  }
});

Deno.test('a zero-byte body sent nothing, so it logs nothing', async () => {
  const { restore } = stubFetch({ 'POST /v2/upload': { body: { upload_url: 'https://upload/1' } } });
  const spy = egressSpy();
  try {
    const res = await runProviderTranscription('k', streamOf(), spy.egress);
    assertEquals(res.status, 400);
    assertEquals(spy.rows.length, 0);
  } finally {
    restore();
  }
});

Deno.test('a failing egress write never changes the caller\'s response', async () => {
  const { restore } = stubFetch(COMPLETED_ROUTES);
  const spy = egressSpy({ fail: true });
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])), spy.egress);
    assertEquals(res.status, 200);
    assertEquals((await res.json()).text, 'the words');
  } finally {
    restore();
  }
});

Deno.test('the egress write is handed to EdgeRuntime.waitUntil so it outlives the response', async () => {
  const { restore } = stubFetch(COMPLETED_ROUTES);
  const g = globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } };
  const previous = g.EdgeRuntime;
  const handed: Promise<unknown>[] = [];
  g.EdgeRuntime = { waitUntil: (p) => { handed.push(p); } };
  const egress = { userId: 'u-1', record: () => Promise.resolve() };
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])), egress);
    assertEquals(res.status, 200);
    assertEquals(handed.length, 1);
    await handed[0];
  } finally {
    if (previous === undefined) delete g.EdgeRuntime; else g.EdgeRuntime = previous;
    restore();
  }
});

Deno.test('a hung egress write does not hold the transcript back', async () => {
  const { restore } = stubFetch(COMPLETED_ROUTES);
  let recorded = 0;
  const egress = { userId: 'u-1', record: () => { recorded++; return new Promise<void>(() => {}); } };
  try {
    const res = await Promise.race([
      runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])), egress),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ]);
    if (res === 'timeout') throw new Error('the response waited on the egress write');
    assertEquals(res.status, 200);
    assertEquals(recorded, 1);
  } finally {
    restore();
  }
});

Deno.test('a recorder that throws synchronously never changes the response', async () => {
  const { restore } = stubFetch(COMPLETED_ROUTES);
  const egress = { userId: 'u-1', record: (): Promise<void> => { throw new Error('boom'); } };
  try {
    const res = await runProviderTranscription('k', streamOf(new Uint8Array([1, 2, 3])), egress);
    assertEquals(res.status, 200);
  } finally {
    restore();
  }
});


Deno.test('cloudVoicePaused: the switch row off pauses, on or missing does not', () => {
  assertEquals(cloudVoicePaused([{ key: 'cloud_voice', enabled: false }], null), true);
  assertEquals(cloudVoicePaused([{ key: 'cloud_voice', enabled: true }, { key: 'paywall', enabled: false }], null), false);
  assertEquals(cloudVoicePaused([{ key: 'recording', enabled: false }], null), false);
  assertEquals(cloudVoicePaused([], null), false);
  assertEquals(cloudVoicePaused(null, null), false);
});

Deno.test('cloudVoicePaused: an unreadable switch pauses (safety switch), a missing RPC does not', () => {
  assertEquals(cloudVoicePaused(null, { code: '57014' }), true);
  assertEquals(cloudVoicePaused(null, {}), true);
  assertEquals(cloudVoicePaused(null, { code: 'PGRST202' }), false);
});

Deno.test('CLOUD_VOICE_PAUSED is the code the app matches', () => {
  assertEquals(CLOUD_VOICE_PAUSED, 'cloud_voice_paused');
});

Deno.test('cloud_voice off: 503 cloud_voice_paused, and no audio reaches the provider', async () => {
  const restoreEnv = withHandlerEnv();
  const { calls, restore } = stubAuthedFetch('uid-A', { status: 200, body: [{ key: 'cloud_voice', enabled: false }] });
  try {
    const res = await handler(postAudio({}));
    assertEquals(res.status, 503);
    assertEquals((await res.json()).error, CLOUD_VOICE_PAUSED);
    assertEquals(providerCalls(calls), []);
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test('an unreadable kill switch is the safety default: paused, no provider call', async () => {
  const restoreEnv = withHandlerEnv();
  const { calls, restore } = stubAuthedFetch('uid-A', { status: 500, body: { code: 'XX000', message: 'boom' } });
  try {
    const res = await handler(postAudio({}));
    assertEquals(res.status, 503);
    assertEquals((await res.json()).error, CLOUD_VOICE_PAUSED);
    assertEquals(providerCalls(calls), []);
  } finally {
    restore();
    restoreEnv();
  }
});

// ---------------------------------------------------------------------------------------------
// The withdrawal and collection-grant gate (GOO-1020 D). recall-answer's suite tests
// collection-gate.ts in full.

type GateReply = { status: number; body: unknown };
const CLOUD_VOICE_ON: GateReply = { status: 200, body: [{ key: 'cloud_voice', enabled: true }] };

async function gatedTake(gate: { withdrawn?: GateReply; refused?: GateReply }) {
  const restoreEnv = withHandlerEnv();
  const stub = stubAuthedFetch('uid-A', CLOUD_VOICE_ON, gate);
  try {
    const res = await handler(postAudio({}));
    return { status: res.status, error: (await res.json()).error, ...stub };
  } finally {
    stub.restore();
    restoreEnv();
  }
}

Deno.test('the gate open (not withdrawn, grant not refused) transcribes as before, asked with the service key', async () => {
  const { status, gateCalls, calls } = await gatedTake({});
  assertEquals(status, 200);
  assertEquals(gateCalls, [
    { fn: 'has_withdrawn_processing', body: { p_uid: 'uid-A', p_scope: 'collection' }, apikey: 'service-key' },
    { fn: 'collection_grant_refused', body: { p_uid: 'uid-A' }, apikey: 'service-key' },
  ]);
  assert(providerCalls(calls).length > 0);
});

Deno.test('the gate on without a grant: 403 collection_grant_missing, and no audio reaches the provider', async () => {
  const { status, error, calls } = await gatedTake({ refused: { status: 200, body: true } });
  assertEquals(status, 403);
  assertEquals(error, 'collection_grant_missing');
  assertEquals(providerCalls(calls), []);
});

Deno.test('a withdrawn account: 403 processing_withdrawn, and no audio reaches the provider', async () => {
  const { status, error, calls } = await gatedTake({ withdrawn: { status: 200, body: true } });
  assertEquals(status, 403);
  assertEquals(error, 'processing_withdrawn');
  assertEquals(providerCalls(calls), []);
});

Deno.test('a gate that cannot be read: 503 collection_gate_unavailable, and no audio reaches the provider', async () => {
  for (const gate of [{ refused: { status: 500, body: { message: 'boom' } } }, { withdrawn: { status: 200, body: null } }]) {
    const { status, error, calls } = await gatedTake(gate);
    assertEquals(status, 503, JSON.stringify(gate));
    assertEquals(error, 'collection_gate_unavailable');
    assertEquals(providerCalls(calls), []);
  }
});

Deno.test('a deploy without the service key is server misconfigured before the caller is looked up', async () => {
  const restoreEnv = withHandlerEnv();
  const previous = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
  const { calls, gateCalls, restore } = stubAuthedFetch('uid-A');
  try {
    const res = await handler(postAudio({}));
    assertEquals(res.status, 500);
    assertEquals((await res.json()).error, 'server misconfigured');
    assertEquals(calls.length + gateCalls.length, 0);
  } finally {
    restore();
    if (previous !== undefined) Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', previous);
    restoreEnv();
  }
});
