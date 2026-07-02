import { config } from "./config.ts";
import { archiveMessage, failJob, readJobs, readSeedJobs, updateEntry } from "./db.ts";
import { processEntry, processPostEnrichment } from "./pipeline.ts";
import { processSeed } from "./stages/seed-prompts.ts";
import { llmContext } from "./observability.ts";

let stopped = false;
export function stop(): void {
  stopped = true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Drain the entry_pipeline queue (the synchronous LLM stages). */
async function drainEntryPipeline(): Promise<number> {
  const messages = await readJobs(config.queues.entryPipeline);
  for (const m of messages) {
    try {
      if (m.readCt > config.maxAttempts) {
        await updateEntry(m.entryId, {
          status: "failed",
          analysis_error: "Pipeline failed repeatedly. Please try again.",
        });
        await failJob(m.entryId, "max delivery attempts exceeded");
        await archiveMessage(config.queues.entryPipeline, m.msgId);
        console.warn("worker: poison message archived", m.entryId);
        continue;
      }
      const result = await processEntry(m.entryId, m.userId);
      await archiveMessage(config.queues.entryPipeline, m.msgId);
      console.log("worker: entry processed", m.entryId, result.status);
    } catch (err) {
      // Unexpected: leave the message so VT expiry redelivers it.
      console.error("worker: entry processing error (will retry)", m.entryId, err);
    }
  }
  return messages.length;
}

/** Drain the post_enrichment queue (fire-and-forget forecast/memory/embed). */
async function drainPostEnrichment(): Promise<number> {
  const messages = await readJobs(config.queues.postEnrichment);
  for (const m of messages) {
    try {
      await processPostEnrichment(m.entryId, m.userId);
    } catch (err) {
      console.error("worker: post-enrichment error", m.entryId, err);
    }
    // Always archive — post-enrichment is best-effort and must not loop.
    await archiveMessage(config.queues.postEnrichment, m.msgId).catch(() => {});
  }
  return messages.length;
}

/** Drain the seed_prompts queue (user-level onboarding seed, fire-and-forget). */
async function drainSeedPrompts(): Promise<number> {
  const messages = await readSeedJobs(config.queues.seedPrompts);
  for (const m of messages) {
    try {
      if (m.readCt > config.maxAttempts) {
        // Poison message: don't burn another LLM call, just drop it below.
        console.warn("worker: seed poison message archived", m.userId);
      } else {
        // entryId is intentionally absent — seeding is user-level, so llm_calls
        // rows carry a null entry_id (buildLlmCallRow handles the missing field).
        // Stage name is "seeding_prompts" (not the queue name) so cost telemetry
        // is attributed to the stage, matching the other pipeline stages.
        await llmContext.run({ stage: "seeding_prompts", userId: m.userId }, () =>
          processSeed(m.userId, m.firstPart, m.focus),
        );
      }
    } catch (err) {
      console.error("worker: seed-prompts error", m.userId, err);
    }
    // Always archive — seeding is best-effort and must not loop.
    await archiveMessage(config.queues.seedPrompts, m.msgId).catch(() => {});
  }
  return messages.length;
}

export async function runLoop(): Promise<void> {
  console.log(
    "worker: started, polling",
    config.queues.entryPipeline,
    "+",
    config.queues.postEnrichment,
    "+",
    config.queues.seedPrompts,
  );
  while (!stopped) {
    let processed = 0;
    try {
      processed += await drainEntryPipeline();
      processed += await drainPostEnrichment();
      processed += await drainSeedPrompts();
    } catch (err) {
      console.error("worker: poll loop error", err);
    }
    if (processed === 0) await sleep(config.idlePollMs);
  }
  console.log("worker: stopped");
}
