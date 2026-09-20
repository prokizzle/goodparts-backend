import { config } from "./config.ts";
import {
  archiveMessage,
  failEntryAndJob,
  failJob,
  getEntryAudio,
  getJobStatus,
  readJobs,
  readSeedJobs,
  updateEntry,
} from "./db.ts";
import type { PipelineMessage } from "./db.ts";
import { drainDeletionRegister } from "./deletion-register.ts";
import { processEntry, processPostEnrichment, processTranscription } from "./pipeline.ts";
import { processSeed } from "./stages/seed-prompts.ts";
import { llmContext } from "./observability.ts";
import { isUuid, mapWithConcurrency } from "./util.ts";

let stopped = false;
export function stop(): void {
  stopped = true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// isUuid guards the drain loops below: pgmq payloads are not schema-validated and
// readJobs defaults a missing entry_id to "" (db.ts), so a malformed id would raise
// 22P02, leave the message unarchived, and redeliver forever. Shared with the webhook
// handler in index.ts, which has the same hazard against AssemblyAI's 5xx retries.

/**
 * Group a batch's messages by userId, preserving arrival order within each group and
 * across groups (a group's position is its first message's position). Used by
 * drainEntryPipeline and drainPostEnrichment so entryConcurrency bounds concurrency
 * across GROUPS — i.e. across different users — never within one user's own messages,
 * which always run serially via processGroupSerially below.
 *
 * That restriction isn't optional. Before this task, maxScale=1 plus a fully serial
 * drain loop made two of one user's messages being in flight at once structurally
 * impossible, so nothing downstream was ever built to tolerate it:
 *   - endLiveActivities (pipeline.ts) ends a user's Live Activity once THAT USER's
 *     pending job count reaches zero. Its docstring assumes a single observer of that
 *     drained-batch state; two of the same user's entries finishing concurrently could
 *     each independently observe pending===0 and both fire the end-of-batch push.
 *   - the post-enrichment summary stages (summarize-persons, summarize-parts)
 *     recompute and last-write persons.summary / parts.summary rows keyed to the
 *     user's people/parts. Two of that user's messages racing wouldn't corrupt a row
 *     (each write is a self-consistent recompute), but it burns the LLM call twice and
 *     leaves the result dependent on write order — redundant spend, nondeterministic
 *     outcome.
 * Concurrency across DIFFERENT users hits neither hazard (the audit's original
 * motivating scenario), so this groups instead of just re-serializing everything.
 *
 * A message with no valid userId can't be attributed to a real user's batch — grouping
 * every such message together would serialize unrelated malformed messages against
 * each other for no reason, so each gets its own singleton group instead. This is
 * independent of processOne's isUuid(entryId) guard below: a message can have a fine
 * userId and a malformed entryId, or vice versa, and each guard handles its own field.
 */
function groupByUserId(messages: PipelineMessage[]): PipelineMessage[][] {
  const groups: PipelineMessage[][] = [];
  const byUser = new Map<string, PipelineMessage[]>();
  for (const m of messages) {
    if (!isUuid(m.userId)) {
      groups.push([m]); // singleton — no valid user to serialize against
      continue;
    }
    const existing = byUser.get(m.userId);
    if (existing) {
      existing.push(m);
    } else {
      const group = [m];
      byUser.set(m.userId, group);
      groups.push(group);
    }
  }
  return groups;
}

/** Run one group's messages through `processOne` serially, in arrival order. */
async function processGroupSerially(
  group: PipelineMessage[],
  processOne: (m: PipelineMessage) => Promise<void>,
): Promise<void> {
  for (const m of group) {
    await processOne(m);
  }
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
export async function drainEntryPipeline(): Promise<number> {
  const messages = await readJobs(config.queues.entryPipeline, config.entryConcurrency);
  async function processOne(m: PipelineMessage): Promise<void> {
    try {
      // Poison by construction: a payload without a usable entry_id can never succeed,
      // and every query below would raise 22P02 and leave the message for redelivery.
      // Archive it instead of retrying forever. Nothing to fail — with no valid id
      // there is no row to mark.
      if (!isUuid(m.entryId)) {
        console.warn("worker: archiving malformed message (no valid entry_id)", m.msgId);
        await archiveMessage(config.queues.entryPipeline, m.msgId);
        return;
      }
      if (m.readCt > config.maxAttempts) {
        // Repeated redelivery does NOT imply a broken entry — the same reasoning
        // drainTranscription applies twelve lines above, which this loop was missing
        // (GOO-551). An entry whose enrichment finished still gets redelivered whenever
        // the archive didn't land (archiveMessage threw, or the instance recycled between
        // the completion and the archive), and each redelivery bumps readCt. Failing on
        // count alone showed a user their successfully analysed entry as failed, and the
        // obvious response — Retry, i.e. reanalyze_entry — re-ran the whole pipeline.
        //
        // completeJob sets 'done' only after every stage has written its output, so the
        // job row is the signal. Anything else, including no row at all, is not proof of
        // success: archiving without recording a failure would strand a genuinely stuck
        // entry with nothing left to retry into. Archive either way — that is what stops
        // the redelivery loop — but only fail an entry that did not finish.
        const jobStatus = await getJobStatus(m.entryId);
        if (jobStatus !== "done") {
          await updateEntry(m.entryId, {
            status: "failed",
            analysis_error: "Pipeline failed repeatedly. Please try again.",
          });
          await failJob(m.entryId, "max delivery attempts exceeded");
        }
        await archiveMessage(config.queues.entryPipeline, m.msgId);
        console.warn("worker: poison message archived", m.entryId, jobStatus ?? "no job row");
        return;
      }
      const result = await processEntry(m.entryId, m.userId);
      await archiveMessage(config.queues.entryPipeline, m.msgId);
      console.log("worker: entry processed", m.entryId, result.status);
    } catch (err) {
      // Unexpected: leave the message so VT expiry redelivers it.
      console.error("worker: entry processing error (will retry)", m.entryId, err);
    }
  }
  // Bounded overlap (perf audit 2026-08-13): with the serial for-of, one entry's
  // multi-minute LLM run meant no other message on ANY queue was even read. Each
  // message keeps its own catch — a throw leaves that message for VT redelivery
  // without touching its neighbors, exactly as the serial loop did. Grouped by user
  // first (groupByUserId) so the concurrency is across DIFFERENT users only — see
  // that function's comment for the two hazards that make same-user messages stay
  // serial.
  const groups = groupByUserId(messages);
  await mapWithConcurrency(groups, config.entryConcurrency, (group) =>
    processGroupSerially(group, processOne),
  );
  return messages.length;
}

/** Drain the post_enrichment queue (fire-and-forget forecast/memory/embed). */
export async function drainPostEnrichment(): Promise<number> {
  const messages = await readJobs(config.queues.postEnrichment, config.entryConcurrency);
  async function processOne(m: PipelineMessage): Promise<void> {
    try {
      await processPostEnrichment(m.entryId, m.userId);
    } catch (err) {
      console.error("worker: post-enrichment error", m.entryId, err);
    }
    // Always archive — post-enrichment is best-effort and must not loop.
    await archiveMessage(config.queues.postEnrichment, m.msgId).catch(() => {});
  }
  // Bounded overlap (perf audit 2026-08-13): same motivation as drainEntryPipeline.
  // Each message stays individually best-effort and is always archived regardless of
  // its neighbors' outcome, so overlapping them changes nothing about the error
  // contract — only how many entries' post-enrichment can be in flight at once. Grouped
  // by user first (groupByUserId), same reason as drainEntryPipeline: this queue's own
  // summary stages recompute shared per-user rows, so same-user messages must stay
  // serial even though this loop's error handling was already safe either way.
  const groups = groupByUserId(messages);
  await mapWithConcurrency(groups, config.entryConcurrency, (group) =>
    processGroupSerially(group, processOne),
  );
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
      // The deletion-register drain (GOO-670) runs last and its count is deliberately NOT
      // added to `processed`. Two reasons, both about not letting departed users' cleanup
      // interfere with present users' work:
      //   - `processed > 0` suppresses the idle sleep. A register row that keeps failing
      //     would be re-read every pass, so counting it would spin this loop hot against
      //     a provider that is already refusing — the sleep is what paces the retries.
      //   - it never throws (best-effort by contract), so a failure here cannot reach the
      //     catch below and cannot disturb the queue drains above.
      await drainDeletionRegister();
    } catch (err) {
      console.error("worker: poll loop error", err);
    }
    if (processed === 0) await sleep(config.idlePollMs);
  }
  console.log("worker: stopped");
}
