import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "./db.ts";

/** Ambient context for an LLM call, set by the pipeline runner around each stage
 * so chat() can attribute token usage + cost without every call site threading it. */
export interface LlmCallContext {
  stage: string;
  entryId?: string;
  userId?: string;
}

export const llmContext = new AsyncLocalStorage<LlmCallContext>();

/** Token/cost usage as returned by the AI Gateway's OpenAI-compatible surface
 * (`cost` is present only when the response carries it). */
export interface LlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  /** Gateway breakdown; reasoning_tokens > 0 on a suppressed call means the
   * serving provider ignored reasoning effort:"none" (GOO-453, the 2026-08-14
   * incident signal). May carry reasoning_tokens_estimated alongside. */
  completion_tokens_details?: { reasoning_tokens?: number };
}

export interface LlmCallRow {
  stage: string;
  model: string;
  provider: string | null;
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
  provider: string | undefined,
  ctx: LlmCallContext | undefined,
): LlmCallRow {
  return {
    stage: ctx?.stage ?? "unknown",
    model,
    provider: provider ?? null,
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
 * pipeline, so any failure (missing table, DB blip) is logged and swallowed. */
export async function recordLlmCall(row: LlmCallRow): Promise<void> {
  try {
    await sql`
      insert into public.llm_calls
        (stage, model, provider, entry_id, user_id, prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cost_usd, latency_ms)
      values
        (${row.stage}, ${row.model}, ${row.provider}, ${row.entry_id}, ${row.user_id},
         ${row.prompt_tokens}, ${row.completion_tokens}, ${row.total_tokens}, ${row.reasoning_tokens}, ${row.cost_usd}, ${row.latency_ms})
    `;
  } catch (e) {
    console.warn(
      `recordLlmCall failed (non-fatal) stage=${row.stage} model=${row.model} entry=${row.entry_id ?? "-"}`,
      e,
    );
  }
}
