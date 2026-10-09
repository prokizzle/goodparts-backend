import type { AnalysisErrorCode } from "./analysis-error.ts";

/** Strip trailing "(ROLE)" suffixes the model sometimes appends to a part name. */
const ROLES = ["PROTECTOR", "EXILE", "FIREFIGHTER", "MANAGER", "SELF", "UNKNOWN"];

export function stripRoleSuffix(name: string): string {
  let cleaned = name;
  for (let i = 0; i < 10; i++) {
    const before = cleaned;
    for (const role of ROLES) {
      cleaned = cleaned.replace(new RegExp(`\\s*\\(${role}\\)\\s*`, "gi"), "");
    }
    if (cleaned === before) break;
  }
  return cleaned.trim();
}

/** Lowercase + non-alphanumeric → underscore. Returns "" for non-canonicalizable names. */
export function canonicalize(name: string): string {
  return stripRoleSuffix(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Run `fn` over `items` with at most `limit` in flight; results index-aligned to input.
 *  A `limit` of 0, a negative number, or `NaN` collapses to a single worker (sequential),
 *  so it never schedules zero workers (uninitialized slots) or throws on a negative/NaN
 *  array length. `Infinity` means "one worker per item" (capped at `items.length`). */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  if (items.length === 0) return results;
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  }
  // NaN → 1 (Math.min/Math.max propagate NaN, which would zero the pool); Infinity stays,
  // then Math.min caps it at items.length.
  const safeLimit = Number.isNaN(limit) ? 1 : limit;
  const poolSize = Math.max(1, Math.min(safeLimit, items.length));
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
  return results;
}

/** Coerce an LLM-reported confidence to a finite value in [0,1]. Non-numbers, NaN, and
 *  ±Infinity → 0 (so a NaN never slips past a `< threshold` check, which NaN comparisons
 *  make false, and JSON.stringify never emits a bare `null` for a non-finite number). */
export function clampConfidence(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : 0;
}

/**
 * The `entries.analysis_error_code` value written by `reconcile_stuck_transcriptions`
 * when it gives up on a transcription.
 *
 * This is a machine code precisely so that it is NOT the sentence the user reads.
 * Until GOO-430 the worker matched `analysis_error` — 'Transcription timed out. Please
 * try again.' — byte-for-byte, which made a copy edit in a migration silently stop late
 * AssemblyAI webhooks from recovering their transcript: no row matched, so nothing was
 * updated and nothing was logged. The sentence still exists, in the migration, and its
 * one authority is now backend/supabase/manifests/analysis-error-codes.json (GOO-1039),
 * which backend/scripts/analysis-error-codes.test.mjs holds the migration to. Do not match
 * on it here.
 */
export const TRANSCRIPTION_TIMEOUT_CODE = "transcription_timeout" satisfies AnalysisErrorCode;

/** Minimal entry shape for transcription webhook eligibility checks. */
export interface TranscriptionCompletableEntry {
  transcript: string | null;
  status: string;
  transcript_provider_id: string | null;
  analysis_error_code: string | null;
  /** GOO-1040: set while a single-entry delete is under way. Absent reads as null. */
  deleting_at?: Date | string | null;
}

/** Whether a completed AssemblyAI webhook should apply to this entry row. */
export function canCompleteTranscription(
  entry: TranscriptionCompletableEntry,
  transcriptId: string,
): boolean {
  if (entry.transcript !== null) return false;
  // GOO-1040: a begun single-entry delete freezes the status; the delivery is stale, and the
  // webhook acks it and erases the provider copy rather than fetching words it cannot store.
  if (entry.deleting_at != null) return false;
  if (entry.transcript_provider_id !== transcriptId) return false;
  if (entry.status === "transcribing") return true;
  return entry.status === "failed" && entry.analysis_error_code === TRANSCRIPTION_TIMEOUT_CODE;
}

/**
 * Whether a string is a canonical UUID, used to reject ids that could never name a row
 * BEFORE they reach a query.
 *
 * `entries.id` and `pipeline_jobs.entry_id` are `uuid`, so Postgres raises 22P02
 * (invalid_text_representation) on any non-UUID input. Both places that accept an
 * externally-supplied entry id treat a thrown query as retryable, which turns a
 * permanently malformed id into an infinite retry loop:
 *   - the drain loops (worker.ts) leave the pgmq message unretired for redelivery;
 *   - the AssemblyAI webhook (index.ts) answers 500, and AssemblyAI retries 5xx.
 * Neither input can ever become valid, so both must fail fast instead.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/**
 * Token budget for a `{"results":[…]}` reply carrying at most `maxItems` objects.
 *
 * The three duplicate/rename stages each cap how many items they send the model
 * (`MAX_PAIRS_TO_ANALYZE` / `MAX_CANDIDATES`, all 20) and then asked for a fixed
 * `maxTokens: 700`. Those two numbers describe the same thing — how large the
 * reply can get — but nothing connected them, so the budget was simply wrong:
 * each result is roughly
 *
 *   { "pair": 0, "isDuplicate": false, "confidence": 0.12,
 *     "suggestedName": "…", "reason": "one short sentence" }
 *
 * which is ~50 tokens of keys, punctuation, a name and a sentence. Twenty of
 * them is ~1000, so a full batch could never fit in 700: the model was cut off
 * mid-JSON and `chat()` threw "response truncated (finish_reason=length)",
 * failing the stage outright (GOODPARTS-SERVER-B / GOO-351).
 *
 * Deriving the budget from the cap is the fix — raise the cap and the budget
 * follows, instead of the two drifting until a user has enough parts to expose
 * it. Sized with real headroom because the overrun is silent until it isn't:
 * output tokens are only billed when generated, so an over-estimate costs
 * nothing while an under-estimate costs the whole stage.
 */
export const TOKENS_PER_RESULT = 80;
const RESULTS_WRAPPER_TOKENS = 32;

export function resultsListBudget(
  maxItems: number,
  tokensPerResult: number = TOKENS_PER_RESULT,
): number {
  return RESULTS_WRAPPER_TOKENS + Math.max(0, maxItems) * tokensPerResult;
}
