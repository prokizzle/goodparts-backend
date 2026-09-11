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
   * prompt and parse with `extractJsonObject`. Do not map this to OpenAI
   * `response_format: json_object` — Vercel AI Gateway rejects that param for
   * the DeepSeek routes we use (GOODPARTS-SERVER-D / GOO-420). Kept as a
   * documentation flag for stage call sites.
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
   * the gateway needs `reasoning.effort: "none"` (GOO-421) while OpenRouter uses
   * `reasoning.enabled: false`.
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
  /** Human-readable provider name used in error messages ("AI Gateway", "OpenRouter"). */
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
}
