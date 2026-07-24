import { assertEquals } from 'jsr:@std/assert@1';
import {
  ASSEMBLYAI_BASE,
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
