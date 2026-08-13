import { assertEquals } from 'jsr:@std/assert@1';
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
  handler,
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

/** Routes by "METHOD path", records every call, and 404s anything unscripted. */
function stubFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: StubbedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    const key = `${method} ${url.replace(ASSEMBLYAI_BASE, '')}`;
    const route = routes[key];
    if (!route) return Promise.resolve(new Response('{}', { status: 404 }));
    return Promise.resolve(
      new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 }),
    );
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const AUDIO = new Uint8Array([1, 2, 3]);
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
    const res = await runProviderTranscription('k', AUDIO);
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
    const res = await runProviderTranscription('k', AUDIO);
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
    const res = await runProviderTranscription('k', AUDIO);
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
    const res = await runProviderTranscription('k', AUDIO);
    assertEquals(res.status, 502);
    assertEquals(calls.filter((c) => c.method === 'DELETE').length, 0);
  } finally {
    restore();
  }
});
