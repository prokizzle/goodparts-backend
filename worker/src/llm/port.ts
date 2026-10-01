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
   * prompt and parse with `extractJsonObject`. On the gateway this is NOT mapped to
   * `response_format: json_object` — Vercel AI Gateway rejects that param for the
   * DeepSeek routes we use (GOODPARTS-SERVER-D / GOO-420). On Bedrock it is, for the
   * models AdapterConfig.jsonMode names (verified on the endpoint, GOO-872); the prompt
   * and extractJsonObject stay as the fallback either way.
   */
  json?: boolean;
  /**
   * Allow the model's chain-of-thought reasoning tokens. Default FALSE: every
   * stage here parses structured JSON out of `content` and never consumes exposed
   * reasoning, and DeepSeek-V4 is a reasoning model — leaving reasoning on lets it
   * spend the max_tokens budget thinking, truncating the JSON answer (empty
   * content / unbalanced JSON) and inflating cost. Disabled unless a stage
   * genuinely benefits from reasoning AND is given a large enough budget for both.
   *
   * The disable SHAPE is adapter-specific (see each AdapterConfig.reasoningPayload):
   * the gateway needs `reasoning.effort: "none"` (GOO-421); `reasoning.enabled:
   * false` only hides the text there. Bedrock's lineup is non-reasoning by default, so
   * that adapter sends no reasoning field at all and watches usage instead (GOO-872).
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
 * Everything that differs between OpenAI-compatible providers. The HTTP engine
 * (http-port.ts) owns everything that must NOT differ: retry, truncation
 * handling, telemetry, and the error-detail whitelist — GOO-425 measured what
 * happens when those are copied per provider (three implementations, three
 * drifts).
 */
export interface AdapterConfig {
  /** Human-readable provider name used in error messages ("AI Gateway"). */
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
   * The provider's privacy fields, spread verbatim into every request body —
   * chat AND embeddings. This is the payload the repo-wide privacy contract
   * test pins per adapter; never build a request body that omits it.
   */
  privacyPayload: Record<string, unknown>;
  /** The provider's reasoning-off payload ({} when reasoning is allowed). */
  reasoningPayload(allow: boolean | undefined): Record<string, unknown>;
  /** Embedding model slug for this provider (same slug today; indirected for symmetry). */
  embeddingModel(): string;

  // Everything below is optional and absent on the gateway, so the gateway's requests are
  // byte-for-byte what they were before GOO-872. Bedrock sets all of them (llm/bedrock.ts).

  /**
   * The fixed provider recorded in llm_calls.provider. Absent: read the serving provider
   * from the response (the gateway routes between hosts; Bedrock is one host).
   */
  provider?: string;
  /**
   * Request headers for a signed request, replacing the static bearer key. Async because
   * signing needs current credentials (STS, cached). Receives the exact URL and body bytes.
   */
  signedHeaders?(req: { url: string; body: string }): Promise<Record<string, string>>;
  /**
   * Classify a non-2xx response. `transient` decides the retry; `detail` is the whole of
   * what enters the error message (identifiers only, never body text, as gatewayErrorDetail);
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
   * embeddings body to baseUrl, and record no llm_calls row (the gateway's embeddings never
   * did). Present: the engine records one row per 2xx call, priced through costUsd from the
   * input token count `inputTokens` reads off the response (GOO-888).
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
