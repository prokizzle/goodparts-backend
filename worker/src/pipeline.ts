import { config } from "./config.ts";
import {
  claimJob,
  completeJob,
  enqueue,
  failJob,
  getEntry,
  incrementTrial,
  setJobStage,
  updateEntry,
} from "./db.ts";
import { cleanupStage } from "./stages/cleanup.ts";
import { analyzeStage } from "./stages/analyze.ts";
import { detectPersonsStage } from "./stages/detect-persons.ts";
import { summarizePersonsStage } from "./stages/summarize-persons.ts";
import { mapRelationshipsStage } from "./stages/map-relationships.ts";
import { forecastStage } from "./stages/forecast.ts";
import { synthesizeMemoryStage } from "./stages/synthesize-memory.ts";
import { embedStage } from "./stages/embed.ts";
import { suggestPromptsStage } from "./stages/suggest-prompts.ts";
import { summarizePartsStage } from "./stages/summarize-parts.ts";
import { detectDuplicatesStage } from "./stages/detect-duplicates.ts";
import { detectPersonDuplicatesStage } from "./stages/detect-person-duplicates.ts";
import { detectRenameCandidatesStage } from "./stages/detect-rename-candidates.ts";
import { captureError } from "./sentry.ts";
import type { Stage, StageContext } from "./stages/types.ts";
import { llmContext } from "./observability.ts";

// Core (synchronous) stages — run before the entry is marked enriched.
export const ENTRY_STAGES: Stage[] = [
  cleanupStage,
  analyzeStage,
  detectPersonsStage,
  summarizePersonsStage,
  mapRelationshipsStage,
];

// Post-enrichment stages — run off the post_enrichment queue, fire-and-forget,
// each non-fatal (a failure here does not fail the already-enriched entry).
export const POST_ENRICHMENT_STAGES: Stage[] = [
  forecastStage,
  summarizePartsStage,
  synthesizeMemoryStage,
  embedStage,
  suggestPromptsStage,
  detectDuplicatesStage,
  detectPersonDuplicatesStage,
  detectRenameCandidatesStage,
];

export interface ProcessResult {
  status: "done" | "skipped" | "failed";
  error?: string;
}

/**
 * Process one entry through the pipeline. Idempotent: a stale redelivery of an
 * already-finished job is skipped. Failures are recorded on the entry + job and
 * are terminal (the caller archives the message).
 */
export async function processEntry(
  entryId: string,
  userId: string,
  stages: Stage[] = ENTRY_STAGES,
): Promise<ProcessResult> {
  const claim = await claimJob(entryId);
  if (!claim) return { status: "skipped" }; // already done

  const entry = await getEntry(entryId);
  if (!entry) return { status: "skipped" }; // entry deleted

  const ctx: StageContext = {
    entryId,
    userId,
    transcript: entry.transcript,
    cleanedTranscript: entry.cleaned_transcript,
  };

  try {
    for (const stage of stages) {
      await setJobStage(entryId, stage.name);
      await updateEntry(entryId, { status: stage.name });
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId },
        () => stage.run(ctx),
      );
    }

    await updateEntry(entryId, { status: "enriched" });
    await completeJob(entryId);
    await incrementTrial(userId); // count the successful entry toward the trial
    await enqueue(config.queues.postEnrichment, { entry_id: entryId, user_id: userId });
    return { status: "done" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Report before we only leave a trace in entries.analysis_error — this is the
    // path that produced the invisible "empty content" / truncated-JSON failures.
    captureError(err, { flow: "processEntry", entryId, userId });
    await updateEntry(entryId, { status: "failed", analysis_error: message });
    await failJob(entryId, message);
    return { status: "failed", error: message };
  }
}

/**
 * Run the post-enrichment stages for an already-enriched entry. Each stage is
 * non-fatal: a failure is logged but does not affect the entry's enriched state
 * (the user already has their analysis).
 */
export async function processPostEnrichment(
  entryId: string,
  userId: string,
  stages: Stage[] = POST_ENRICHMENT_STAGES,
): Promise<ProcessResult> {
  const entry = await getEntry(entryId);
  if (!entry) return { status: "skipped" };

  const ctx: StageContext = {
    entryId,
    userId,
    transcript: entry.transcript,
    cleanedTranscript: entry.cleaned_transcript,
  };

  for (const stage of stages) {
    try {
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId },
        () => stage.run(ctx),
      );
    } catch (err) {
      console.warn(`post-enrichment stage ${stage.name} failed (non-fatal)`, entryId, err);
      captureError(err, { flow: "postEnrichment", stage: stage.name, entryId, userId });
    }
  }
  return { status: "done" };
}
