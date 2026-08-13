// GoodParts cloud transcription proxy (Phase 2). Holds ASSEMBLYAI_API_KEY server-side;
// upload -> transcript -> poll -> return text -> DELETE, discarding audio from the provider
// once we're done with it. EU endpoint.
//
// Caveat: this is NOT an unconditional "no audio at rest" guarantee. If the upload
// succeeds but transcript-CREATE fails before we get an `id` back, there's nothing to
// DELETE (the discard call needs that id) — that audio relies solely on AssemblyAI's own
// upload-retention window until it expires there. Known follow-up: an async job, or a
// pre-id cleanup path (e.g. deleting by upload URL if the provider supports it).
//
// Auth: the caller's JWT is forwarded to a per-request Supabase client purely to VERIFY
// the user (mirrors suggest-part-names) — a bad/absent token means 401 before we spend
// AssemblyAI credits. The provider key lives only in this edge function's env (never the
// DB or the client).
// Exact pin lives in ./deno.json so this function deploys independently of the others
// (a floating `@2` range could pull a new minor between deploys).
import { createClient } from '@supabase/supabase-js';

export const ASSEMBLYAI_BASE = 'https://api.eu.assemblyai.com';

export type TranscriptStatus = 'queued' | 'processing' | 'completed' | 'error';

export function uploadRequest(key: string, audio: Uint8Array): { url: string; init: RequestInit } {
  return {
    url: `${ASSEMBLYAI_BASE}/v2/upload`,
    init: { method: 'POST', headers: { authorization: key }, body: audio as BodyInit },
  };
}

export function createTranscriptRequest(
  key: string,
  uploadUrl: string,
): { url: string; init: RequestInit } {
  return {
    url: `${ASSEMBLYAI_BASE}/v2/transcript`,
    init: {
      method: 'POST',
      headers: { authorization: key, 'content-type': 'application/json' },
      body: JSON.stringify({ audio_url: uploadUrl, language_code: 'en' }),
    },
  };
}

export function pollUrl(id: string): string {
  return `${ASSEMBLYAI_BASE}/v2/transcript/${id}`;
}

export function deleteRequest(key: string, id: string): { url: string; init: RequestInit } {
  return {
    url: `${ASSEMBLYAI_BASE}/v2/transcript/${id}`,
    init: { method: 'DELETE', headers: { authorization: key } },
  };
}

export function parseTranscriptText(
  body: unknown,
): { status: TranscriptStatus; text: string | null; error: string | null } {
  const obj = (body ?? {}) as Record<string, unknown>;
  const status = obj.status;
  if (status === 'completed') {
    // A genuinely empty string (the user said nothing) is a valid success — but a
    // missing/non-string `text` on a completed transcript is a malformed provider
    // response, not silence, so surface it as an error rather than a fake ''.
    if (typeof obj.text !== 'string') {
      return { status: 'error', text: null, error: 'completed transcript missing text' };
    }
    return { status, text: obj.text, error: null };
  }
  if (status === 'queued' || status === 'processing') {
    return { status, text: null, error: null };
  }
  const error = typeof obj.error === 'string' ? obj.error : 'unknown transcription error';
  return { status: 'error', text: null, error };
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const MAX_POLLS = 25;
const POLL_MIN_MS = 2000;
const POLL_MAX_MS = 5000;

// A 30-min 16kHz mono 16-bit WAV is ~57 MB; cap well above that with headroom for
// other formats/durations while still bounding memory/CPU/provider-credit abuse from
// an authenticated client sending an oversized payload.
export const MAX_AUDIO_BYTES = 120 * 1024 * 1024; // 120 MB

/** Pure size check usable before we buffer the body: Content-Length is
 *  attacker-controlled and may be absent, so `null`/unparseable values are NOT
 *  flagged here (they're re-checked against the actual buffered length after
 *  `req.arrayBuffer()` in the handler) — this only rejects a value the client
 *  itself declared to be over the cap. */
export function exceedsMaxAudio(contentLength: string | null): boolean {
  if (!contentLength) return false;
  const n = Number(contentLength);
  return Number.isFinite(n) && n > MAX_AUDIO_BYTES;
}

/** Bounded poll cadence: called AFTER each poll attempt with that attempt's 0-based
 *  index. `delayMs` is how long to wait before the NEXT attempt; `done` means
 *  `attempt` was the last one allowed (MAX_POLLS total attempts have now run) and the
 *  caller should give up rather than sleep-and-poll again. Attempt 0 itself is fired
 *  immediately by the caller with no upfront sleep — this only governs the gaps
 *  BETWEEN attempts — so a transcript that's already done costs no extra latency.
 *  A 30-min entry can take AssemblyAI ~30-60s to transcribe. Worst case here is
 *  2000+3000+4000 + 21×5000 ≈ 114s across 25 attempts before surfacing a timeout
 *  (~2s faster than sleeping before every attempt, including the first).
 *  MAX_POLLS is deliberately capped here (down from 30, a ~139s worst case) so this
 *  ~114s poll bound leaves ~36s of headroom under Supabase Edge Functions' ~150s
 *  wall-clock limit for the `finally` discard call below to still run. A platform
 *  kill mid-poll would still skip that discard (one of the ways audio can be left
 *  behind on the provider) — the real fix for that is an async job + AssemblyAI
 *  webhook so cleanup isn't racing a wall-clock budget at all; worth doing before
 *  flag-on / heavy traffic. */
export function pollPlan(attempt: number): { done: boolean; delayMs: number } {
  if (attempt >= MAX_POLLS - 1) return { done: true, delayMs: 0 };
  return { done: false, delayMs: Math.min(POLL_MIN_MS + attempt * 1000, POLL_MAX_MS) };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
  });
}

/** Read a string field off an unknown-shaped parsed-JSON body, defaulting to ''
 *  when absent/malformed — never trust a provider response's shape. */
function stringField(body: unknown, field: string): string {
  const obj = (body ?? {}) as Record<string, unknown>;
  const value = obj[field];
  return typeof value === 'string' ? value : '';
}

/**
 * Upload -> create -> poll -> DELETE, against the provider. Split out of `handler` so the
 * discard invariant can be tested: driving it through `handler` needs Deno.env plus a
 * Supabase auth round-trip, which is why "a completed transcript is followed by a DELETE"
 * had no test at all — only `deleteRequest` as a pure builder, which proves the request can
 * be BUILT, not that it is ever SENT (GOO-427).
 *
 * Everything below is unchanged; only its address is new.
 */
export async function runProviderTranscription(key: string, audio: Uint8Array): Promise<Response> {
  // 1) upload — deliberately OUTSIDE the poll try/finally below: there's no `id` yet
  // to discard here, so a network/TLS throw or invalid-JSON response just needs a
  // clean, CORS'd error response, not the discard machinery. Without this catch, a
  // thrown fetch/json() would propagate straight out of the handler as an unshaped
  // 500 with no CORS headers.
  let uploadUrl: string;
  try {
    const up = uploadRequest(key, audio);
    const upRes = await fetch(up.url, up.init);
    if (!upRes.ok) return jsonError(502, `upload failed (${upRes.status})`);
    uploadUrl = stringField(await upRes.json(), 'upload_url');
    if (!uploadUrl) return jsonError(502, 'upload response missing upload_url');
  } catch (e) {
    console.error('transcribe: upload request threw:', e);
    return jsonError(502, 'upload failed');
  }

  // 2) create transcript — same reasoning as the upload block: no `id` exists yet if
  // this throws, so there's nothing for the poll try/finally's discard to clean up.
  let id: string;
  try {
    const cr = createTranscriptRequest(key, uploadUrl);
    const crRes = await fetch(cr.url, cr.init);
    if (!crRes.ok) return jsonError(502, `transcript create failed (${crRes.status})`);
    id = stringField(await crRes.json(), 'id');
    if (!id) return jsonError(502, 'transcript create response missing id');
  } catch (e) {
    console.error('transcribe: transcript create request threw:', e);
    return jsonError(502, 'transcript create failed');
  }

  try {
    // 3) poll — attempt 0 fires immediately (no upfront sleep); pollPlan only governs
    // the gap BEFORE each subsequent attempt, still capped at MAX_POLLS total attempts.
    for (let attempt = 0; ; attempt++) {
      const pRes = await fetch(pollUrl(id), { headers: { authorization: key } });
      if (!pRes.ok) return jsonError(502, `poll failed (${pRes.status})`);
      const parsed = parseTranscriptText(await pRes.json());
      if (parsed.status === 'completed') {
        return new Response(JSON.stringify({ text: parsed.text ?? '' }), {
          headers: { ...CORS, 'content-type': 'application/json' },
        });
      }
      if (parsed.status === 'error') {
        // Log the provider's detail server-side; return a stable, generic message —
        // provider error text is untrusted and could carry implementation details.
        console.error('transcribe: provider transcription error:', parsed.error);
        return jsonError(502, 'transcription failed');
      }
      const plan = pollPlan(attempt);
      if (plan.done) return jsonError(504, 'transcription timed out');
      await sleep(plan.delayMs);
    }
  } catch (e) {
    // A poll fetch/JSON failure (network/TLS/invalid JSON) would otherwise propagate
    // out as an unshaped, CORS-less 500. Map it to a clean error — the finally below
    // still discards the transcript we already created.
    console.error('transcribe: poll request threw:', e);
    return jsonError(502, 'poll failed');
  } finally {
    // 4) discard — remove AssemblyAI's stored transcript + audio regardless of outcome
    // (success, poll timeout, transcription error, or an unexpected throw above). Never
    // let a cleanup failure clobber the real response, but DO log it — both a network
    // throw AND a non-OK response status (4xx/5xx) — since either means audio may be
    // lingering on the provider with no other signal.
    const del = deleteRequest(key, id);
    try {
      const delRes = await fetch(del.url, del.init);
      if (!delRes.ok) {
        console.error(`transcribe: discard failed for transcript ${id}: status ${delRes.status}`);
      }
    } catch (e) {
      console.error(`transcribe: failed to discard transcript ${id}:`, e);
    }
  }
}

export const handler = async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return jsonError(405, 'method not allowed');

  // Guard on header *presence* before any Deno.env/network access, so this branch
  // (and the OPTIONS/405 branches above) stay unit-testable with a flag-free
  // `deno test` — mirrors suggest-part-names' not_authenticated fast path.
  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return jsonError(401, 'unauthorized');

  // Reject a declared-oversized body before spending a Supabase auth round-trip or
  // buffering it into memory. Content-Length is client-declared (a lying/absent
  // header is re-checked against the real buffered length below), but a cheap first
  // line of defense against a huge payload is worth it even so.
  if (exceedsMaxAudio(req.headers.get('Content-Length'))) return jsonError(413, 'audio too large');

  // Fail fast on a misconfigured deploy — missing Supabase creds or the provider key —
  // rather than surfacing it later as a generic upload/transcript failure.
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const key = Deno.env.get('ASSEMBLYAI_API_KEY');
  if (!supabaseUrl || !supabaseAnonKey || !key) return jsonError(500, 'server misconfigured');

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  // Don't ignore the error — an unusable/expired session or a token-verification
  // failure both mean we can't establish the caller, so answer 401 either way.
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return jsonError(401, 'unauthorized');

  // Buffering the body can throw (client abort / malformed chunked transfer); map it
  // to a clean CORS'd error instead of an unshaped 500.
  let audio: Uint8Array;
  try {
    audio = new Uint8Array(await req.arrayBuffer());
  } catch (e) {
    console.error('transcribe: failed to read request body:', e);
    return jsonError(400, 'could not read audio');
  }
  if (audio.byteLength === 0) return jsonError(400, 'empty audio');
  // Re-check the real buffered size in case Content-Length was absent (or lied about
  // being under the cap) — the guard above is a fast pre-check, not the only one.
  if (audio.byteLength > MAX_AUDIO_BYTES) return jsonError(413, 'audio too large');

  return runProviderTranscription(key, audio);
};
