export class TransientLlmError extends Error {}

/**
 * The model hit its token ceiling before finishing. Deliberately NOT a TransientLlmError:
 * withRetry re-issues the identical request, and an answer that did not fit will not fit on
 * a second identical try — the budget ladder in http-port.ts is the retry for this, and it
 * has already run out by the time this is thrown.
 *
 * It carries a second message because its own is addressed to an operator: it names the
 * model, the serving provider and the token budget, none of which mean anything to the
 * person who recorded the entry. pipeline.ts writes `message` to pipeline_jobs.error and
 * `userMessage` to entries.analysis_error, which the app renders verbatim (entry/[id].tsx).
 * Before this split the user was shown "AI Gateway response truncated (finish_reason=length)
 * for deepseek/deepseek-v4-pro — increase max_tokens (or disable reasoning)" — an instruction
 * addressed to someone with commit access, on a screen whose only control is "Try again".
 */
export class LlmTruncationError extends Error {
  readonly userMessage: string;

  constructor(message: string, userMessage: string) {
    super(message);
    this.name = "LlmTruncationError";
    this.userMessage = userMessage;
  }
}

/** Retry transient gateway failures (429 / 5xx / network) with backoff. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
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

/** Default completion budget when a stage does not pass maxTokens. */
export const DEFAULT_MAX_TOKENS = 4096;
/** Cap for the escalating truncation retry (GOO-680) so a bad stage cannot unbounded-retry. */
export const TRUNCATION_RETRY_CAP = 16_384;

/**
 * A gateway error body reduced to the provider's own error taxonomy, with the
 * free-text `message` dropped.
 *
 * Despite the name, this applies to any OpenAI-compatible error body, not only
 * the gateway's — it is shared by every adapter (GOO-418) because the whitelist
 * rationale below is provider-independent.
 *
 * WHY the body cannot be included verbatim: processEntry writes a failed stage's
 * `err.message` straight into `pipeline_jobs.error` (pipeline.ts), and the admin
 * operations dashboard renders that column. A gateway 4xx routinely quotes the
 * request back inside `error.message` — and on the embedding request the request
 * body IS the user's entry, verbatim (see the ZDR note on `embed` in
 * llm/http-port.ts). So a raw body puts journal text on an ops page that
 * promises it holds none.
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

/**
 * The gateway's `error.code`, when it is a machine identifier (the same whitelist as
 * {@link gatewayErrorDetail}), for a caller that branches on it. Undefined otherwise.
 */
export function gatewayErrorCode(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const code = (parsed as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === "string" && ERROR_TOKEN.test(code) ? code : undefined;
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
  // Current gateway chat shape (2026-08): the ONLY place the serving provider
  // appears is nested inside the first choice's message. Every top-level shape
  // above came back empty on real responses after the GOO-415 cutover deploy,
  // which is why every llm_calls row since the cutover had provider=null
  // (2026-08-14 incident). Kept alongside the legacy shapes, not instead of them.
  choices?: {
    message?: {
      content?: string;
      provider_metadata?: {
        gateway?: { routing?: { resolvedProvider?: string; finalProvider?: string } };
      };
    };
  }[];
  // Current gateway EMBEDDINGS shape (2026-08): same routing object, but at the
  // response top level under `providerMetadata` (embeddings have no choices).
  providerMetadata?: {
    gateway?: { routing?: { resolvedProvider?: string; finalProvider?: string } };
  };
}): string | undefined {
  const routing =
    data.choices?.[0]?.message?.provider_metadata?.gateway?.routing ??
    data.providerMetadata?.gateway?.routing;
  return (
    data.provider ??
    data.gateway?.provider ??
    data.gateway?.routing?.provider ??
    routing?.resolvedProvider ??
    routing?.finalProvider ??
    data.openrouter_metadata?.provider_name ??
    data.openrouter_metadata?.provider ??
    undefined
  );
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
 * (the adapter's own privacy payload — gateway.ts's Zero Data Retention +
 * non-CN allowlist, or openrouter.ts's data_collection/zdr) — so at read time
 * the window can never be matched back to anything. "It did not parse" is the
 * entire actionable fact.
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
