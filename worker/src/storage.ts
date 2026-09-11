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
 * Delete the uploaded audio object. Non-throwing by contract — callers must not fail
 * the transcription submission just because cleanup failed — but a swallowed failure
 * here would silently leave user audio resident indefinitely, defeating the
 * transient-residency guarantee the whole feature rests on. Report it instead of
 * discarding it: Sentry (matching processEntry's captureError usage) plus a console
 * error so it's visible in Cloud Run logs even when Sentry is unconfigured.
 */
export async function deleteAudio(path: string): Promise<void> {
  try {
    const { error } = await getClient().storage.from("entry-audio").remove([path]);
    if (error) throw error;
  } catch (err) {
    captureError(err, { flow: "deleteAudio", path });
    console.error("storage: deleteAudio failed — audio object may remain resident", path, err);
  }
}
