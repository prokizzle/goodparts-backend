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

/** Upload the audio, then create a transcript with an AssemblyAI webhook callback.
 *  Returns the transcript id; does NOT poll — completion arrives via the webhook. */
export async function submitTranscription(
  audio: Uint8Array,
  webhookUrl: string,
  webhookSecret: string,
): Promise<string> {
  const key = requireApiKey();
  const up = await fetch(`${ASSEMBLYAI_BASE}/v2/upload`, {
    method: "POST",
    headers: { authorization: key },
    body: audio as BodyInit,
  });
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

/** Discard the remote transcript + audio after we've stored the text.
 *  Best-effort and non-throwing by contract — every caller is on an ack path
 *  (handleTranscriptionWebhook responds 2xx right after), so a cleanup failure must
 *  not turn an acked delivery into a 500 that makes AssemblyAI retry forever. The
 *  try/catch (rather than the old trailing `.catch()`) covers requireApiKey's
 *  synchronous throw too. */
export async function deleteTranscript(id: string): Promise<void> {
  try {
    await fetch(`${ASSEMBLYAI_BASE}/v2/transcript/${id}`, {
      method: "DELETE",
      headers: { authorization: requireApiKey() },
    });
  } catch {
    /* best-effort cleanup */
  }
}

export const WEBHOOK_AUTH_HEADER = WEBHOOK_HEADER;
