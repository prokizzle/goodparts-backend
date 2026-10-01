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
      /** Present only when a model reasons; the reasoning canary below watches for it. */
      reasoning_content?: string;
      reasoning?: string;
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
};

/**
 * One OpenAI-compatible LlmPort over fetch, parameterized by AdapterConfig.
 * Retry, truncation handling, telemetry and error reduction are deliberately
 * IN HERE and not per adapter: GOO-425 is the record of what three parallel
 * implementations of exactly these did (drifted, silently).
 */
/**
 * Report to Sentry without importing @sentry/node into every module that imports the LLM
 * facade: the SDK is loaded on the first alert only (sentry.ts is a no-op when disabled).
 */
function report(...args: Parameters<typeof import("../sentry.ts").captureError>): void {
  void import("../sentry.ts")
    .then(({ captureError }) => captureError(...args))
    .catch(() => {
      /* reporting must never throw into the worker */
    });
}

export function createHttpLlmPort(cfg: AdapterConfig): LlmPort {
  /** The truncation ladder's ceiling for `model`: the engine cap or the model's own, if lower. */
  function truncationCap(model: string): number {
    const own = cfg.maxOutputTokens?.(model);
    return own === undefined ? TRUNCATION_RETRY_CAP : Math.min(TRUNCATION_RETRY_CAP, own);
  }

  async function headers(url: string, body: string): Promise<Record<string, string>> {
    if (cfg.signedHeaders) return cfg.signedHeaders({ url, body });
    const key = cfg.apiKey();
    if (key === "") {
      // Permanent, not transient: retrying an unconfigured adapter cannot succeed,
      // and the fail-closed config convention means an empty key rejects rather
      // than opening an unauthenticated hole.
      throw new Error(`${cfg.label} selected but its API key is not configured`);
    }
    return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  }

  /**
   * POST `body` to `url` with the adapter's auth; the body string is what gets signed and sent.
   * An adapter with refreshStaleCredentials gets one re-signed resend when a rejection says
   * its credentials were stale (GOO-888); the gateway has no such hook and takes the first path.
   */
  async function post(url: string, body: string): Promise<Response> {
    const send = async () => portFetch(url, { method: "POST", headers: await headers(url, body), body });
    const res = await send();
    if (res.ok || !cfg.refreshStaleCredentials) return res;
    // Read a copy: when the credentials are fine, `failure` still needs the original body.
    const text = await res.clone().text().catch(() => "");
    if (!cfg.refreshStaleCredentials(res.status, res.headers, text)) return res;
    await res.body?.cancel().catch(() => {});
    return send();
  }

  /**
   * A non-2xx response as the error to throw. The adapter's classifier, when it has one,
   * decides transient vs permanent and supplies the (identifier-only) detail; otherwise the
   * gateway rules apply. An `alert` from the classifier also pages through Sentry: it marks
   * a configuration break, not a bad request.
   */
  async function failure(
    kind: "chat" | "embed",
    model: string,
    res: Response,
  ): Promise<Error> {
    const body = await res.text().catch(() => "");
    if (cfg.classifyFailure) {
      const c = cfg.classifyFailure(res.status, res.headers, body);
      const msg = `${cfg.label} ${kind} ${res.status}: ${c.detail}`;
      if (c.alert) {
        report(new Error(`${c.alert} (${model})`), { provider: cfg.provider, model, kind }, "fatal", [
          "llm-provider-alert",
          cfg.label,
          c.code ?? "alert",
        ]);
      }
      return c.transient
        ? new TransientLlmError(msg)
        : Object.assign(new Error(msg), { status: res.status, ...(c.code === undefined ? {} : { code: c.code }) });
    }
    if (res.status === 429 || res.status >= 500) {
      // Message shapes as before GOO-872: "AI Gateway 503", "AI Gateway embed 503".
      return new TransientLlmError(kind === "chat" ? `${cfg.label} ${res.status}` : `${cfg.label} embed ${res.status}`);
    }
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
    const msg = `${cfg.label} ${kind} ${res.status}: ${gatewayErrorDetail(body)}`;
    if (kind === "chat") return permanent ? new Error(msg) : new TransientLlmError(msg);
    // The status and the gateway's error code ride on a permanent embed error so embedStage
    // can tell an over-long input (400, context_length_exceeded) from every other rejection
    // (GOO-620). A number and a whitelisted identifier, never body text: the reduction above
    // is what keeps the entry out of pipeline_jobs.error.
    const code = gatewayErrorCode(body);
    return permanent
      ? Object.assign(new Error(msg), { status: res.status, ...(code === undefined ? {} : { code }) })
      : new TransientLlmError(msg);
  }

  /**
   * Reasoning canary (GOO-872). The Bedrock lineup is non-reasoning by default and is sent no
   * reasoning field, so reasoning tokens (or reasoning text) on a call that did not ask for
   * them mean a model changed under us: the 2026-08-14 and 2026-09-23 truncation incidents
   * started exactly like this. Warn, page at warning level, and carry on: the answer is still
   * usable, and the truncation ladder covers the budget.
   */
  function reasoningCanary(opts: ChatOptions, data: ChatResponse): void {
    if (!cfg.provider || opts.reasoning) return;
    const tokens = data.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
    const message = data.choices?.[0]?.message;
    const text = message?.reasoning_content ?? message?.reasoning;
    if (tokens <= 0 && !(typeof text === "string" && text.length > 0)) return;
    const stage = llmContext.getStore()?.stage ?? "unknown";
    console.warn(
      JSON.stringify({
        severity: "WARNING",
        message: "unrequested reasoning on a non-reasoning call",
        provider: cfg.provider,
        model: opts.model,
        stage,
        reasoning_tokens: tokens,
      }),
    );
    report(
      new Error(`${cfg.label} returned reasoning on a non-reasoning call (${opts.model})`),
      { provider: cfg.provider, model: opts.model, stage },
      "warning",
      ["llm-reasoning-canary", cfg.label, opts.model],
    );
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
    // JSON mode only where the adapter has verified the endpoint honors it (Bedrock, GOO-872).
    // The gateway omits response_format — it returns 400 invalid_request_error on that param
    // for deepseek/* (GOO-420) — and every stage still asks for JSON in the prompt and parses
    // with extractJsonObject, which stays the fallback under JSON mode too.
    const jsonMode = opts.json === true && (cfg.jsonMode?.(opts.model) ?? false);
    const res = await post(
      `${cfg.baseUrl()}/chat/completions`,
      JSON.stringify({
        model: opts.model,
        messages: [
          { role: "system", content: opts.system },
          { role: "user", content: opts.user },
        ],
        temperature: opts.temperature ?? 0.3,
        max_tokens: maxTokens,
        ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
        // Gateway: reasoning off (effort:none) so the whole budget goes to content.
        // Bedrock: {} — no reasoning field at all (bedrock.ts).
        ...cfg.reasoningPayload(opts.reasoning),
        ...cfg.privacyPayload,
      }),
    );
    cfg.logCall?.({ kind: "chat", model: opts.model, status: res.status, latencyMs: Date.now() - startedAt, headers: res.headers });
    if (!res.ok) throw await failure("chat", opts.model, res);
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
    // A single-host adapter names itself; the gateway reports which host it routed to.
    const provider = cfg.provider ?? servingProviderFromResponse(data);
    // Bedrock: record the model id the response says served the call, and price it from the
    // adapter's table (Bedrock returns no cost). The gateway's row is unchanged.
    const recordedModel = cfg.provider ? (data.model ?? opts.model) : opts.model;
    const usage: LlmUsage | undefined =
      cfg.costUsd && data.usage
        ? {
            ...data.usage,
            cost:
              cfg.costUsd(recordedModel, data.usage.prompt_tokens ?? 0, data.usage.completion_tokens ?? 0) ??
              undefined,
          }
        : data.usage;
    // Record telemetry BEFORE callers decide truncation/empty are failures: those
    // cost real tokens too, and skipping the llm_calls row for exactly the failure
    // modes we want to trend would hide them. Best-effort, fire-and-forget.
    void recordLlmCall(
      buildLlmCallRow(recordedModel, Date.now() - startedAt, usage, provider, llmContext.getStore()),
    );
    reasoningCanary(opts, data);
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
      // Never ask a model for more than it can produce (Bedrock: DeepSeek V3.2 and Qwen3 Next
      // stop at 8K); the ladder below climbs to the same ceiling.
      const cap = truncationCap(opts.model);
      const baseBudget = Math.min(opts.maxTokens ?? DEFAULT_MAX_TOKENS, cap);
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
        const bumped = Math.min(budget * 2, cap);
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

  /**
   * The llm_calls row for one custom (Bedrock Titan) embedding call (GOO-888): input tokens
   * only, priced from the adapter's table. Unknown tokens leave the cost null rather than a
   * misleading zero. Best-effort, fire-and-forget, like chat's row.
   */
  function recordEmbedCall(inputTokens: number | undefined, latencyMs: number): void {
    const model = cfg.embeddingModel();
    const cost = inputTokens === undefined ? null : (cfg.costUsd?.(model, inputTokens, 0) ?? null);
    const usage: LlmUsage | undefined =
      inputTokens === undefined
        ? undefined
        : { prompt_tokens: inputTokens, total_tokens: inputTokens, ...(cost === null ? {} : { cost }) };
    void recordLlmCall(buildLlmCallRow(model, latencyMs, usage, cfg.provider, llmContext.getStore()));
  }

  /** One embedding vector for `text`. */
  async function embed(text: string): Promise<number[]> {
    return withRetry(async () => {
      const startedAt = Date.now();
      // Bedrock's Titan is an InvokeModel call with its own body; the gateway's is the
      // OpenAI-compatible request below. Either way the body carries
      // `cleanedTranscript ?? transcript` (the entire entry, verbatim) on embedStage — the
      // most sensitive payload in the pipeline — so the gateway body spreads the ZDR payload
      // exactly as chat does, and errors are reduced exactly as chat's are.
      const custom = cfg.embedRequest?.(text);
      const request = custom ?? {
        url: `${cfg.baseUrl()}/embeddings`,
        body: JSON.stringify({
          model: cfg.embeddingModel(),
          input: text,
          ...cfg.privacyPayload,
        }),
      };
      const res = await post(request.url, request.body);
      cfg.logCall?.({ kind: "embed", model: cfg.embeddingModel(), status: res.status, latencyMs: Date.now() - startedAt, headers: res.headers });
      if (!res.ok) throw await failure("embed", cfg.embeddingModel(), res);
      // Same guard as chat(): a malformed 200 would otherwise throw a SyntaxError quoting the body.
      let parsed: unknown;
      try {
        parsed = await res.json();
      } catch {
        throw new TransientLlmError(`${cfg.label} embed ${res.status}: malformed response body`);
      }
      if (custom) {
        // Billed whether or not the vector then passes parse(), so the row goes first.
        recordEmbedCall(custom.inputTokens?.(parsed), Date.now() - startedAt);
        return custom.parse(parsed);
      }
      const data = parsed as { data?: { embedding?: number[] }[] };
      const vector = data.data?.[0]?.embedding;
      if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error(`${cfg.label} returned an empty embedding`);
      }
      return vector;
    });
  }

  return { chat, embed };
}
