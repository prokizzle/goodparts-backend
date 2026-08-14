import { config } from "./config.ts";
import { llmContext, buildLlmCallRow, recordLlmCall, type LlmUsage } from "./observability.ts";

/**
 * Providers vetted as operating outside Chinese jurisdiction (GOO-390). ZDR alone
 * is a retention constraint, not a residency one: without this list the gateway's
 * ZDR pool still contains Alibaba — and the router's tie-pick preferred it for
 * flash, so cleanup calls carrying verbatim transcripts were landing there.
 * The gateway intersects this list with each model's own provider pool, so one
 * union list serves pro (5 providers survive), flash (5), and embeddings (azure —
 * openai is skipped as `zdr_not_supported`, so azure was already the only ZDR
 * route). gmicloud and wafer are excluded as unvetted rather than known-CN;
 * vet before adding.
 */
export const gatewayAllowedProviders = [
  "fireworks",
  "baseten",
  "togetherai",
  "azure",
  "deepinfra",
  "digitalocean",
  "openai",
] as const;

/**
 * Privacy payload shared by every chat and embedding request (GOO-415, GOO-390).
 * Per-request Zero Data Retention on Vercel AI Gateway — independent of any
 * team-wide ZDR toggle — intersected with the non-CN provider allowlist above.
 * If no compliant provider can serve the model, the gateway fails closed with
 * `no_providers_available`.
 */
export const gatewayZdrOptions = {
  providerOptions: {
    gateway: {
      zeroDataRetention: true,
      only: gatewayAllowedProviders,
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
   *
   * Disable shape is Vercel AI Gateway's `reasoning.effort: "none"` (GOO-421), not
   * `enabled: false` — the latter only hides reasoning text; the model can still
   * burn the completion budget thinking (GOODPARTS-SERVER-B after GOO-415).
   */
  reasoning?: boolean;
}

/** Default completion budget when a stage does not pass maxTokens. */
const DEFAULT_MAX_TOKENS = 4096;
/** Cap for the one-shot truncation retry so a bad stage cannot unbounded-retry. */
const TRUNCATION_RETRY_CAP = 16_384;

/**
 * Gateway reasoning payload. `effort: "none"` is the documented way to turn
 * reasoning off on the Chat Completions surface; see
 * https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/reasoning
 */
export function gatewayReasoningOptions(allowReasoning: boolean | undefined): {
  reasoning?: { effort: "none" };
} {
  if (allowReasoning) return {};
  return { reasoning: { effort: "none" } };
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

/**
 * A gateway error body reduced to the provider's own error taxonomy, with the
 * free-text `message` dropped.
 *
 * WHY the body cannot be included verbatim: processEntry writes a failed stage's
 * `err.message` straight into `pipeline_jobs.error` (pipeline.ts), and the admin
 * operations dashboard renders that column. A gateway 4xx routinely quotes the
 * request back inside `error.message` — and on the embedding request the request
 * body IS the user's entry, verbatim (see the ZDR note on `embed`). So a raw body
 * puts journal text on an ops page that promises it holds none.
 *
 * WHY NOT truncate it instead: a character cap bounds the VOLUME of such an echo,
 * not its existence — the first 200 characters of an echoed transcript are still
 * transcript. Only a whitelist holds, so this keeps the three fields that are
 * machine identifiers in every OpenAI-compatible error shape (`type`, `code`,
 * `param`) and drops everything else. `ERROR_TOKEN` is what makes the whitelist
 * provable rather than merely intended: an identifier with no whitespace and no
 * sentence punctuation cannot carry a transcript, a title, or a person's name.
 *
 * `res.status`, the model and the transient/permanent split are unaffected — they
 * are computed from the response, not from this string — so the diagnostic value
 * that survives is the part operations actually acts on.
 */
const ERROR_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** `label=value`, but only if `value` is an identifier and not prose. */
function errorToken(label: string, value: unknown): string | undefined {
  if (typeof value !== "string" || !ERROR_TOKEN.test(value)) return undefined;
  return `${label}=${value}`;
}

export function gatewayErrorDetail(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // An HTML error page, a proxy notice, a truncated stream: no field to
    // whitelist, so nothing survives. The status code is already in the message.
    return "unparseable error body";
  }
  const err = (parsed as { error?: Record<string, unknown> } | null)?.error;
  if (!err || typeof err !== "object") return "no error object in body";
  const detail = [
    errorToken("type", err.type),
    errorToken("code", err.code),
    errorToken("param", err.param),
  ].filter((part): part is string => part !== undefined);
  return detail.length > 0 ? detail.join(" ") : "no machine-readable error code in body";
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

type GatewayChatResponse = {
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  usage?: LlmUsage;
  provider?: string;
  model?: string;
  gateway?: { provider?: string; routing?: { provider?: string } };
  openrouter_metadata?: { provider_name?: string; provider?: string };
};

/** Single chat/completions HTTP call; records telemetry; does not interpret truncation. */
async function chatCompletion(
  opts: ChatOptions,
  maxTokens: number,
): Promise<{ text: string | undefined; finishReason: string | undefined }> {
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
      max_tokens: maxTokens,
      // Intentionally omit response_format — Gateway returns 400
      // invalid_request_error on that param for deepseek/* (GOO-420). Stages
      // request JSON in the prompt and parse with extractJsonObject.
      // Reasoning off by default (effort:none) so the whole budget goes to content.
      ...gatewayReasoningOptions(opts.reasoning),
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
    // Classification above reads the whole body; the MESSAGE gets only the
    // taxonomy fields, because it ends up in pipeline_jobs.error.
    const msg = `AI Gateway chat ${res.status}: ${gatewayErrorDetail(body)}`;
    throw permanent ? new Error(msg) : new TransientLlmError(msg);
  }
  // Response.json() is JSON.parse(await this.text()) in undici, so a malformed 200 throws a
  // SyntaxError carrying a window of the body — and this body is model output derived from the
  // journal. Same reduction as the error paths above; transient because a truncated response
  // is worth one retry.
  let data: GatewayChatResponse;
  try {
    data = (await res.json()) as GatewayChatResponse;
  } catch {
    throw new TransientLlmError(`AI Gateway chat ${res.status}: malformed response body`);
  }
  const choice = data.choices?.[0];
  const provider = servingProviderFromResponse(data);
  // Record telemetry BEFORE callers decide truncation/empty are failures: those
  // cost real tokens too, and skipping the llm_calls row for exactly the failure
  // modes we want to trend would hide them. Best-effort, fire-and-forget.
  void recordLlmCall(
    buildLlmCallRow(opts.model, Date.now() - startedAt, data.usage, provider, llmContext.getStore()),
  );
  return { text: choice?.message?.content, finishReason: choice?.finish_reason };
}

/** One chat completion against Vercel AI Gateway; returns the message content string. */
export async function chat(opts: ChatOptions): Promise<string> {
  return withRetry(async () => {
    const baseBudget = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
    let result = await chatCompletion(opts, baseBudget);

    // One-shot budget bump on truncation (GOO-421 / SERVER-B). DeepSeek-V4-pro
    // may still reason even after effort:none depending on provider mapping; a
    // doubled budget is often enough for reasoning+JSON without failing the stage.
    if (result.finishReason === "length") {
      const bumped = Math.min(baseBudget * 2, TRUNCATION_RETRY_CAP);
      if (bumped > baseBudget) {
        result = await chatCompletion(opts, bumped);
      }
    }

    if (result.finishReason === "length") {
      throw new Error(
        `AI Gateway response truncated (finish_reason=length) for ${opts.model} — increase max_tokens (or disable reasoning)`,
      );
    }
    if (typeof result.text !== "string" || result.text.length === 0) {
      throw new TransientLlmError("AI Gateway returned empty content");
    }
    return result.text;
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
      // Same reduction as chat, and it matters more here: the request this failed
      // on carried `cleanedTranscript ?? transcript` as its input, so an echoing
      // 400 is an echo of the entire entry.
      const msg = `AI Gateway embed ${res.status}: ${gatewayErrorDetail(body)}`;
      throw permanent ? new Error(msg) : new TransientLlmError(msg);
    }
    // Same guard as chat(): a malformed 200 would otherwise throw a SyntaxError quoting the body.
    let data: { data?: { embedding?: number[] }[] };
    try {
      data = (await res.json()) as { data?: { embedding?: number[] }[] };
    } catch {
      throw new TransientLlmError(`AI Gateway embed ${res.status}: malformed response body`);
    }
    const vector = data.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error("AI Gateway returned an empty embedding");
    }
    return vector;
  });
}

/**
 * Index just past the first balanced `{...}` span at or after `start`, or -1 if the
 * text runs out first. String/escape aware, so braces inside string values do not
 * unbalance the count.
 */
function balancedObjectEnd(text: string, start: number): number {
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
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Robustly extract a JSON object from an LLM response: strips markdown fences,
 * then balanced-brace scans (string/escape aware) so trailing prose or stray
 * braces don't break parsing.
 *
 * Every failure here raises a FIXED message and never the underlying SyntaxError,
 * because V8 builds that message out of the input: a brace-balanced but invalid
 * span such as `{"parts":[{"name":"quokka"},]}` throws
 *   Unexpected token ']', ...""quokka"},]}" is not valid JSON
 * — a ~20-character window of `text`, which is model output derived from the
 * user's journal, so the window is a fragment of a part name, a person, a theme.
 * processEntry writes a failed stage's `err.message` verbatim into
 * `pipeline_jobs.error` (pipeline.ts), and the admin operations dashboard renders
 * that column, so the excerpt would land on an ops page.
 *
 * Nothing operational is lost. The parser position and the excerpt are only
 * meaningful against the payload they came from, and the payload is not stored
 * (per-request Zero Data Retention, above) — so at read time the window can never
 * be matched back to anything. "It did not parse" is the entire actionable fact.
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
  const end = balancedObjectEnd(text, start);
  if (end === -1) throw new Error("unbalanced JSON object in LLM output");

  try {
    return JSON.parse(text.slice(start, end));
  } catch {
    throw new Error("LLM output was not valid JSON");
  }
}

/** Format a number[] as a pgvector literal for SQL inserts. */
export function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
