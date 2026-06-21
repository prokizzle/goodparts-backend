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
import type { Stage, StageContext } from "./stages/types.ts";

// Core (synchronous) stages. detect-persons, summarize-persons, and
// map-relationships are still to be ported; the post-enrichment stages
// (forecast / memory / embed / connections) run off the post_enrichment queue.
export const ENTRY_STAGES: Stage[] = [cleanupStage, analyzeStage];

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
      await stage.run(ctx);
    }

    await updateEntry(entryId, { status: "enriched" });
    await completeJob(entryId);
    await incrementTrial(userId); // count the successful entry toward the trial
    await enqueue(config.queues.postEnrichment, { entry_id: entryId, user_id: userId });
    return { status: "done" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await updateEntry(entryId, { status: "failed", analysis_error: message });
    await failJob(entryId, message);
    return { status: "failed", error: message };
  }
}
