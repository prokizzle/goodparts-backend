/** The provider-neutral surface worker stages consume (GOO-418).
 *
 * Stages never see an HTTP client or a vendor payload — they call chat/embed on
 * whichever adapter the factory selected. Adapter differences (base URL, auth,
 * privacy payload, reasoning-off shape) live entirely in an AdapterConfig.
 */

export interface ChatOptions {
  model: string;
  system: string;
  user: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * Callers that need structured output already instruct the model in the system
   * prompt and parse with `extractJsonObject`. It is mapped to `response_format:
   * json_object` only for the models AdapterConfig.jsonMode names (verified on the
   * Bedrock endpoint, GOO-872); the prompt and extractJsonObject stay as the fallback.
   */
  json?: boolean;
  /**
   * Allow the model's chain-of-thought reasoning tokens. Default FALSE: every
   * stage here parses structured JSON out of `content` and never consumes exposed
   * reasoning, and a reasoning model left on spends the max_tokens budget thinking,
   * truncating the JSON answer (empty content / unbalanced JSON) and inflating cost.
   * Disabled unless a stage genuinely benefits from reasoning AND is given a large
   * enough budget for both.
   *
   * The disable SHAPE is adapter-specific (AdapterConfig.reasoningPayload). Bedrock's
   * lineup is non-reasoning by default, so that adapter sends no reasoning field at all
   * and the engine watches usage instead (GOO-872).
   */
  reasoning?: boolean;
}

export interface LlmPort {
  /** One chat completion; returns the message content string. */
  chat(opts: ChatOptions): Promise<string>;
  /** One embedding vector for `text`. */
  embed(text: string): Promise<number[]>;
}

/**
 * Everything that is adapter-specific. The HTTP engine (http-port.ts) owns everything
 * that must NOT differ: retry, truncation handling, telemetry, and the error-detail
 * whitelist — GOO-425 measured what happens when those are copied per provider (three
 * implementations, three drifts). Bedrock (llm/bedrock.ts) is the only production
 * adapter since the Vercel AI Gateway route was retired (GOO-887).
 */
export interface AdapterConfig {
  /** Human-readable provider name used in error messages ("Bedrock"). */
  label: string;
  /** OpenAI-compatible API root, no trailing slash (…/v1). Read lazily so tests can stub config. */
  baseUrl(): string;
  /**
   * Bearer key. Read lazily and validated at CALL time, not import time — the
   * non-default adapter must never be required to boot (fail-closed config:
   * an unselected adapter with no key is fine; a selected one without a key
   * fails its first call with a permanent, clearly-labeled error).
   */
  apiKey(): string;
  /**
   * The provider's privacy fields, spread verbatim into every OpenAI-compatible request
   * body, chat AND embeddings. Bedrock's is empty by design (llm/bedrock.ts); the
   * repo-wide privacy contract test pins it.
   */
  privacyPayload: Record<string, unknown>;
  /** The provider's reasoning-off payload ({} when reasoning is allowed). */
  reasoningPayload(allow: boolean | undefined): Record<string, unknown>;
  /** Embedding model slug for this provider. */
  embeddingModel(): string;
  /** The provider recorded in llm_calls.provider and named in errors and alerts ("bedrock"). */
  provider: string;
  /** The provider region recorded in llm_calls.region (GOO-596). Absent: null, read as unknown. */
  region?: string;

  // Everything below is optional: absent, the engine uses the OpenAI-compatible baseline
  // (bearer key, status-based classification, the OpenAI embeddings path). Bedrock sets all of them.

  /**
   * Request headers for a signed request, replacing the static bearer key. Async because
   * signing needs current credentials (STS, cached). Receives the exact URL and body bytes.
   */
  signedHeaders?(req: { url: string; body: string }): Promise<Record<string, string>>;
  /**
   * Classify a non-2xx response. `transient` decides the retry; `detail` is the whole of
   * what enters the error message (identifiers only, never body text, as providerErrorDetail);
   * `alert` asks the engine to page through Sentry as well as fail.
   */
  classifyFailure?(
    status: number,
    headers: Headers,
    body: string,
  ): { transient: boolean; detail: string; code?: string; alert?: string };
  /** True if `model` should be sent `response_format: {type: "json_object"}` when a stage asks for JSON. */
  jsonMode?(model: string): boolean;
  /** The model's own output ceiling; the truncation ladder never climbs past it. */
  maxOutputTokens?(model: string): number | undefined;
  /** USD for a call from the adapter's price table; null when the model is not priced. */
  costUsd?(model: string, promptTokens: number, completionTokens: number): number | null;
  /**
   * After a non-2xx response, before it is classified: true when it says the credentials the
   * request was signed with are stale, in which case the adapter has dropped them and the
   * engine re-signs and resends the same body exactly once (GOO-888). The response it sends
   * back the second time is classified as usual, so a repeat rejection stays permanent.
   */
  refreshStaleCredentials?(status: number, headers: Headers, body: string): boolean;
  /**
   * A non-OpenAI embedding call (Bedrock InvokeModel). Absent: POST the OpenAI-compatible
   * embeddings body to baseUrl, and record no llm_calls row. Present: the engine records
   * one row per 2xx call, priced through costUsd from the input token count `inputTokens`
   * reads off the response (GOO-888).
   */
  embedRequest?(text: string): {
    url: string;
    body: string;
    parse(data: unknown): number[];
    inputTokens?(data: unknown): number | undefined;
  };
  /** Structured per-call log line (request id, status, latency). Never content. */
  logCall?(entry: {
    kind: "chat" | "embed";
    model: string;
    status: number;
    latencyMs: number;
    headers: Headers;
  }): void;
}
