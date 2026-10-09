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
 * Told about the vendor copy that `/v2/upload` just created, BEFORE `/v2/transcript` runs.
 *
 * Awaited, and a rejection aborts the submission: see the call site below for why the
 * record has to be durable before the create request is allowed to go out.
 *
 * Takes the ENTRY as well as the url, and the second argument is the one that makes the
 * record survive. A `deletion_register` row's recorded uid is the owner this run read before
 * the network upload; `claim_anonymous_data` can re-own the entry and delete that account
 * mid-flight, and it does not reattribute the register — so a row anchored only on the uid is
 * invisible to the account that inherited the work (20260923000013). The entry is the handle
 * a claim MOVES rather than destroys, so it is the one that still resolves afterwards.
 *
 * `null` when the callback URL names no entry: an unanchored row is still far better than no
 * row, because an unrecorded upload can never be named again at all.
 */
export type VendorUploadRecorder = (uploadUrl: string, entryId: string | null) => Promise<void>;

/**
 * The entry this submission's completion callback will name.
 *
 * Read from the webhook URL rather than taken as its own parameter, and that is deliberate
 * rather than thrifty: this URL is the system's existing statement of which entry the
 * transcript belongs to. AssemblyAI calls it back verbatim and the webhook handler resolves
 * the entry from the same `entry_id` parameter, so an anchor derived from it cannot disagree
 * with the entry the completion lands on — whereas a second, separately-passed id could.
 *
 * Total, never throwing. A malformed or entry-less URL simply yields null and the upload is
 * recorded without an anchor; the request itself is the caller's to get right, and failing an
 * upload record over URL parsing would trade the whole row for the anchor.
 */
function callbackEntryId(webhookUrl: string): string | null {
  try {
    return new URL(webhookUrl).searchParams.get("entry_id");
  } catch {
    return null;
  }
}

/**
 * The recorder rejected: `/v2/upload` has already returned, AssemblyAI holds the whole
 * recording, and the database does not.
 *
 * This exists so the upload URL survives the abort as DATA rather than as a local variable
 * in whichever frame happened to assign it first. The caller's only other route to it is the
 * hook's own `vendorUploadUrl = uploadUrl` landing before the `await` inside it — a silent
 * dependency on statement ordering inside a callback, which is not something the abort path
 * should rest on. With the url on the error the caller can retry the record before it
 * returns, which is the only moment it still can: `deletion_register` is keyed on
 * `(artifact_kind, artifact_ref)`, and AssemblyAI publishes no list-uploads endpoint, so
 * nothing can enumerate what this run uploaded. (The row's `entry_id` anchor, 20260923000013,
 * is what makes a RECORDED copy findable after a claim; it cannot make an unrecorded one
 * findable at all.) Once this run ends nothing can name that copy again.
 *
 * The cause's message is carried into this one. It is the operational fact (a deadlock, a
 * lock timeout, a dropped pooled connection) and burying it behind `cause` would mean the
 * Cloud Run log line no longer says why the submission aborted.
 */
export class VendorUploadUnrecordedError extends Error {
  readonly uploadUrl: string;
  /**
   * The entry the abandoned copy belongs to, for the caller's retry to anchor the row on.
   *
   * Carried for the same reason the url is: the retry is the last moment anything can write
   * this row, and a row written under the pre-upload uid alone is unreachable from the
   * account that inherits the entry (20260923000013). Recovering the url and then filing it
   * in the unreachable shape would be recovering the row and losing the point of it.
   */
  readonly entryId: string | null;

  constructor(uploadUrl: string, entryId: string | null, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`assemblyai: the vendor copy at ${uploadUrl} could not be recorded: ${detail}`, { cause });
    this.name = "VendorUploadUnrecordedError";
    this.uploadUrl = uploadUrl;
    this.entryId = entryId;
  }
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
 * @param onVendorUpload Called with the upload URL the moment AssemblyAI has the audio, and
 *   awaited before the create request. Optional only so the two calls stay separable in
 *   tests; the pipeline always passes one.
 */
export async function submitTranscription(
  audio: Uint8Array | ReadableStream<Uint8Array>,
  webhookUrl: string,
  webhookSecret: string,
  contentLength: number | null = null,
  onVendorUpload: VendorUploadRecorder | null = null,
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

  // THE COPY EXISTS NOW. Not after the create call below — right here.
  //
  // Every withdrawal-enforcement predicate in this system infers "nothing reached the
  // vendor" from `entries.transcript_provider_id IS NULL` (worker.ts's park decision,
  // withdrawalGate.ts's readiness clauses). That column is written from the create
  // response, so for the whole span between these two requests the database says the
  // vendor holds nothing while AssemblyAI holds a complete copy of the user's voice
  // recording. A 5xx, a socket reset or a SIGTERM during a revision swap ends the run in
  // exactly that span, and the copy is then unreachable: the create never returned an id,
  // so nothing — not the entry, not the deletion register — has a handle for it, and
  // `record_withdrawal_effective(id, 0)` goes on to certify "no vendor copy outstanding".
  //
  // So the handle is written down before the request that could lose it. The recorder
  // commits a row keyed on THIS url; the transcript id supersedes it once the create
  // answers (see settleVendorSubmission).
  //
  // A rejection aborts the submission deliberately, rather than being swallowed and the
  // create attempted anyway. It costs a redelivery, and a redelivery re-uploads — but the
  // alternative is knowingly creating a transcript whose audio we have just failed to make
  // erasable, which is the one thing this whole path exists to prevent. (Swallowing it and
  // creating anyway is not the cheaper option it looks like: the id's own bookkeeping —
  // recordTranscriptionSubmission, settleVendorSubmission — needs the same database, so the
  // trade is an unnamed upload for an unnamed TRANSCRIPT, billed and retained, and the
  // transcript id is the artifact every readiness predicate keys off.)
  //
  // The abort carries the url out with it. Each aborted attempt leaves one more orphan copy
  // at the vendor — the redelivery re-uploads, because audio_path is still set — and nothing
  // downstream can ever enumerate them, so the one chance to record this one is before this
  // run returns. See VendorUploadUnrecordedError.
  if (onVendorUpload) {
    const entryId = callbackEntryId(webhookUrl);
    try {
      await onVendorUpload(uploadUrl, entryId);
    } catch (err) {
      throw new VendorUploadUnrecordedError(uploadUrl, entryId, err);
    }
  }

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
  // An explicit 404 is confirmation that the transcript is absent, and so is a 410, or a 400
  // carrying AssemblyAI's own JSON error that names this transcript as deleted (GOO-1040: a
  // single-entry delete re-sends this DELETE for a transcript an earlier pass, or the webhook,
  // may have erased; the request must be idempotent, so "already gone" counts as erased). Any
  // other body, such as a proxy page or an auth error about another resource, is not
  // confirmation. Every other non-2xx throws, so the register row keeps erased_at null and is
  // retried.
  if (res.ok || res.status === 404 || res.status === 410) return;
  if (res.status === 400 && isTranscriptDeletedError(await readErrorText(res))) return;
  throw new Error(`assemblyai delete failed: ${res.status}`);
}

/** AssemblyAI's wording for a transcript that is already deleted, as the whole error. */
const TRANSCRIPT_DELETED = /^transcript\s+(has\s+already\s+been|has\s+been|was|is\s+already)\s+deleted\.?$/i;

/** Whether the body is AssemblyAI's `{"error": "..."}` shape saying the transcript is deleted. */
function isTranscriptDeletedError(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object") return false;
    const error = (parsed as { error?: unknown }).error;
    return typeof error === "string" && TRANSCRIPT_DELETED.test(error.trim());
  } catch {
    return false;
  }
}

/** The error body's text, bounded; empty when it cannot be read. Never logged or stored. */
async function readErrorText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 2000);
  } catch {
    return "";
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
