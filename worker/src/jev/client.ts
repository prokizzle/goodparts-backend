/**
 * The typed Jev client (GOO-973, GOO-957 part 2): one call asks the pinned jev-1.13.0 contract
 * whether two journal people are the same person, an alias, and whether to merge them, and maps
 * the answer onto JevAnswer's fields.
 *
 * NOT WIRED IN. Nothing in the pipeline imports this (jev-boundary.test.ts holds that), the flag
 * defaults off, and any live call is blocked by GOO-997: this sends journal-derived names and
 * relationships to a vendor without a DPA or a disclosure yet.
 *
 * Lives outside llm/ on purpose: llm/ is the worker's one model route (Bedrock, GOO-887) and the
 * gateway privacy contract holds it to that. Jev is not an OpenAI-compatible adapter.
 *
 * Guardrails:
 * - Config (flag, key, base URL) is read only here, per call, through the injected env getter.
 * - The price is checked before the request leaves, so no Jev call can write an unpriced row.
 * - Every attempt that gets an HTTP response writes one llm_calls row through recordLlmCall,
 *   before the status or the body is interpreted: failures cost money too.
 * - Each attempt is bounded by JEV_TIMEOUT_MS (request and body); a timeout is transient.
 * - Errors are fixed text. Neither a response body (it answers about journal people) nor the
 *   key ever reaches a message.
 */
import { TransientLlmError, withRetry } from "../llm/shared.ts";
import { buildLlmCallRow, llmContext, recordLlmCall, type LlmCallContext, type LlmCallRow } from "../observability.ts";
import { JevConfigError, jevConfigFrom, type JevEnv } from "./config.ts";
import { JEV_MODEL, JevContractError, buildJevRequest, parseJevResponse, type JevPair, type JevVerdict } from "./contract.ts";
import { JEV_PRICES, jevCallCostUsd, type JevPrice, type JevPriceTable } from "./pricing.ts";

export { JevConfigError };

/** GOO-957 measures Jev's cost as sum(cost_usd) over this stage, the one Jev would front. */
export const JEV_STAGE = "detecting_person_duplicates";
export const JEV_PROVIDER = "jev";
/** ASSUMED endpoint path for the pinned contract; confirm against the vendor reference (GOO-997). */
export const JEV_DECIDE_PATH = "/v1/decide";
/**
 * Per-attempt bound on the request and its body, so a stalled endpoint cannot hang the caller.
 * The worker's other outbound fetches are bounded the same way (llm/aws-credentials.ts).
 */
export const JEV_TIMEOUT_MS = 30_000;

export interface JevDeps {
  /** Read on each call, never at import. */
  env: () => JevEnv;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  record: (row: LlmCallRow) => Promise<void>;
  prices: JevPriceTable;
}

const DEFAULT_DEPS: JevDeps = {
  env: () => process.env,
  fetch: (url, init) => fetch(url, init),
  record: recordLlmCall,
  prices: JEV_PRICES,
};

export interface AskJevOptions {
  /** Overlays the ambient llmContext; the stage is always JEV_STAGE. */
  context?: Omit<LlmCallContext, "stage">;
  deps?: Partial<JevDeps>;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Token counts from the (assumed) optional `usage` block; anything malformed counts as absent. */
function usageOf(body: unknown): { input: number | null; output: number | null } {
  const usage = typeof body === "object" && body !== null ? (body as { usage?: unknown }).usage : undefined;
  if (typeof usage !== "object" || usage === null) return { input: null, output: null };
  const { input_tokens: input, output_tokens: output } = usage as Record<string, unknown>;
  return { input: isCount(input) ? input : null, output: isCount(output) ? output : null };
}

function callRow(price: JevPrice, body: unknown, latencyMs: number, context: AskJevOptions["context"]): LlmCallRow {
  const { input, output } = usageOf(body);
  const total = input !== null && output !== null ? input + output : undefined;
  const usage = {
    prompt_tokens: input ?? undefined,
    completion_tokens: output ?? undefined,
    total_tokens: total,
    // Unknown counts under a token rate leave cost undefined, so cost_usd is null, not 0.
    cost: jevCallCostUsd(price, input, output) ?? undefined,
  };
  const ctx: LlmCallContext = { ...llmContext.getStore(), ...context, stage: JEV_STAGE };
  return buildLlmCallRow(JEV_MODEL, latencyMs, usage, JEV_PROVIDER, ctx);
}

/** One attempt's deadline: aborts the request and rejects `expired` after JEV_TIMEOUT_MS. */
interface Deadline {
  signal: AbortSignal;
  expired: Promise<never>;
  clear: () => void;
}

function startDeadline(): Deadline {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TransientLlmError("jev timeout"));
    }, JEV_TIMEOUT_MS);
  });
  // Observed by the races below; this keeps an unraced expiry from being reported as unhandled.
  expired.catch(() => {});
  return { signal: controller.signal, expired, clear: () => clearTimeout(timer) };
}

async function post(deps: JevDeps, url: string, init: RequestInit, deadline: Deadline): Promise<Response> {
  try {
    return await Promise.race([deps.fetch(url, { ...init, signal: deadline.signal }), deadline.expired]);
  } catch (err) {
    if (err instanceof TransientLlmError || deadline.signal.aborted) throw new TransientLlmError("jev timeout");
    // The error text of a failed fetch is not ours to forward; the status is all we keep.
    throw new TransientLlmError("jev network error");
  }
}

/** The body did not arrive before the deadline. */
const BODY_TIMED_OUT = Symbol("jev body timed out");
/** The body failed to read after the headers (a reset or truncated stream), not a parse error. */
const BODY_READ_FAILED = Symbol("jev body read failed");

/**
 * The parsed body; undefined only when it arrived whole but is not JSON (a SyntaxError), which is
 * a contract break. A deadline or a failed read is transport trouble and retried.
 */
async function readJson(res: Response, deadline: Deadline): Promise<unknown> {
  try {
    return await Promise.race([res.json() as Promise<unknown>, deadline.expired]);
  } catch (err) {
    if (err instanceof TransientLlmError) return BODY_TIMED_OUT;
    return err instanceof SyntaxError ? undefined : BODY_READ_FAILED;
  }
}

/**
 * Ask Jev about one pair. Returns null when the flag is off (no request, no row). Throws
 * JevConfigError when the flag is on but the config or the price is missing, and
 * JevContractError when a response breaks the pinned contract.
 */
export async function askJev(pair: JevPair, options: AskJevOptions = {}): Promise<JevVerdict | null> {
  const deps: JevDeps = { ...DEFAULT_DEPS, ...options.deps };
  const config = jevConfigFrom(deps.env());
  if (!config.enabled) return null;
  const price = deps.prices[JEV_MODEL];
  if (!price) throw new JevConfigError(`no price pinned for ${JEV_MODEL}: refusing an unpriced Jev call`);
  const init: RequestInit = {
    method: "POST",
    headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(buildJevRequest(pair)),
  };
  return withRetry(async () => {
    // A fresh deadline, and so a fresh signal, for every attempt.
    const deadline = startDeadline();
    try {
      const startedAt = Date.now();
      const res = await post(deps, `${config.baseUrl}${JEV_DECIDE_PATH}`, init, deadline);
      const body = await readJson(res, deadline);
      // Best-effort and fire-and-forget, as http-port.ts records Bedrock calls.
      void deps.record(callRow(price, body, Date.now() - startedAt, options.context));
      if (body === BODY_TIMED_OUT) throw new TransientLlmError("jev timeout");
      if (body === BODY_READ_FAILED) throw new TransientLlmError("jev body read failed");
      if (res.status === 429 || res.status >= 500) throw new TransientLlmError(`jev ${res.status}`);
      if (!res.ok) throw new Error(`jev ${res.status}: request refused`);
      if (body === undefined) throw new JevContractError("response body is not JSON");
      return parseJevResponse(body);
    } finally {
      deadline.clear();
    }
  });
}
