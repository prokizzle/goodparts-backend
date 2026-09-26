import { llmContext, buildLlmCallRow, recordLlmCall, type LlmUsage } from "../observability.ts";
import type { AdapterConfig, ChatOptions, LlmPort } from "./port.ts";
import {
  DEFAULT_MAX_TOKENS,
  TRUNCATION_RETRY_CAP,
  LlmTruncationError,
  TransientLlmError,
  gatewayErrorCode,
  gatewayErrorDetail,
  servingProviderFromResponse,
  withRetry,
} from "./shared.ts";

type ChatResponse = {
  choices?: {
    message?: {
      content?: string;
      provider_metadata?: {
        gateway?: { routing?: { resolvedProvider?: string; finalProvider?: string } };
      };
    };
    finish_reason?: string;
  }[];
  usage?: LlmUsage;
  provider?: string;
  model?: string;
  gateway?: { provider?: string; routing?: { provider?: string } };
  openrouter_metadata?: { provider_name?: string; provider?: string };
};

/**
 * One OpenAI-compatible LlmPort over fetch, parameterized by AdapterConfig.
 * Retry, truncation handling, telemetry and error reduction are deliberately
 * IN HERE and not per adapter: GOO-425 is the record of what three parallel
 * implementations of exactly these did (drifted, silently).
 */
export function createHttpLlmPort(cfg: AdapterConfig): LlmPort {
  function headers(): Record<string, string> {
    const key = cfg.apiKey();
    if (key === "") {
      // Permanent, not transient: retrying an unconfigured adapter cannot succeed,
      // and the fail-closed config convention means an empty key rejects rather
      // than opening an unauthenticated hole.
      throw new Error(`${cfg.label} selected but its API key is not configured`);
    }
    return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  }

  /** fetch() network/DNS/TLS failures become TransientLlmError so withRetry backs off. */
  async function portFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransientLlmError(`${cfg.label} network error: ${msg}`);
    }
  }

  /** Single chat/completions HTTP call; records telemetry; does not interpret truncation. */
  async function chatCompletion(
    opts: ChatOptions,
    maxTokens: number,
  ): Promise<{
    text: string | undefined;
    finishReason: string | undefined;
    reasoningTokens: number | null;
    provider: string | undefined;
  }> {
    const startedAt = Date.now();
    const res = await portFetch(`${cfg.baseUrl()}/chat/completions`, {
      method: "POST",
      headers: headers(),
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
        ...cfg.reasoningPayload(opts.reasoning),
        ...cfg.privacyPayload,
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      throw new TransientLlmError(`${cfg.label} ${res.status}`);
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
      const msg = `${cfg.label} chat ${res.status}: ${gatewayErrorDetail(body)}`;
      throw permanent ? new Error(msg) : new TransientLlmError(msg);
    }
    // Response.json() is JSON.parse(await this.text()) in undici, so a malformed 200 throws a
    // SyntaxError carrying a window of the body — and this body is model output derived from the
    // journal. Same reduction as the error paths above; transient because a truncated response
    // is worth one retry.
    let data: ChatResponse;
    try {
      data = (await res.json()) as ChatResponse;
    } catch {
      throw new TransientLlmError(`${cfg.label} chat ${res.status}: malformed response body`);
    }
    const choice = data.choices?.[0];
    const provider = servingProviderFromResponse(data);
    // Record telemetry BEFORE callers decide truncation/empty are failures: those
    // cost real tokens too, and skipping the llm_calls row for exactly the failure
    // modes we want to trend would hide them. Best-effort, fire-and-forget.
    void recordLlmCall(
      buildLlmCallRow(opts.model, Date.now() - startedAt, data.usage, provider, llmContext.getStore()),
    );
    return {
      text: choice?.message?.content,
      finishReason: choice?.finish_reason,
      reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? null,
      provider,
    };
  }

  /** One chat completion against the adapter's provider; returns the message content string. */
  async function chat(opts: ChatOptions): Promise<string> {
    return withRetry(async () => {
      const baseBudget = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
      let result = await chatCompletion(opts, baseBudget);

      // Escalating budget bump on truncation (GOO-421 / SERVER-B, widened by GOO-680 /
      // SERVER-G). DeepSeek-V4-pro may still reason even after effort:none depending on
      // provider mapping, so a larger budget is often enough for reasoning+JSON without
      // failing the stage.
      //
      // This doubles until TRUNCATION_RETRY_CAP rather than bumping once. A single bump
      // left half the allowed headroom unused for exactly the stage that needed it:
      // analyze asks for 4096, so it gave up at 8192 while the cap permitted 16384, and
      // SERVER-G is that give-up surfacing as a failed pipeline run. The cap still bounds
      // the climb, and each step is a doubling, so a stage starting at the default reaches
      // it in two extra calls at most.
      //
      // The loop exits when the budget stops growing, which also covers a stage that asks
      // for the cap outright: there is nowhere to climb, so it must not spend a retry.
      let budget = baseBudget;
      while (result.finishReason === "length") {
        const bumped = Math.min(budget * 2, TRUNCATION_RETRY_CAP);
        if (bumped <= budget) break;
        budget = bumped;
        result = await chatCompletion(opts, budget);
      }

      if (result.finishReason === "length") {
        // Name the budget actually reached and what ate it. Without these three numbers the
        // 2026-09-23 incident (entry 50b634f4) needed an llm_calls dig to tell "the answer is
        // genuinely longer than the cap" from "the provider ignored effort:none and spent the
        // cap thinking" — opposite fixes, identical message. reasoning_tokens ≈ budget on a
        // call that asked for suppression is the incident signal (observability.ts).
        // Counts and a provider slug only: this string lands in pipeline_jobs.error, so
        // nothing derived from the journal may enter it. The user sees the second argument
        // instead — see LlmTruncationError.
        const spentReasoning =
          result.reasoningTokens === null ? "unknown" : String(result.reasoningTokens);
        throw new LlmTruncationError(
          `${cfg.label} response truncated (finish_reason=length) for ${opts.model} ` +
            `at max_tokens=${budget} via ${result.provider ?? "unknown provider"} ` +
            `(reasoning_tokens=${spentReasoning}) — increase max_tokens (or disable reasoning)`,
          // Shown to the person who recorded the entry, whose only control is "Try again".
          // Says what happened to their entry and that retrying is worth a go, and nothing
          // about models or token budgets, which they cannot act on.
          "This one was too much for the analysis to finish in one pass. Your recording is safe — try again.",
        );
      }
      if (typeof result.text !== "string" || result.text.length === 0) {
        throw new TransientLlmError(`${cfg.label} returned empty content`);
      }
      return result.text;
    });
  }

  /** One embedding vector for `text`. */
  async function embed(text: string): Promise<number[]> {
    return withRetry(async () => {
      const res = await portFetch(`${cfg.baseUrl()}/embeddings`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          model: cfg.embeddingModel(),
          input: text,
          // Same ZDR posture as chat: this path carries cleanedTranscript ?? transcript
          // (the entire entry, verbatim) on embedStage — the most sensitive payload in
          // the pipeline.
          ...cfg.privacyPayload,
        }),
      });
      if (res.status === 429 || res.status >= 500) {
        throw new TransientLlmError(`${cfg.label} embed ${res.status}`);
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
        const msg = `${cfg.label} embed ${res.status}: ${gatewayErrorDetail(body)}`;
        // The status and the gateway's error code ride on a permanent error so embedStage can
        // tell an over-long input (400, context_length_exceeded) from every other rejection
        // (GOO-620). A number and a whitelisted identifier, never body text: the reduction above
        // is what keeps the entry out of pipeline_jobs.error.
        const code = gatewayErrorCode(body);
        throw permanent
          ? Object.assign(new Error(msg), { status: res.status, ...(code === undefined ? {} : { code }) })
          : new TransientLlmError(msg);
      }
      // Same guard as chat(): a malformed 200 would otherwise throw a SyntaxError quoting the body.
      let data: { data?: { embedding?: number[] }[] };
      try {
        data = (await res.json()) as { data?: { embedding?: number[] }[] };
      } catch {
        throw new TransientLlmError(`${cfg.label} embed ${res.status}: malformed response body`);
      }
      const vector = data.data?.[0]?.embedding;
      if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error(`${cfg.label} returned an empty embedding`);
      }
      return vector;
    });
  }

  return { chat, embed };
}
