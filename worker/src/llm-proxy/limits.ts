/**
 * What the LLM proxy accepts (goodparts-2td, decision 031 step 16 split out early): exactly the
 * Bedrock models the three edge functions call, each with the body it may send and the most
 * output it may ask for. Anything else is refused before a signature is made.
 *
 * - `amazon.titan-embed-text-v2:0` (embed-query): InvokeModel. The edge caps a query at 1000
 *   characters; the proxy allows twice that, and rebuilds the body from `inputText` alone, at the
 *   width and normalisation the edge sends today.
 * - `deepseek.v3.2` (suggest-part-names, recall-answer): Bedrock's OpenAI-compatible chat path.
 *   The edges ask for 400 or 500 tokens and retry a truncation at up to 2000
 *   (suggest-part-names TRUNCATION_RETRY_CAP), so `max_tokens` is clamped to 2000. A larger body
 *   than either edge builds (8 evidence items, a 500-character question) is refused as 413.
 *
 * The IAM policy on the instance role (GoodPartsBedrockInvoke, aws/infrastructure.yaml) already
 * allows both: they are two of the four models in BEDROCK_MODEL_SPECS.
 */
import { BEDROCK_CHAT_MODEL, BEDROCK_EMBED_MODEL, EMBED_DIMENSIONS } from "../config.ts";

export type ProxyModel =
  | { readonly kind: "embed"; readonly maxBodyBytes: number; readonly maxInputChars: number }
  | { readonly kind: "chat"; readonly maxBodyBytes: number; readonly maxTokens: number };

export const PROXY_MODELS: Readonly<Record<string, ProxyModel>> = {
  [BEDROCK_EMBED_MODEL]: { kind: "embed", maxBodyBytes: 16 * 1024, maxInputChars: 2000 },
  [BEDROCK_CHAT_MODEL]: { kind: "chat", maxBodyBytes: 256 * 1024, maxTokens: 2000 },
};

/** The model's rules, by own key only: `toString` or `__proto__` must not pass the allowlist. */
export function proxyModel(modelId: string): ProxyModel | undefined {
  return Object.hasOwn(PROXY_MODELS, modelId) ? PROXY_MODELS[modelId] : undefined;
}

/** The embed body sent to Titan: the edge's own width and normalisation, never the caller's. */
export const EMBED_BODY_DEFAULTS = { dimensions: EMBED_DIMENSIONS, normalize: true } as const;

/** The largest body any model accepts: what a request may declare before its model is known. */
export const MAX_PROXY_BODY_BYTES = Math.max(...Object.values(PROXY_MODELS).map((m) => m.maxBodyBytes));

export const PROXY_LIMITS = {
  /**
   * Per account, keyed on the verified JWT's `sub`, which the edge's HMAC is also bound to
   * (edge-auth.ts), so one account cannot spend another's. recall-answer is capped per day in its
   * own quota and suggest-part-names asks once per screen, so a person typing searches is the
   * busiest caller: a burst of 30, then one every two seconds. A backstop, not the product's quota.
   */
  perSub: { capacity: 30, refillPerMinute: 30 },
  /**
   * Transport level, before any token is verified, keyed on the connecting address. Every real
   * call arrives from Supabase's edge egress, so this is not a per-user limit: all users share it.
   * It is sized for all the edges' traffic together, and exists so a flood of bad tokens from one
   * address cannot make the worker fetch keys or verify. Sizing: per-account is at most 30 a
   * minute after a 30 burst, and the beta has a handful of accounts; 600 then 1200 a minute is
   * about 40 accounts at their per-account ceiling at once, before any one edge address is slowed.
   * Raise it with the user count (and before a public launch), not per user.
   */
  transport: { capacity: 600, refillPerMinute: 1200 },
  maxTrackedKeys: 10_000,
  sweepIntervalMs: 60_000,
  /** No byte of the body for this long: abandoned. */
  bodyIdleTimeoutMs: 10_000,
  /**
   * Body bytes all proxy requests may hold at once, reserved before a body is read and held until
   * the response has left, as the vault's BodyBudget does (vault/http.ts). Without it, callers
   * dripping 256 KB chat bodies concurrently could hold the 512 MB worker's memory.
   */
  bodyBudgetBytes: 8 * 1024 * 1024,
  /** What one account may hold at once: four chat bodies at the cap. */
  perSubBodyBytes: 1024 * 1024,
  /** The slowest average rate kept for a body after the grace: 2G still clears it. */
  bodyMinBytesPerSecond: 8 * 1024,
  bodyRateGraceMs: 5_000,
  /** From the first byte, the longest any body may take: a 256 KB chat body at 8 KB/s is 32 s. */
  bodyMaxDurationMs: 35_000,
  /**
   * The Bedrock call. Above every edge deadline (recall-answer's whole request is bounded well
   * under it), so the edge always gives up first and its own retry and refusal rules decide.
   */
  upstreamTimeoutMs: 60_000,
} as const;
