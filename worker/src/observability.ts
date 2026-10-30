import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "./db.ts";
import { entryStillOwned } from "./stages/entry-alive-fence.ts";

/** Ambient context for an LLM call, set by the pipeline runner around each stage
 * so chat() can attribute token usage + cost without every call site threading it. */
export interface LlmCallContext {
  stage: string;
  entryId?: string;
  userId?: string;
  /** Which job made the call (GOO-861): the queue for pipeline work, `admin:<route>` or
   * `script:<name>` for jobs started outside a queue. System jobs carry no user, so without
   * it their rows could not be told apart. */
  origin?: string;
}

export const llmContext = new AsyncLocalStorage<LlmCallContext>();

/** Origin recorded for a call made outside any job context: visible, so a new uncovered path
 * shows up in llm_calls instead of hiding as a null. */
export const UNATTRIBUTED_ORIGIN = "unattributed";
const ORIGIN = /^[a-z0-9_]+(:[a-z0-9_-]+)?$/;

/** Run a job that is not queue work (an admin endpoint, a script) so every model call inside it
 * is attributed to the job. Its name is both stage and origin; there is no user. */
export function runAsJob<T>(origin: string, job: () => Promise<T>): Promise<T> {
  if (!ORIGIN.test(origin)) throw new Error(`llm_calls origin must look like "admin:name": ${origin}`);
  return llmContext.run({ stage: origin, origin }, job);
}

/** Token/cost usage as returned by an OpenAI-compatible surface (`cost` is present only
 * when the response carries it or the adapter prices the call, as Bedrock's does). */
export interface LlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  /** reasoning_tokens > 0 on a call that did not ask for reasoning means a model reasoned
   * unrequested (GOO-453, the 2026-08-14 incident signal; http-port.ts's canary). */
  completion_tokens_details?: { reasoning_tokens?: number };
}

export interface LlmCallRow {
  origin: string;
  stage: string;
  model: string;
  /** GOO-894: the serving provider; llm_calls refuses a row without one. */
  provider: string;
  /** GOO-596: the provider region the call went to; null when the adapter names none (unknown). */
  region: string | null;
  entry_id: string | null;
  user_id: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  /** Null = provider did not report a breakdown; 0 = reported and truly none.
   * The dashboard's suppression warn keys on > 0, so the distinction matters. */
  reasoning_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number;
}

/** Build the llm_calls row from a chat result + the ambient stage context. Pure. */
export function buildLlmCallRow(
  model: string,
  latencyMs: number,
  usage: LlmUsage | undefined,
  provider: string,
  ctx: LlmCallContext | undefined,
  region?: string,
): LlmCallRow {
  return {
    origin: ctx?.origin ?? UNATTRIBUTED_ORIGIN,
    stage: ctx?.stage ?? "unknown",
    model,
    provider,
    region: region ?? null,
    entry_id: ctx?.entryId ?? null,
    user_id: ctx?.userId ?? null,
    prompt_tokens: usage?.prompt_tokens ?? null,
    completion_tokens: usage?.completion_tokens ?? null,
    total_tokens: usage?.total_tokens ?? null,
    reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens ?? null,
    cost_usd: usage?.cost ?? null,
    latency_ms: latencyMs,
  };
}

/** Insert one telemetry row. Best-effort: observability must never break the
 * pipeline, so any failure (missing table, DB blip) is logged and swallowed.
 *
 * A row that names both an entry and a user is per-user GoodParts data, which
 * delete_app_data('goodparts') deletes while the account lives on (GOO-835). No foreign key
 * stops a model call that was already in flight from writing it afterwards, so it is written
 * under the account lock and only while the entry still exists under that user. */
export async function recordLlmCall(row: LlmCallRow): Promise<void> {
  try {
    if (row.entry_id && row.user_id) {
      const { entry_id: entryId, user_id: userId } = row;
      await sql.begin(async (tx) => {
        if (!(await entryStillOwned(tx, entryId, userId))) return;
        await insertLlmCall(tx, row);
      });
      return;
    }
    await insertLlmCall(sql, row);
  } catch (e) {
    console.warn(
      `recordLlmCall failed (non-fatal) stage=${row.stage} model=${row.model} entry=${row.entry_id ?? "-"}`,
      e,
    );
  }
}

async function insertLlmCall(db: any, row: LlmCallRow): Promise<void> {
  await db`
    insert into public.llm_calls
      (origin, stage, model, provider, region, entry_id, user_id, prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cost_usd, latency_ms)
    values
      (${row.origin}, ${row.stage}, ${row.model}, ${row.provider}, ${row.region}, ${row.entry_id}, ${row.user_id},
       ${row.prompt_tokens}, ${row.completion_tokens}, ${row.total_tokens}, ${row.reasoning_tokens}, ${row.cost_usd}, ${row.latency_ms})
  `;
}
