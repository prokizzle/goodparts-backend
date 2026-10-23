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
import { APP_NOT_ALLOWED, appAllowed } from './app-scope.ts';
import { collectionGateRefusal, collectionGateStatus } from './collection-gate.ts';

export const ASSEMBLYAI_BASE = 'https://api.eu.assemblyai.com';

export type TranscriptStatus = 'queued' | 'processing' | 'completed' | 'error';

export function uploadRequest(
  key: string,
  audio: ReadableStream<Uint8Array> | Uint8Array,
): { url: string; init: RequestInit } {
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

/**
 * The request header a client uses to state the account it means to act for (GOO-678).
 *
 * Defined here rather than imported: an edge function must never import from `apps/`. The other
 * two halves of the same contract are `EXPECTED_CALLER_HEADER` in
 * `apps/goodparts/src/supabase/expectedCaller.ts` (the client that sets it) and
 * `assert_expected_caller()` in migration `20260913000001_rpcs_reject_unexpected_caller.sql`
 * (the RPC path that reads the same name). Change one, change all three.
 */
export const EXPECTED_CALLER_HEADER = 'x-goodparts-expected-uid';

/** The rejection code returned when the header names a different account than the caller's JWT. */
export const SESSION_MISMATCH = 'session_mismatch';

/**
 * GOO-1019: the error code while the `cloud_voice` kill switch is off. The app keeps the take
 * and defers it, as offline; an older bundle sees a 503 and keeps the take for its Retry.
 */
export const CLOUD_VOICE_PAUSED = 'cloud_voice_paused';

/**
 * Whether the `cloud_voice` switch stops this request, from `current_kill_switches('goodparts')`
 * read with the caller's own token.
 *
 * - The switch row says off: paused.
 * - The read failed: paused. cloud_voice is the safety switch (Nick, 2026-10-10): when it cannot
 *   be read, no audio goes to the vendor. The app keeps the take and retries.
 * - No such RPC (PGRST202, a database from before the migration) or no row: not paused. No
 *   switch exists, so none is off, as `private.feature_enabled` reads a missing row.
 */
export function cloudVoicePaused(
  rows: ReadonlyArray<{ key?: unknown; enabled?: unknown }> | null,
  error: { code?: string } | null,
): boolean {
  if (error) return error.code !== 'PGRST202';
  const row = (rows ?? []).find((r) => r.key === 'cloud_voice');
  return row?.enabled === false;
}

/**
 * Whether the request states an expected account that is NOT the authenticated caller.
 *
 * GOO-557 closed this window on the RPC path (the signed upload URL and `submit_audio_entry`);
 * the short `transcribe` request was still open. `supabase.functions.invoke` reads the session
 * token again just before it fetches, so a sign-in landing after the client's own ownership
 * check sends one account's audio under another account's JWT.
 *
 * Absent or blank is "no expectation" — exactly how installs on older OTA bundles behave, and
 * why they are unaffected. Compared as TRIMMED STRINGS, mirroring the SQL's reasoning: a
 * malformed header must be a mismatch, never a cast error surfacing as something unrelated.
 */
export function isUnexpectedCaller(
  expectedHeader: string | null,
  callerUid: string | null | undefined,
): boolean {
  const expected = (expectedHeader ?? '').trim();
  if (expected === '') return false;
  return expected !== (callerUid ?? '').trim();
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  // The expected-caller header is listed here too, or a browser preflight strips it and the
  // server would silently fall back to "no expectation" for web callers.
  'Access-Control-Allow-Headers':
    `authorization, x-client-info, apikey, content-type, ${EXPECTED_CALLER_HEADER}`,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const MAX_POLLS = 25;
const POLL_MIN_MS = 2000;
const POLL_MAX_MS = 5000;

// A 30-min 16kHz mono 16-bit WAV is ~57 MB; cap well above that with headroom for
// other formats/durations while still bounding memory/CPU/provider-credit abuse from
// an authenticated client sending an oversized payload.
export const MAX_AUDIO_BYTES = 120 * 1024 * 1024; // 120 MB

/** Pure size check usable before we ever start reading the body: Content-Length is
 *  attacker-controlled and may be absent, so `null`/unparseable values are NOT
 *  flagged here (the real enforcement is `byteCappedStream`, counting bytes as they
 *  flow through the stream in `runProviderTranscription`) — this only rejects a value
 *  the client itself declared to be over the cap. */
export function exceedsMaxAudio(contentLength: string | null): boolean {
  if (!contentLength) return false;
  const n = Number(contentLength);
  return Number.isFinite(n) && n > MAX_AUDIO_BYTES;
}

/** Content-Length declared as exactly '0' is unambiguous — reject before spending a
 *  Supabase auth round-trip or starting the stream at all, restoring the free
 *  rejection the old buffered code got for this common declared case. An absent or
 *  lying header (a client that claims non-zero but sends nothing) still falls through
 *  to the post-upload `counted() === 0` check in `runProviderTranscription`, which is
 *  the real enforcement — this is purely a fast path for the honest, common case. */
export function isDeclaredEmpty(contentLength: string | null): boolean {
  return contentLength === '0';
}

export class AudioTooLargeError extends Error {}

/** Pass-through that counts bytes as they flow, so the whole body is never buffered.
 *
 *  Enforcement is decided from THIS CLOSURE'S STATE — `counted()` and `completed()`,
 *  read after the upload `fetch` settles — never from catching `AudioTooLargeError` by
 *  identity across that `fetch`. It cannot be caught by identity: Deno's fetch
 *  machinery (ext:deno_fetch) wraps whatever a request-body stream errors with into a
 *  generic `TypeError: fetch failed`, and the wrapped `.cause` is a plain `Error` —
 *  the `AudioTooLargeError` class identity is stripped, only its message survives. A
 *  same-realm test stub that calls the transform directly without going through real
 *  fetch would never see that wrapping and would pass with an `instanceof` check that
 *  is dead code in production. `AudioTooLargeError` is still thrown into
 *  `controller.error` purely so it's identifiable in logs server-side; nothing may
 *  branch on catching it as that type.
 *
 *  `completed()` covers a second hazard the counter alone misses: an upstream that
 *  answers before it has drained the whole request body. `fetch` can RESOLVE (not
 *  reject) in that case, with `counted()` stuck at whatever was read before the
 *  response arrived — under the cap, so the counter alone would wrongly treat a
 *  truncated upload as fine. `completed()` is set true only in `flush()`, which only
 *  runs when the source stream closes normally (every chunk was consumed), so it
 *  stays false for that early-response case regardless of what the counter says.
 *
 *  Memory is bounded by chunk size instead of MAX_AUDIO_BYTES (~120MB buffered on a
 *  ~256MB isolate meant two concurrent oversized uploads could OOM it — an
 *  authenticated-abuse hazard, since the header is optional). */
export function byteCappedStream(
  source: ReadableStream<Uint8Array>,
  cap: number,
): { stream: ReadableStream<Uint8Array>; counted: () => number; completed: () => boolean } {
  let count = 0;
  let done = false;
  const stream = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        count += chunk.byteLength;
        if (count > cap) {
          controller.error(new AudioTooLargeError());
          return;
        }
        controller.enqueue(chunk);
      },
      flush() {
        done = true;
      },
    }),
  );
  return { stream, counted: () => count, completed: () => done };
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
 * One llm_calls row per synchronous transcription that sent audio (GOO-861). There is no
 * entry yet and no worker job, so this was the one egress path with no record. Metadata
 * only: who, which provider, how long. `model` is 'assemblyai' because the request names no
 * speech model and the provider's default applies (createTranscriptRequest).
 */
export interface TranscribeEgressRow {
  origin: 'edge:transcribe';
  stage: 'transcribe';
  model: 'assemblyai';
  provider: 'assemblyai';
  user_id: string;
  /** When the request started; the fence refuses a row for data deleted after it. */
  started_at: string;
  latency_ms: number;
}

export interface TranscribeEgressLog {
  userId: string;
  record: (row: TranscribeEgressRow) => Promise<void>;
}

export function transcribeEgressRow(userId: string, startedAt: number, latencyMs: number): TranscribeEgressRow {
  return {
    origin: 'edge:transcribe',
    stage: 'transcribe',
    model: 'assemblyai',
    provider: 'assemblyai',
    user_id: userId,
    started_at: new Date(startedAt).toISOString(),
    latency_ms: latencyMs,
  };
}

/**
 * Write the row through record_transcribe_egress with a SERVICE-ROLE client used for this call
 * only. The RPC is the fence (migration 20261007000031): under the account write lock it writes
 * only while the account exists and its GoodParts data was not deleted after `started_at`, so the
 * row cannot outlive delete_account, a claim, the retention sweep or a per-app delete. Clients
 * cannot call it. Errors are logged and swallowed; telemetry never fails a transcription.
 */
export async function recordTranscribeEgress(row: TranscribeEgressRow): Promise<void> {
  try {
    const url = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) {
      const missing = [!url && 'SUPABASE_URL', !serviceKey && 'SUPABASE_SERVICE_ROLE_KEY']
        .filter(Boolean)
        .join(' and ');
      console.warn(`transcribe: egress record skipped: ${missing} not configured`);
      return;
    }
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { data, error } = await admin.rpc('record_transcribe_egress', {
      p_uid: row.user_id,
      p_started_at: row.started_at,
      p_latency_ms: row.latency_ms,
    });
    if (error) console.warn(`transcribe: egress record failed (non-fatal): ${error.code ?? 'unknown'}`);
    else if (data === false) console.warn('transcribe: egress record refused: account or GoodParts data deleted');
  } catch (e) {
    console.warn('transcribe: egress record failed (non-fatal)', e);
  }
}

/**
 * Upload -> create -> poll -> DELETE, against the provider. Split out of `handler` so the
 * discard invariant can be tested: driving it through `handler` needs Deno.env plus a
 * Supabase auth round-trip, which is why "a completed transcript is followed by a DELETE"
 * had no test at all — only `deleteRequest` as a pure builder, which proves the request can
 * be BUILT, not that it is ever SENT (GOO-427).
 *
 * `body` streams straight through to the provider upload (see `byteCappedStream`) instead
 * of being buffered here first — create/poll/discard below are otherwise unchanged.
 */
export async function runProviderTranscription(
  key: string,
  body: ReadableStream<Uint8Array>,
  egress?: TranscribeEgressLog,
): Promise<Response> {
  const startedAt = Date.now();
  const capped = byteCappedStream(body, MAX_AUDIO_BYTES);
  try {
    return await sendToProvider(key, capped);
  } finally {
    // GOO-861: once any byte went up, the caller's audio reached AssemblyAI, whatever
    // happened after. Never awaited: AssemblyAI has already discarded the transcript, so a
    // slow insert delaying this response past the wall clock would lose it, and the client's
    // retry would upload the audio again.
    if (egress && capped.counted() > 0) {
      const row = transcribeEgressRow(egress.userId, startedAt, Date.now() - startedAt);
      let task: Promise<void>;
      try {
        task = egress.record(row);
      } catch (e) {
        task = Promise.reject(e);
      }
      runInBackground(task.catch((e) => console.warn('transcribe: egress record failed (non-fatal)', e)));
    }
  }
}

/** Keep a background task alive past the response where the edge runtime allows it. */
export function runInBackground(task: Promise<unknown>): void {
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(task);
}

async function sendToProvider(
  key: string,
  { stream, counted, completed }: ReturnType<typeof byteCappedStream>,
): Promise<Response> {
  // 1) upload — deliberately OUTSIDE the poll try/finally below: there's no `id` yet
  // to discard here, so a network/TLS throw or invalid-JSON response just needs a
  // clean, CORS'd error response, not the discard machinery. Without this catch, a
  // thrown fetch/json() would propagate straight out of the handler as an unshaped
  // 500 with no CORS headers.
  let uploadUrl: string;
  try {
    const up = uploadRequest(key, stream);
    const upRes = await fetch(up.url, up.init);
    if (!upRes.ok) return jsonError(502, `upload failed (${upRes.status})`);
    uploadUrl = stringField(await upRes.json(), 'upload_url');
    if (!uploadUrl) return jsonError(502, 'upload response missing upload_url');
  } catch (e) {
    // Decide from the counter, not from catching AudioTooLargeError by identity — see
    // byteCappedStream's doc comment for why identity does not survive real fetch.
    // count can only exceed cap via our own controlled abort (transform errors the
    // instant a chunk pushes it over), so this reads as reliably as `instanceof` would
    // have if fetch actually preserved it.
    if (counted() > MAX_AUDIO_BYTES) return jsonError(413, 'audio too large');
    console.error('transcribe: upload request threw:', e);
    return jsonError(502, 'upload failed');
  }
  // The upload fetch resolving does not by itself prove the whole body made it under
  // the cap or was even fully read — see byteCappedStream's doc comment for both
  // hazards this guards against (an accepted-then-aborted body, and an upstream that
  // answers before draining the request stream).
  if (counted() > MAX_AUDIO_BYTES) return jsonError(413, 'audio too large');
  // Emptiness is only knowable after the stream ends. An empty upload created no
  // transcript (we never POST /v2/transcript below), so there is nothing to discard —
  // same shape as the documented pre-id gap.
  if (counted() === 0) return jsonError(400, 'empty audio');
  // fetch resolving does not mean the request stream was drained — an upstream can
  // answer before consuming the whole body. Creating a transcript from a possibly
  // truncated recording would be silent data corruption of the user's journal entry,
  // so treat an undrained stream as a failed upload rather than proceeding.
  if (!completed()) return jsonError(502, 'upload incomplete');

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
  // starting the streamed upload. Content-Length is client-declared (a lying/absent
  // header is re-checked as real bytes flow through byteCappedStream in
  // runProviderTranscription), but a cheap first line of defense against a huge
  // payload is worth it even so.
  if (exceedsMaxAudio(req.headers.get('Content-Length'))) return jsonError(413, 'audio too large');
  // Same idea for the declared-empty case: '0' is unambiguous, so reject it here with
  // zero network calls instead of paying for a full upload attempt just to discover
  // the same thing afterward. See isDeclaredEmpty's doc comment for why this is a fast
  // path only, not the enforcement (that's counted() === 0 post-upload).
  if (isDeclaredEmpty(req.headers.get('Content-Length'))) return jsonError(400, 'empty audio');

  // Fail fast on a misconfigured deploy — missing Supabase creds or the provider key —
  // rather than surfacing it later as a generic upload/transcript failure.
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const key = Deno.env.get('ASSEMBLYAI_API_KEY');
  // GOO-1020: the withdrawal and collection-grant gate asks with the service key.
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseAnonKey || !key || !serviceKey) return jsonError(500, 'server misconfigured');

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  // Don't ignore the error — an unusable/expired session or a token-verification
  // failure both mean we can't establish the caller, so answer 401 either way.
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return jsonError(401, 'unauthorized');

  // GOO-856: a session bound to another app is refused before any audio is uploaded. The claim
  // comes from the token getUser just accepted; see app-scope.ts.
  if (!appAllowed(authHeader)) return jsonError(403, APP_NOT_ALLOWED);

  // GOO-678: the caller is established, so an expectation stated on the request can now be
  // checked. BEFORE any provider call, deliberately — a rejection here means no audio was
  // uploaded to AssemblyAI and no credit was spent, and nothing to discard afterwards.
  if (isUnexpectedCaller(req.headers.get(EXPECTED_CALLER_HEADER), userData.user.id)) {
    return jsonError(403, SESSION_MISMATCH);
  }

  // GOO-1019: the cloud_voice kill switch, read with the caller's token, before any audio leaves.
  const switches = await supabase.rpc('current_kill_switches', { p_app: 'goodparts' });
  if (cloudVoicePaused(switches.data, switches.error)) {
    if (switches.error) console.warn(`transcribe: kill switch read failed: ${switches.error.code ?? 'unknown'}`);
    return jsonError(503, CLOUD_VOICE_PAUSED);
  }

  // GOO-1020: an account that has withdrawn collection, or (with the collection_grant_gate switch
  // on) holds no live collection grant of its own, sends no audio to AssemblyAI. The take stays on
  // the device; a gate that cannot be read is 503, so the app holds and retries it.
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const gate = await collectionGateRefusal(admin, userData.user.id, { checkWithdrawal: true });
  if (gate !== null) return jsonError(collectionGateStatus(gate), gate);

  // Streamed, not buffered — see byteCappedStream. The Content-Length pre-check above
  // stays as the cheap first line; the stream cap is the enforcement. The old
  // "re-check the real buffered length" and "empty audio" checks live inside
  // runProviderTranscription now, where the byte count actually exists.
  if (req.body === null) return jsonError(400, 'could not read audio');
  return runProviderTranscription(key, req.body, { userId: userData.user.id, record: recordTranscribeEgress });
};
