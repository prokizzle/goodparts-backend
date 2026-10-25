import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config.ts";
import { captureError } from "./sentry.ts";

// Service-role client: bypasses the entry-audio RLS to read/delete a user's object.
//
// Built LAZILY, not at module scope. config.supabaseUrl/supabaseServiceKey default to
// "" when unset (this codebase's fail-closed convention — see config.ts), and
// createClient("", "") throws SYNCHRONOUSLY ("supabaseUrl is required."). The import
// chain is index.ts -> worker.ts -> pipeline.ts -> storage.ts, so an eager client would
// crash the ENTIRE worker process before the HTTP health server binds — taking down the
// RevenueCat webhook, the admin backfill endpoint, and every pre-existing drain loop
// along with it, none of which touch transcription. Mirrors the no-op/lazy convention
// established in sentry.ts: an unconfigured deployment only fails once a transcription
// job actually runs, with a clear, actionable error — not at process boot.
let client: SupabaseClient | null = null;

function getClient(): SupabaseClient {
  if (client) return client;
  // Trim before testing AND before constructing. A whitespace-only env var is truthy,
  // so an untrimmed check would treat it as configured and hand it to createClient —
  // reintroducing the synchronous supabase-js throw this lazy getter exists to avoid,
  // and losing the actionable error below that names the two variables.
  const url = config.supabaseUrl?.trim();
  const serviceKey = config.supabaseServiceKey?.trim();
  if (!url || !serviceKey) {
    throw new Error(
      "storage: SUPABASE_URL and/or SUPABASE_SERVICE_ROLE_KEY are not configured — " +
        "cannot download/delete transcription audio. Set both env vars on the worker.",
    );
  }
  client = createClient(url, serviceKey, {
    auth: { persistSession: false },
  });
  return client;
}

/** An open read over the stored object. `body` is unread — the caller consumes it once. */
export interface AudioStream {
  body: ReadableStream<Uint8Array>;
  /** Object size when Storage reports it, for the upload's Content-Length. */
  contentLength: number | null;
}

// Long enough to begin the transfer, which is all it needs to cover: the URL authorises
// opening the response, and an in-flight stream is not re-checked against it.
const SIGNED_URL_TTL_SEC = 300;

/**
 * Open the uploaded audio for streaming, WITHOUT materialising it.
 *
 * This deliberately does not use `.download()`. That helper resolves to a Blob, which has
 * already buffered every byte, and reading it out then costs a second full copy — so a take
 * cost roughly twice its own size, resident, at once. Sizing is set by the longest possible
 * take rather than by load: RECORDING_MAX_DURATION_SEC is 30 minutes (~57 MB of 16 kHz mono
 * 16-bit WAV) and the bucket caps objects at 60 MiB, and measured under a container limit
 * that shape is OOM-killed at 512Mi every run (GOO-338, worker/scripts/memprobe.mjs).
 * Streaming it peaks around 158 MB, measured against this code.
 *
 * A signed URL rather than a raw REST call with the service key, so the credential is not
 * attached to the request whose body we hand to another host's client.
 */
export async function openAudioStream(path: string): Promise<AudioStream> {
  const { data, error } = await getClient()
    .storage.from("entry-audio")
    .createSignedUrl(path, SIGNED_URL_TTL_SEC);
  if (error || !data?.signedUrl) {
    throw new Error(`storage sign failed: ${error?.message ?? "no signed url"}`);
  }

  const res = await fetch(data.signedUrl);
  // `res.body` is null for a 204 or a HEAD; treat a bodyless 200 as a failure rather than
  // uploading nothing, which AssemblyAI would accept and then transcribe to silence.
  if (!res.ok || !res.body) {
    throw new Error(`storage download failed: ${res.status}${res.body ? "" : " (no body)"}`);
  }

  return { body: res.body, contentLength: parseContentLength(res.headers.get("content-length")) };
}

/**
 * A Content-Length we are willing to repeat to AssemblyAI, or null for "unknown".
 *
 * Absent, empty, malformed or negative all mean unknown, and unknown falls back to chunked —
 * well-formed, if not ideal. Getting this wrong is worse than not sending a length at all:
 * submitTranscription stringifies whatever it is given, so `NaN` would go out as a literal
 * `Content-Length: NaN`.
 *
 * The null and empty cases need naming explicitly rather than leaning on Number(): both
 * `Number(null)` and `Number("")` are 0, which is a perfectly valid-looking length that would
 * declare an empty body and upload nothing at all.
 */
export function parseContentLength(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * Whether this deployment can talk to Storage at all.
 *
 * Exported so a best-effort background caller can decide NOT to start rather than
 * discover the same missing-env failure once per candidate row (see
 * deletion-register.ts). getClient()'s throw is the right answer for a job that cannot
 * do its work without Storage; it is the wrong answer for a sweep that should simply
 * not run on an unconfigured worker — and the deletion register's attempts/last_error
 * columns would otherwise fill with local configuration noise that reads, on inspection,
 * like a provider refusing to erase a user's data.
 */
export function isStorageConfigured(): boolean {
  return !!config.supabaseUrl?.trim() && !!config.supabaseServiceKey?.trim();
}

/**
 * A Storage error that means "the object is not there", which for an erasure request is
 * the desired end state rather than a failure. Supabase surfaces it as a 404 with a
 * "not found" message; `statusCode` arrives as a string on the StorageApiError shape and
 * as a number on some transports, so both are matched.
 *
 * This distinction is load-bearing for the deletion register: a caller that treated an
 * absent object as an error would keep the register row outstanding forever, retry an
 * artifact nobody can erase because it is already gone, and eventually park it at the
 * max-attempts ceiling — reporting an unerased artifact that does not exist.
 */
export function isAlreadyGoneError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { statusCode, status } = error as { statusCode?: unknown; status?: unknown };
  // An explicit 404 ONLY. The message was matched on /not found/i before, which is far too
  // generous for a check whose true answer writes erased_at: a 500 or 403 whose body says
  // "bucket not found", or any configuration error phrased that way, would be read as
  // confirmation that the user's audio is gone. That marks an artifact erased without any
  // provider having confirmed it, and because the drain never deletes a register row, the
  // retry and the audit signal are both lost permanently. A genuine 404 arrives as a status;
  // anything relying on prose is a guess, and this is not a place to guess.
  return String(statusCode) === "404" || String(status) === "404";
}

/**
 * Erase one object from the entry-audio bucket, THROWING unless the provider confirmed
 * it is gone. The counterpart to {@link deleteAudio}, which is non-throwing by contract.
 *
 * Both behaviours are needed and neither can stand in for the other: the transcription
 * path must never fail a submission over cleanup, while the deletion register may only
 * write erased_at on a confirmed response — an unconfirmed erasure recorded as done is
 * precisely the swallowed-success bug the register exists to prevent.
 */
/**
 * Same bound, same reason, as the AssemblyAI erase: the drain shares the poll loop with the
 * live queues, so an unbounded Storage call against a stalled connection stops serving users
 * who are still here. supabase-js takes no abort signal on `remove`, so the bound is a race —
 * the request may still be in flight afterwards, which is fine: it is idempotent, and the row
 * stays outstanding until some pass confirms it.
 */
const ERASE_TIMEOUT_MS = 15_000;

export async function eraseStorageObject(path: string): Promise<void> {
  const removal = getClient().storage.from("entry-audio").remove([path]);
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`storage remove timed out after ${ERASE_TIMEOUT_MS}ms`)),
      ERASE_TIMEOUT_MS,
    ).unref(),
  );
  const { error } = await Promise.race([removal, timeout]);
  if (error && !isAlreadyGoneError(error)) throw error;
}

/**
 * Delete the uploaded audio object. Non-throwing by contract — callers must not fail
 * the transcription submission just because cleanup failed — but a swallowed failure
 * here would silently leave user audio resident indefinitely, defeating the
 * transient-residency guarantee the whole feature rests on. Report it instead of
 * discarding it: Sentry (matching processEntry's captureError usage) plus a console
 * error so it's visible in Cloud Run logs even when Sentry is unconfigured.
 *
 * Resolves true only when the provider confirmed the object is gone (GOO-596: the entry's
 * audio_deleted_at is written on that answer and no other).
 */
export async function deleteAudio(path: string): Promise<boolean> {
  try {
    await eraseStorageObject(path);
    return true;
  } catch (err) {
    captureError(err, { flow: "deleteAudio", path });
    console.error("storage: deleteAudio failed — audio object may remain resident", path, err);
    return false;
  }
}
