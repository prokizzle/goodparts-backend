import { config } from "./config.ts";
import {
  archiveMessage,
  failEntryAndJob,
  failJob,
  getEntryAudio,
  readJobs,
  readSeedJobs,
  updateEntry,
} from "./db.ts";
import { processEntry, processPostEnrichment, processTranscription } from "./pipeline.ts";
import { processSeed } from "./stages/seed-prompts.ts";
import { llmContext } from "./observability.ts";

let stopped = false;
export function stop(): void {
  stopped = true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * pgmq payloads are not schema-validated, and readJobs defaults a missing entry_id to
 * "" (db.ts). entries.id is a uuid, so handing "" — or any non-uuid — to a query
 * raises Postgres 22P02, which the drain loops catch and then leave the message
 * unarchived for redelivery. That retries a permanently malformed message forever.
 * Such a message is poison by definition: no amount of retrying makes it parse.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/** Drain the transcription queue (async AssemblyAI submission for long audio). */
async function drainTranscription(): Promise<number> {
  const messages = await readJobs(config.queues.transcription);
  for (const m of messages) {
    try {
      // Poison by construction: a payload without a usable entry_id can never succeed,
      // and every query below would raise 22P02 and leave the message for redelivery.
      // Archive it instead of retrying forever. Nothing to fail — with no valid id
      // there is no row to mark.
      if (!isUuid(m.entryId)) {
        console.warn("worker: archiving malformed message (no valid entry_id)", m.msgId);
        await archiveMessage(config.queues.transcription, m.msgId);
        continue;
      }
      if (m.readCt > config.maxAttempts) {
        // Repeated redelivery does NOT imply a poison message. A take that was
        // submitted to AssemblyAI successfully still gets redelivered whenever the
        // archive didn't land (archiveMessage threw, or the instance recycled between
        // the submit and the archive), and each redelivery bumps readCt. Failing on
        // count alone would mark a HEALTHY entry failed — one whose transcript
        // AssemblyAI may already hold, and whose audio is already deleted, so the
        // webhook (which only accepts entries still in 'transcribing') would then
        // discard the real transcript: permanent loss of the recording.
        //
        // Same signal processTranscription uses for this exact case
        // (pipeline.ts's transcriptProviderId branch): audio_path cleared AND a
        // provider id set means an earlier attempt already submitted. Archive either
        // way — that is what stops the redelivery loop — but only fail the entry when
        // it was genuinely never submitted.
        const info = await getEntryAudio(m.entryId);
        const alreadySubmitted = !info?.audioPath && !!info?.transcriptProviderId;
        if (!alreadySubmitted) {
          // One transaction: the entry and its job row must go terminal together, or
          // the job stays 'running' behind a 'failed' entry and remains claimable.
          await failEntryAndJob(
            m.entryId,
            "Transcription failed repeatedly. Please try again.",
            "max delivery attempts exceeded",
          );
        }
        await archiveMessage(config.queues.transcription, m.msgId);
        continue;
      }
      await processTranscription(m.entryId, m.userId);
      await archiveMessage(config.queues.transcription, m.msgId);
    } catch (err) {
      // Unexpected: leave the message so VT expiry redelivers it.
      console.error("worker: transcription error (will retry)", m.entryId, err);
    }
  }
  return messages.length;
}

/** Drain the entry_pipeline queue (the synchronous LLM stages). */
async function drainEntryPipeline(): Promise<number> {
  const messages = await readJobs(config.queues.entryPipeline);
  for (const m of messages) {
    try {
      // Poison by construction: a payload without a usable entry_id can never succeed,
      // and every query below would raise 22P02 and leave the message for redelivery.
      // Archive it instead of retrying forever. Nothing to fail — with no valid id
      // there is no row to mark.
      if (!isUuid(m.entryId)) {
        console.warn("worker: archiving malformed message (no valid entry_id)", m.msgId);
        await archiveMessage(config.queues.entryPipeline, m.msgId);
        continue;
      }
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
    config.queues.transcription,
    "+",
    config.queues.entryPipeline,
    "+",
    config.queues.postEnrichment,
    "+",
    config.queues.seedPrompts,
  );
  while (!stopped) {
    let processed = 0;
    try {
      processed += await drainTranscription();     // first in the chain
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
