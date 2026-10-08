import { ANALYSIS_ERROR_COPY } from "./analysis-error-codes.ts";
import { LlmTruncationError } from "./llm/shared.ts";

/**
 * Why an entry failed, as one of the manifest's codes (GOO-1039, decision 031 item 4).
 *
 * entries.analysis_error is rendered word for word to the person who recorded the entry, so
 * it holds only a code's fixed copy, never free text. The union comes from the generated
 * module, so a code the manifest (backend/supabase/manifests/analysis-error-codes.json) does
 * not list fails the typecheck wherever it is passed.
 */
export type AnalysisErrorCode = keyof typeof ANALYSIS_ERROR_COPY;

/** The user-facing sentence written beside `code`. Throws on anything outside the manifest. */
export function analysisErrorCopy(code: AnalysisErrorCode): string {
  if (!Object.hasOwn(ANALYSIS_ERROR_COPY, code)) {
    throw new Error(`${String(code)} is not an analysis error code`);
  }
  return ANALYSIS_ERROR_COPY[code];
}

/**
 * The code for an exception that ended processEntry. Chosen by error CLASS, never by matching
 * the message: message matching is the GOO-430 anti-pattern, and the message is operator text
 * that belongs in pipeline_jobs.error only. Splitting analysis_failed further means adding a
 * typed error class and a branch here.
 */
export function analysisErrorCodeFor(err: unknown): AnalysisErrorCode {
  return err instanceof LlmTruncationError ? "analysis_truncated" : "analysis_failed";
}
