import { config } from "./config.ts";
import { llmContext, buildLlmCallRow, recordLlmCall, type LlmUsage } from "./observability.ts";

/**
 * Privacy payload shared by every chat and embedding request (GOO-415).
 * Per-request Zero Data Retention on Vercel AI Gateway — independent of any
 * team-wide ZDR toggle. If no ZDR-compliant provider can serve the model, the
 * gateway fails closed with `no_providers_available`.
 */
export const gatewayZdrOptions = {
  providerOptions: {
    gateway: {
      zeroDataRetention: true,
    },
  },
} as const;

/** Retry transient gateway failures (429 / 5xx / network) with backoff. */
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
   */
  reasoning?: boolean;
}

function authHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${config.aiGatewayApiKey}`,
    "Content-Type": "application/json",
  };
}

/** fetch() network/DNS/TLS failures become TransientLlmError so withRetry backs off. */
async function gatewayFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TransientLlmError(`AI Gateway network error: ${msg}`);
  }
}

/** Serving provider label from a gateway/OpenAI-compatible response body. */
export function servingProviderFromResponse(data: {
  provider?: string;
  model?: string;
  // Gateway routing metadata (shape varies; read defensively).
  gateway?: { provider?: string; routing?: { provider?: string } };
  openrouter_metadata?: { provider_name?: string; provider?: string };
}): string | undefined {
  return (
    data.provider ??
    data.gateway?.provider ??
    data.gateway?.routing?.provider ??
    data.openrouter_metadata?.provider_name ??
    data.openrouter_metadata?.provider ??
    undefined
  );
}

/** One chat completion against Vercel AI Gateway; returns the message content string. */
export async function chat(opts: ChatOptions): Promise<string> {
  return withRetry(async () => {
    const startedAt = Date.now();
    const res = await gatewayFetch(`${config.aiGatewayBaseUrl}/chat/completions`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        model: opts.model,
        messages: [
          { role: "system", content: opts.system },
          { role: "user", content: opts.user },
        ],
        temperature: opts.temperature ?? 0.3,
        max_tokens: opts.maxTokens ?? 4096,
        // Intentionally omit response_format — Gateway returns 400
        // invalid_request_error on that param for deepseek/* (GOO-420). Stages
        // request JSON in the prompt and parse with extractJsonObject.
        // Disable reasoning by default so the whole token budget goes to the JSON
        // answer (see ChatOptions.reasoning). Gateway ignores this for models
        // that don't reason.
        ...(opts.reasoning ? {} : { reasoning: { enabled: false } }),
        ...gatewayZdrOptions,
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      throw new TransientLlmError(`AI Gateway ${res.status}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      // Permanent: policy/auth/not-found (incl. no ZDR route) — do not spin retries.
      // Other unexpected statuses stay transient so withRetry can recover.
      const permanent =
        res.status === 400 ||
        res.status === 401 ||
        res.status === 403 ||
        res.status === 404 ||
        /no_providers_available/i.test(body);
      const msg = `AI Gateway chat ${res.status}: ${body}`;
      throw permanent ? new Error(msg) : new TransientLlmError(msg);
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: LlmUsage;
      provider?: string;
      model?: string;
      gateway?: { provider?: string; routing?: { provider?: string } };
      openrouter_metadata?: { provider_name?: string; provider?: string };
    };
    const choice = data.choices?.[0];
    const text = choice?.message?.content;
    const provider = servingProviderFromResponse(data);
    // Record telemetry BEFORE the truncation/empty checks below: those cost real
    // tokens too, and skipping the llm_calls row for exactly the failure modes we
    // want to trend would hide them. Best-effort, fire-and-forget.
    void recordLlmCall(
      buildLlmCallRow(opts.model, Date.now() - startedAt, data.usage, provider, llmContext.getStore()),
    );
    if (choice?.finish_reason === "length") {
      throw new Error(
        `AI Gateway response truncated (finish_reason=length) for ${opts.model} — increase max_tokens (or disable reasoning)`,
      );
    }
    if (typeof text !== "string" || text.length === 0) {
      throw new TransientLlmError("AI Gateway returned empty content");
    }
    return text;
  });
}

/** One embedding vector for `text`. */
export async function embed(text: string): Promise<number[]> {
  return withRetry(async () => {
    const res = await gatewayFetch(`${config.aiGatewayBaseUrl}/embeddings`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        model: config.models.embedding,
        input: text,
        // Same ZDR posture as chat: this path carries cleanedTranscript ?? transcript
        // (the entire entry, verbatim) on embedStage — the most sensitive payload in
        // the pipeline.
        ...gatewayZdrOptions,
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      throw new TransientLlmError(`AI Gateway embed ${res.status}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const permanent =
        res.status === 400 ||
        res.status === 401 ||
        res.status === 403 ||
        res.status === 404 ||
        /no_providers_available/i.test(body);
      const msg = `AI Gateway embed ${res.status}: ${body}`;
      throw permanent ? new Error(msg) : new TransientLlmError(msg);
    }
    const data = (await res.json()) as { data?: { embedding?: number[] }[] };
    const vector = data.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error("AI Gateway returned an empty embedding");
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
    const ch = text[i]!;
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return JSON.parse(text.slice(start, i + 1));
      }
    }
  }
  throw new Error("unbalanced JSON object in LLM output");
}

/** Format a number[] as a pgvector literal for SQL inserts. */
export function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
