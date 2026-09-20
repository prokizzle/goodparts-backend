import { config } from "./config.ts";

// AssemblyAI async client for the worker: upload -> create transcript with a
// webhook callback -> return the transcript id immediately (no poll). The
// completion webhook (a separate task) writes the transcript back; this module
// also exposes fetchTranscriptText (called from the webhook handler once the
// callback fires) and deleteTranscript (post-persist cleanup). Endpoints, the
// bare `authorization` header, and request shapes are verbatim from the
// existing edge function (supabase/functions/transcribe/handler.ts) — that
// function polls synchronously; this module swaps the poll for a webhook.

const ASSEMBLYAI_BASE = "https://api.eu.assemblyai.com";
const WEBHOOK_HEADER = "x-transcription-secret";

/**
 * Resolve the API key, failing with a clear, actionable message when it is unset.
 *
 * config.assemblyAiApiKey defaults to "" (this codebase's fail-closed convention —
 * see config.ts), and an empty `authorization` header makes AssemblyAI answer with a
 * generic 401/403 that surfaces here only as "assemblyai upload failed: 401" — an
 * error that reads like a provider outage or a revoked key rather than "this deploy
 * never had ASSEMBLYAI_API_KEY set". Naming the env var turns a confusing
 * status-only failure into a one-line fix.
 *
 * Checked lazily per request rather than at module scope, mirroring storage.ts's lazy
 * getClient(): the import chain index.ts -> worker.ts -> pipeline.ts -> assemblyai.ts
 * means an eager throw would kill the whole worker process (health server, RevenueCat
 * webhook, admin backfill, every unrelated drain loop) before it ever binds a port.
 * An unconfigured deployment should only fail once a transcription actually runs.
 */
function requireApiKey(): string {
  const key = config.assemblyAiApiKey;
  if (!key || key.trim() === "") {
    throw new Error(
      "assemblyai: ASSEMBLYAI_API_KEY is not configured — cannot submit, fetch or delete a " +
        "transcription. Set ASSEMBLYAI_API_KEY on the worker.",
    );
  }
  return key;
}

/**
 * Upload the audio, then create a transcript with an AssemblyAI webhook callback.
 * Returns the transcript id; does NOT poll — completion arrives via the webhook.
 *
 * @param audio Either the bytes, or an unread stream over them. A stream keeps the take from
 *   ever being resident in full — see storage.ts:openAudioStream for why that matters.
 * @param contentLength Required when `audio` is a stream and the length is known. undici
 *   sends `transfer-encoding: chunked` for a stream body UNLESS an explicit Content-Length is
 *   set, and this endpoint has only ever been given a length-delimited body; passing it
 *   through keeps the request on the wire identical to what it was when `audio` was a
 *   Uint8Array, rather than betting that chunked is accepted.
 */
export async function submitTranscription(
  audio: Uint8Array | ReadableStream<Uint8Array>,
  webhookUrl: string,
  webhookSecret: string,
  contentLength: number | null = null,
): Promise<string> {
  const key = requireApiKey();
  const headers: Record<string, string> = { authorization: key };
  if (contentLength !== null) headers["content-length"] = String(contentLength);
  const up = await fetch(`${ASSEMBLYAI_BASE}/v2/upload`, {
    method: "POST",
    headers,
    body: audio as BodyInit,
    // Required by undici for a streaming request body. Ignored for a Uint8Array, so it is
    // set unconditionally rather than branching on the argument's type.
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  if (!up.ok) throw new Error(`assemblyai upload failed: ${up.status}`);
  const uploadUrl = (await up.json() as { upload_url?: string }).upload_url;
  if (!uploadUrl) throw new Error("assemblyai upload: missing upload_url");

  const create = await fetch(`${ASSEMBLYAI_BASE}/v2/transcript`, {
    method: "POST",
    headers: { authorization: key, "content-type": "application/json" },
    body: JSON.stringify({
      audio_url: uploadUrl,
      language_code: "en",
      webhook_url: webhookUrl,
      webhook_auth_header_name: WEBHOOK_HEADER,
      webhook_auth_header_value: webhookSecret,
    }),
  });
  if (!create.ok) throw new Error(`assemblyai create failed: ${create.status}`);
  const id = (await create.json() as { id?: string }).id;
  if (!id) throw new Error("assemblyai create: missing id");
  return id;
}

/** Fetch the completed transcript text (the webhook body omits it). */
export async function fetchTranscriptText(id: string): Promise<string> {
  const res = await fetch(`${ASSEMBLYAI_BASE}/v2/transcript/${id}`, {
    headers: { authorization: requireApiKey() },
  });
  if (!res.ok) throw new Error(`assemblyai get failed: ${res.status}`);
  const body = await res.json() as { status?: string; text?: string; error?: string };
  if (body.status === "error") throw new Error(`assemblyai error: ${body.error ?? "unknown"}`);
  if (typeof body.text !== "string") throw new Error("assemblyai get: missing text");
  return body.text;
}

/**
 * Erase the remote transcript, THROWING unless AssemblyAI confirmed it is gone.
 *
 * A 404 is confirmation, not a failure: the transcript is absent, which is the end state
 * being asked for. It is also the ordinary outcome of a retry, since the deletion
 * register keeps a row until a pass confirms it and a previous pass may have succeeded
 * with its own bookkeeping write lost. Treating that as an error would keep an
 * already-erased artifact outstanding forever and eventually park it at the max-attempts
 * ceiling, reporting residue that does not exist.
 *
 * Note this checks the response status, which the non-throwing {@link deleteTranscript}
 * historically did not — that caller is on an ack path and had nothing to do with a
 * failed status anyway. The register does: it may only write erased_at on a confirmed
 * response, so an unchecked 500 recorded as success would be the swallowed-success bug
 * the register exists to prevent.
 */
/**
 * How long one erase request may take before it becomes a recorded retry.
 *
 * Bounded because drainDeletionRegister runs on the SAME poll loop as the transcription
 * and entry queues, serially. An unbounded fetch against a stalled connection does not
 * merely delay background cleanup for users who have already left — it wedges the loop and
 * stops serving users who are still here. A timeout turns that into one failed row with a
 * last_error, which the next pass retries.
 */
const ERASE_TIMEOUT_MS = 15_000;

export async function eraseTranscript(id: string): Promise<void> {
  const res = await fetch(`${ASSEMBLYAI_BASE}/v2/transcript/${id}`, {
    method: "DELETE",
    headers: { authorization: requireApiKey() },
    signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
  });
  // Only an explicit 404 is confirmation that the transcript is absent. Every other
  // non-2xx throws, so the register row keeps erased_at null and is retried.
  if (!res.ok && res.status !== 404) {
    throw new Error(`assemblyai delete failed: ${res.status}`);
  }
}

/** Discard the remote transcript + audio after we've stored the text.
 *  Best-effort and non-throwing by contract — every caller is on an ack path
 *  (handleTranscriptionWebhook responds 2xx right after), so a cleanup failure must
 *  not turn an acked delivery into a 500 that makes AssemblyAI retry forever. The
 *  try/catch (rather than the old trailing `.catch()`) covers requireApiKey's
 *  synchronous throw too, and now also eraseTranscript's non-2xx throw — which stays
 *  swallowed HERE on purpose: this path has no bookkeeping riding on the outcome. */
export async function deleteTranscript(id: string): Promise<void> {
  try {
    await eraseTranscript(id);
  } catch {
    /* best-effort cleanup */
  }
}

export const WEBHOOK_AUTH_HEADER = WEBHOOK_HEADER;
