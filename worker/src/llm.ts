import { config } from "./config.ts";
import { llmContext, buildLlmCallRow, recordLlmCall, type LlmUsage } from "./observability.ts";

/** Retry transient OpenRouter failures (429 / 5xx / network) with backoff. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const retriable = err instanceof TransientLlmError;
      if (!retriable || i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw lastErr;
}

export class TransientLlmError extends Error {}

interface ChatOptions {
  model: string;
  system: string;
  user: string;
  temperature?: number;
  maxTokens?: number;
  json?: boolean;
  /**
   * Allow the model's chain-of-thought reasoning tokens. Default FALSE: every
   * stage here parses structured JSON out of `content` and never consumes exposed
   * reasoning, and DeepSeek-V4 is a reasoning model — leaving reasoning on lets it
   * spend the max_tokens budget thinking, truncating the JSON answer (empty
   * content / unbalanced JSON) and inflating cost. Disabled unless a stage
   * genuinely benefits from reasoning AND is given a large enough budget for both.
   */
  reasoning?: boolean;
}

/** One chat completion against OpenRouter; returns the message content string. */
export async function chat(opts: ChatOptions): Promise<string> {
  return withRetry(async () => {
    const startedAt = Date.now();
    const res = await fetch(`${config.openRouterBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.openRouterApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: opts.model,
        messages: [
          { role: "system", content: opts.system },
          { role: "user", content: opts.user },
        ],
        temperature: opts.temperature ?? 0.3,
        max_tokens: opts.maxTokens ?? 4096,
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
        // Disable reasoning by default so the whole token budget goes to the JSON
        // answer (see ChatOptions.reasoning). OpenRouter ignores this for models
        // that don't reason.
        ...(opts.reasoning ? {} : { reasoning: { enabled: false } }),
        // Privacy, two independent constraints (GOO-385 verified the first, GOO-389 added
        // the second). `data_collection: "deny"` is OpenRouter's COLLECTION/TRAINING
        // filter; `zdr: true` is the RETENTION one, routing only to Zero-Data-Retention
        // endpoints. Neither implies the other: a provider can decline to train on text it
        // nonetheless stores, and 69% of this app's calls had been served by endpoints with
        // no ZDR policy before this was added.
        //
        // Checked for BOTH models this function runs, not just the analysis one — 11 of
        // deepseek-v4-pro's 18 endpoints carry ZDR, and 12 of deepseek-v4-flash's 20. Both
        // pools stay healthy. Each drops the endpoints that had served the most traffic
        // (StreamLake, Baidu, GMICloud), which is the point rather than a side effect.
        //
        // The hazard to remember: `config.models.*` are MODEL_* env overrides, so a model
        // can be swapped without touching this file. A model with no ZDR endpoints would
        // make every call through here fail, and the failure would look like an outage
        // rather than a policy conflict. Check
        // `/api/v1/endpoints/zdr` for a replacement before swapping one in.
        provider: { data_collection: "deny", zdr: true },
        // Ask OpenRouter to return token counts + actual USD cost in the response.
        usage: { include: true },
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      throw new TransientLlmError(`OpenRouter ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`OpenRouter chat ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: LlmUsage;
      // OpenRouter exposes the serving provider under openrouter_metadata, not a
      // top-level field; read both defensively and fall back to null.
      provider?: string;
      openrouter_metadata?: { provider_name?: string; provider?: string };
    };
    const choice = data.choices?.[0];
    const text = choice?.message?.content;
    const provider =
      data.provider ?? data.openrouter_metadata?.provider_name ?? data.openrouter_metadata?.provider;
    // Record telemetry BEFORE the truncation/empty checks below: those cost real
    // tokens too, and skipping the llm_calls row for exactly the failure modes we
    // want to trend (usage/cost/provider + stage) would hide them. Best-effort,
    // fire-and-forget — built synchronously to capture the ambient stage, never
    // awaited, and recordLlmCall swallows its own errors.
    void recordLlmCall(
      buildLlmCallRow(opts.model, Date.now() - startedAt, data.usage, provider, llmContext.getStore()),
    );
    // Truncation first: finish_reason 'length' means the output was cut at
    // max_tokens, so the JSON is incomplete — surface THAT (a raise-the-budget
    // signal) instead of a downstream "unbalanced JSON" from the parser.
    if (choice?.finish_reason === "length") {
      throw new Error(
        `OpenRouter response truncated (finish_reason=length) for ${opts.model} — increase max_tokens (or disable reasoning)`,
      );
    }
    // An empty completion is usually a transient provider hiccup — make it
    // retryable (a plain Error was failing the entry on the first blank).
    if (typeof text !== "string" || text.length === 0) {
      throw new TransientLlmError("OpenRouter returned empty content");
    }
    return text;
  });
}

/** One embedding vector for `text`. */
export async function embed(text: string): Promise<number[]> {
  return withRetry(async () => {
    const res = await fetch(`${config.openRouterBaseUrl}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.openRouterApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.models.embedding,
        input: text,
        // The same guarantee chat() carries, and for a stronger reason: the text handed
        // to this function is the LEAST processed in the pipeline. embedStage passes the
        // whole journal entry verbatim (`cleanedTranscript ?? transcript`), and
        // detect-duplicates / detect-person-duplicates / detect-rename-candidates pass
        // part and person names and descriptions.
        //
        // Omitting it here while chat() set it meant the app's shipped promise —
        // "Encrypted · never trains AI" in settingsConfig.ts — held for all thirteen
        // analysis stages and not for the one call carrying the most raw user text
        // (GOO-365, decision 015).
        // zdr added with GOO-389. This is the narrowest pool in the system — Azure is the
        // only ZDR endpoint for text-embedding-3-small, of two — and it is applied here
        // anyway, because this call sends `cleanedTranscript ?? transcript`: the entire
        // entry, verbatim, and the most sensitive payload the pipeline emits.
        //
        // The availability trade is affordable by construction, not by luck. embedStage is
        // a POST-ENRICHMENT stage and non-fatal: a failure leaves the entry enriched and
        // merely un-embedded, degrading duplicate detection and similarity retrieval for
        // that one entry. An occasional missing vector is a smaller cost than a verbatim
        // journal on a retaining endpoint.
        provider: { data_collection: "deny", zdr: true },
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      throw new TransientLlmError(`OpenRouter embed ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`OpenRouter embed ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const data = (await res.json()) as { data?: { embedding?: number[] }[] };
    const vector = data.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error("OpenRouter returned an empty embedding");
    }
    return vector;
  });
}

/**
 * Robustly extract a JSON object from an LLM response: strips markdown fences,
 * then balanced-brace scans (string/escape aware) so trailing prose or stray
 * braces don't break parsing.
 */
export function extractJsonObject(raw: string): unknown {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) text = fence[1].trim();

  try {
    return JSON.parse(text);
  } catch {
    // fall through to balanced scan
  }

  const start = text.indexOf("{");
  if (start === -1) throw new Error("no JSON object found in LLM output");

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }
  throw new Error("unbalanced JSON object in LLM output");
}

/** halfvec literal for pgvector: '[0.1,0.2,...]'. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
