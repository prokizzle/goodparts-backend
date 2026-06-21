import { config } from "./config.ts";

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
}

/** One chat completion against OpenRouter; returns the message content string. */
export async function chat(opts: ChatOptions): Promise<string> {
  return withRetry(async () => {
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
        max_tokens: opts.maxTokens ?? 2048,
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
        // Privacy: keep the user's journal text off zero-retention-violating providers.
        provider: { data_collection: "deny" },
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      throw new TransientLlmError(`OpenRouter ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`OpenRouter chat ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== "string" || text.length === 0) {
      throw new Error("OpenRouter returned empty content");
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
      body: JSON.stringify({ model: config.models.embedding, input: text }),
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
