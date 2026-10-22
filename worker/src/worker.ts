import { recordPass } from "./loop-health.ts";
import { config } from "./config.ts";
import {
  retireMessage,
  retireUnderBegunDelete,
  parkWithdrawnMessage,
  entryOwners,
  failEntryAndJob,
  getEntry,
  getEntryAudio,
  getJobStatus,
  handOffMessage,
  readJobs,
  readSeedJobs,
  StaleGenerationError,
  updateEntry,
  userExists,
  userExistsForWrite,
} from "./db.ts";
// The stranded-completion sweep's three bindings are reached through a NAMESPACE import
// rather than added to the named list above, and that is deliberate. Two dozen test files
// replace this module wholesale with `vi.mock("../db.ts", factory)`; a NAMED import of a
// binding a factory does not list fails ESM validation when the module loads, so adding
// three names here would break files that never call the sweep at all. A namespace access
// resolves at the call instead, which only the sweep and its own tests reach.
import * as db from "./db.ts";
import type { PipelineMessage, ResynthesisMessage, SeedMessage, StrandedCompletion } from "./db.ts";
import {
  DB_CONNECTION_FINGERPRINT,
  createFailureStreak,
  dbConnectionStreak,
  isTransientConnectionError,
  type FailureStreak,
} from "./db-transient.ts";
import { sweepDeadPrefixes } from "./dead-prefix-sweep.ts";
import { drainDeletionRegister } from "./deletion-register.ts";
import { endLiveActivities } from "./apns-sender.ts";
import { sendEntryPush } from "./push-sender.ts";
import { processEntry, processPostEnrichment, processTranscription } from "./pipeline.ts";
import { readSeedRequest, retireSeedRequest } from "./seed-requests.ts";
import { processSeed } from "./stages/seed-prompts.ts";
import { handlePoisonResynthesis, processResynthesis, type ResynthesisOutcome } from "./resynthesis.ts";
import { sweepOwedResynthesis } from "./resynthesisOwed.ts";
import { drainRenamePropagation, sweepStrandedNameEvents } from "./rename-propagation.ts";
import { llmContext } from "./observability.ts";
import { deferWhileDeleteBegun } from "./account-delete-gate.ts";
import { DeleteBegunError } from "./stages/entry-alive-fence.ts";
import { queueLength, timeJob } from "./job-telemetry.ts";
import { isUuid, mapWithConcurrency } from "./util.ts";
import { withLeases } from "./lease-keeper.ts";
import { captureError } from "./sentry.ts";
import { sealAfterWork } from "./sealing/hook.ts";
import { CLOUD_VOICE_PAUSE_SECONDS, cloudVoiceEnabled } from "./kill-switches.ts";
import {
  collectionGate,
  confirmEnforcedCollectionWithdrawals,
} from "./withdrawalGate.ts";
import { queueWithdrawalAction, transcriptionWithdrawalAction } from "./withdrawalQueue.ts";

let stopped = false;
export function stop(): void {
  stopped = true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// isUuid guards the drain loops below: pgmq payloads are not schema-validated and
// readJobs defaults a missing entry_id to "" (db.ts), so a malformed id would raise
// 22P02, leave the message unretired, and redeliver forever. Shared with the webhook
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
function groupByUserId(
  messages: PipelineMessage[],
  owners: Map<string, string> = new Map(),
): PipelineMessage[][] {
  const groups: PipelineMessage[][] = [];
  const byUser = new Map<string, PipelineMessage[]>();
  for (const m of messages) {
    // The CURRENT owner, not the payload's. A claim can re-own an entry after its message
    // was enqueued, and it cannot reach a message pgmq.read has already handed out -- so
    // grouping on the payload would let a re-owned message run alongside the destination
    // account's own work and race it on the shared per-user rows this grouping protects.
    const key = owners.get(m.entryId) ?? m.userId;
    if (!isUuid(key)) {
      groups.push([m]); // singleton - no valid user to serialize against
      continue;
    }
    const existing = byUser.get(key);
    if (existing) {
      existing.push(m);
    } else {
      const group = [m];
      byUser.set(key, group);
      groups.push(group);
    }
  }
  return groups;
}

/**
 * Resolve the current owners for a leased batch, tolerating a lookup failure.
 *
 * An empty map means "group by the payload uid", which is the behaviour this replaced -- a
 * transient database error must not stop a drain, only cost it the sharper grouping.
 */
async function ownersForBatch(messages: PipelineMessage[]): Promise<Map<string, string>> {
  const ids = messages.map((m) => m.entryId).filter(isUuid);
  return entryOwners(ids).catch(() => new Map<string, string>());
}

/** A pipeline message as queued: its read payload, or (hand-built) its own fields. */
function pipelinePayload(m: PipelineMessage): Record<string, unknown> {
  if (m.payload) return m.payload;
  return {
    entry_id: m.entryId,
    user_id: m.userId,
    ...(m.generation !== null ? { generation: m.generation } : {}),
    ...((m.epochAborts ?? 0) > 0 ? { epoch_aborts: m.epochAborts } : {}),
    ...((m.keyRetries ?? 0) > 0 ? { key_retries: m.keyRetries } : {}),
  };
}

/** The leases a batch was read under, for withLeases. */
function leasesOf(messages: PipelineMessage[]): { msgId: number; readCt: number }[] {
  return messages.map((m) => ({ msgId: m.msgId, readCt: m.readCt }));
}

/**
 * The account a group belongs to, as groupByUserId keyed it: the current owner, else the
 * payload's. A singleton group of a malformed message gives a non-uuid, which sealAfterWork skips.
 */
function groupOwner(group: PipelineMessage[], owners: Map<string, string>): string | undefined {
  const first = group[0];
  return first ? (owners.get(first.entryId) ?? first.userId) : undefined;
}

/** Run one group's messages through `processOne` serially, in arrival order. */
async function processGroupSerially(
  group: PipelineMessage[],
  processOne: (m: PipelineMessage) => Promise<void>,
): Promise<void> {
  for (const m of group) {
    // Progress at every message boundary, so a long same-user group keeps /health fresh.
    recordPass();
    await processOne(m);
  }
}

/** Drain the transcription queue (async AssemblyAI submission for long audio). */
export async function drainTranscription(): Promise<number> {
  const messages = await readJobs(config.queues.transcription);
  const length = messages.length > 0 ? await queueLength(config.queues.transcription) : null;
  // Kept leased while the batch runs, so a long run is not redelivered or claimed out from
  // under this worker (GOO-751, lease-keeper.ts).
  await withLeases(config.queues.transcription, leasesOf(messages), () =>
    transcribeBatch(messages, length),
  );
  return messages.length;
}

async function transcribeBatch(messages: PipelineMessage[], length: number | null): Promise<void> {
  for (const m of messages) {
    recordPass();
    await timeJob(config.queues.transcription, m, length, () => transcribeOne(m));
    await sealAfterWork(m.userId);
  }
}

/** One transcription message. A `return` before a retire leaves it for redelivery. */
async function transcribeOne(m: PipelineMessage): Promise<void> {
  try {
    // Poison by construction: a payload without a usable entry_id can never succeed,
    // and every query below would raise 22P02 and leave the message for redelivery.
    // Retire it instead of retrying forever. Nothing to fail — with no valid id
    // there is no row to mark.
    if (!isUuid(m.entryId)) {
      console.warn("worker: retiring malformed message (no valid entry_id)", m.msgId);
      await retireMessage(config.queues.transcription, m.msgId);
      return;
    }
    // Before the delivery ceiling. That path fails the entry, and for a take
    // whose audio is already at AssemblyAI failing it discards the only copy.
    // The audio row is read only once we know the account has withdrawn: the
    // ceiling's re-own branch must still be able to hand off without it.
    const transcriptionOwners = await entryOwners([m.entryId]).then(
      (map) => map,
      () => null,
    );
    if (transcriptionOwners === null) {
      console.warn("worker: transcription withdrawal lookup failed, left for redelivery", m.entryId);
      return;
    }
    const transcriptionGate = await collectionGate(transcriptionOwners.get(m.entryId) ?? m.userId);
    if (transcriptionGate === "unknown") return;
    if (transcriptionGate === "stop") {
      const audio = await getEntryAudio(m.entryId).then(
        (row) => row,
        () => undefined,
      );
      if (audio === undefined) {
        console.warn("worker: transcription audio lookup failed, left for redelivery", m.entryId);
        return;
      }
      // The owner can move between the gate above and this read. Parking the
      // leased message would discard the destination's only copy; the claim
      // cannot rewrite a message this worker already holds.
      let stillWithdrawn = true;
      if (audio?.userId && audio.userId !== (transcriptionOwners.get(m.entryId) ?? m.userId)) {
        const moved = await collectionGate(audio.userId);
        if (moved === "unknown") return;
        stillWithdrawn = moved === "stop";
      }
      if (stillWithdrawn) {
        const action = transcriptionWithdrawalAction({
          audioStillStored: !!audio?.audioPath,
          submittedToVendor: !!audio?.transcriptProviderId,
        });
        if (action === "unrecoverable") {
          // No audio and no provider id. Parking would leave the entry
          // transcribing forever: the sweep and reinstatement both require an
          // audio path, and no webhook can arrive. Fail it, as a missing upload.
          const failed = await failEntryAndJob(
            m.entryId,
            "audio_missing",
            "audio_path missing",
            { owner: audio?.userId || m.userId, entryStatus: "transcribing" },
          );
          if (!failed) {
            const row = await getEntry(m.entryId).catch(() => undefined);
            if (!row) {
              console.warn("worker: unrecoverable withdrawal write was stale, left for redelivery", m.entryId);
              return;
            }
            // GOO-1040: a begun single-entry delete froze the status, so the fail above
            // matched nothing. Left for redelivery, not retired: delete_entry purges the
            // message. After a cancel, cancel_entry_delete has already failed a parked take with
            // no audio key or a missing object (entry, then job), so the next delivery finds it
            // 'failed' and retires below; if the cancel did not (an object it still found), that
            // delivery fails it here. Bounded like every other stale delivery: a begun delete that
            // is never finished nor cancelled would bring it back every visibility timeout, and
            // keep a live transcription message beside the withdrawal, so past the delivery
            // ceiling it is retired and the cancel's own handling is what is left.
            if (row.deleting_at != null) {
              if (m.readCt <= config.maxAttempts) {
                console.warn("worker: unrecoverable take is under a begun delete, left for redelivery", m.entryId);
                return;
              }
              console.warn("worker: unrecoverable take is under a begun delete past the delivery ceiling, retiring", m.entryId);
            } else if (row.status !== "failed" && row.status !== "received") {
              // Already received or failed by an earlier delivery whose retire
              // did not land: retiring the message is what stops the loop. Anything else is stale.
              console.warn("worker: unrecoverable withdrawal write was stale, left for redelivery", m.entryId);
              return;
            }
          }
        } else if (action === "park") {
          await parkWithdrawnMessage("transcription", m.msgId, m.entryId, audio?.userId || m.userId, m.generation);
          return;
        }
        // park and withhold both retire the message and neither fails the entry.
        // Withhold does NOT register the provider id: the deletion drain would
        // erase it before the webhook has fetched the words. The webhook does
        // that registration after the text is saved.
        await retireMessage(config.queues.transcription, m.msgId);
        console.warn("worker: transcription stopped for withdrawn account", m.entryId, action);
        return;
      }
    }
    // GOO-1019: the cloud_voice kill switch, after the withdrawal gate (a withdrawal still parks)
    // and before the delivery ceiling. A paused take is re-sent as a fresh message with a delay,
    // in the same transaction as the retire, so a long pause never spends its delivery attempts
    // and nothing is sent to AssemblyAI until the switch is back on.
    const cloudVoice = await cloudVoiceEnabled();
    if (cloudVoice === "unknown") {
      console.warn("worker: cloud_voice switch read failed, left for redelivery", m.entryId);
      return;
    }
    if (!cloudVoice) {
      const held = await handOffMessage(
        config.queues.transcription,
        m.msgId,
        pipelinePayload(m),
        CLOUD_VOICE_PAUSE_SECONDS,
      );
      console.warn("worker: cloud_voice is off, transcription held", m.entryId, held ? "requeued" : "already handed off");
      return;
    }
    if (m.readCt > config.maxAttempts) {
      // Repeated redelivery does NOT imply a poison message. A take that was
      // submitted to AssemblyAI successfully still gets redelivered whenever the
      // retire didn't land (retireMessage threw, or the instance recycled between
      // the submit and the retire), and each redelivery bumps readCt. Failing on
      // count alone would mark a HEALTHY entry failed — one whose transcript
      // AssemblyAI may already hold, and whose audio is already deleted, so the
      // webhook (which only accepts entries still in 'transcribing') would then
      // discard the real transcript: permanent loss of the recording.
      //
      // Same signal processTranscription uses for this exact case
      // (pipeline.ts's transcriptProviderId branch): audio_path cleared AND a
      // provider id set means an earlier attempt already submitted. Retire either
      // way — that is what stops the redelivery loop — but only fail the entry when
      // it was genuinely never submitted.
      // A re-owned entry is not poison here either. claim_anonymous_data rewrites
      // q_transcription, but pgmq.read has already leased THIS message, so the rewrite
      // cannot reach it: the payload still names the anonymous uid while the entry row
      // belongs to the destination. Without this check a claim landing on the last
      // allowed delivery marks a healthy re-owned take failed — and its audio is already
      // deleted, so there is nothing to retry into. Hand it over instead, as a fresh
      // message (readCt 0) retired in the same transaction.
      const owners = await entryOwners([m.entryId]).then(
        (map) => map,
        () => null,
      );
      if (owners === null) {
        console.warn("worker: transcription owner lookup failed, left for redelivery", m.entryId);
        return;
      }
      const currentOwner = owners.get(m.entryId);
      if (!currentOwner) {
        // The lookup SUCCEEDED and the entry is not in it: the row is gone, deleted with
        // its account. There is nothing to fail and nothing to hand over, and the guarded
        // failEntryAndJob below would return false for that reason -- which this branch
        // would read as an ownership race and leave the message unretired, redelivering
        // an orphan forever. Retire it.
        console.warn("worker: transcription entry no longer exists, retiring", m.entryId);
        await retireMessage(config.queues.transcription, m.msgId);
        return;
      }
      if (currentOwner !== m.userId) {
        // The generation travels with the handoff. Dropping it downgrades the
        // replacement to a permissive claim -- and since every later handoff of that take
        // copies this payload, the guard would be gone for good rather than for one
        // delivery (GOO-659). Omitted rather than sent as null when the message carries
        // none, so the shape matches what submit_audio_entry enqueues.
        const handed = await handOffMessage(
          config.queues.transcription,
          m.msgId,
          m.generation === null
            ? { entry_id: m.entryId, user_id: currentOwner }
            : { entry_id: m.entryId, user_id: currentOwner, generation: m.generation },
        ).then(
          () => true,
          () => false,
        );
        if (!handed) {
          console.warn("worker: transcription re-own handoff failed, left for redelivery", m.entryId);
          return;
        }
        console.warn("worker: poison-age take was re-owned, handed over", m.entryId, currentOwner);
        return;
      }

      const info = await getEntryAudio(m.entryId);
      const alreadySubmitted = !info?.audioPath && !!info?.transcriptProviderId;
      if (!alreadySubmitted) {
        // One transaction: the entry and its job row must go terminal together, or
        // the job stays 'running' behind a 'failed' entry and remains claimable.
        //
        // Guarded on the owner read above, because that read is a SNAPSHOT: a claim can
        // commit between it and this write, and failing then would bury a healthy
        // destination-owned take whose audio is already gone. A false means the owner
        // moved under us, so leave the message and let the next delivery re-resolve it.
        // entryStatus alone was the generation SURROGATE for this path: it never claimed a
        // job, and reanalyze_entry moves the entry to 'received' as part of the same reset
        // that advances the generation, so "still transcribing" stood in for "still the
        // run this message belongs to".
        //
        // That surrogate breaks on re-admission. submit_audio_entry re-admits a FAILED
        // audio entry and restores status = 'transcribing', so a stale message matches the
        // status predicate AGAIN and fails the freshly re-admitted run before anything has
        // processed it -- the user retried, and the retry is what killed it. The message's
        // own generation (20260920000017) names the run the ceiling decision was actually
        // about, so it can no longer land on that run's replacement.
        //
        // Still guarded on the owner too, because the owner read above is a snapshot: a
        // claim can commit between it and this write, and failing then would bury a
        // healthy destination-owned take whose audio is already gone.
        const failed = await failEntryAndJob(
          m.entryId,
          "transcription_delivery_exhausted",
          "max delivery attempts exceeded",
          m.generation === null
            ? { owner: m.userId, entryStatus: "transcribing" }
            : { owner: m.userId, entryStatus: "transcribing", attempt: m.generation },
        );
        if (!failed) {
          // A false here is NOT only an ownership race. The entryStatus predicate also
          // fails when a same-owner reanalyze_entry has moved the entry to 'received',
          // and later when the replacement run has finished -- in both cases the ceiling
          // decision was about a run that is already over. Keeping the message then
          // redelivers a stale decision forever. Fall through to the retire: the entry
          // is not marked failed either way, so nothing is lost by retiring the message.
          // GOO-1040: a begun single-entry delete also makes it false (the status is frozen),
          // and retiring is right for it too: the delete purges the entry.
          console.warn("worker: ceiling decision no longer applies, retiring", m.entryId);
        }
      }
      await retireMessage(config.queues.transcription, m.msgId);
      return;
    }
    const result = await processTranscription(m.entryId, m.userId, m.generation, m.msgId);
    if (result.status === "withdrawn") {
      // The account withdrew after the snapshot above and before the upload.
      // processTranscription rechecked under the account lock and did not submit.
      await parkWithdrawnMessage("transcription", m.msgId, m.entryId, result.ownerId!, result.attempt!, true);
      console.warn("worker: transcription parked at the upload gate", m.entryId);
      return;
    }
    if (result.status === "handed-off") {
      // handOffMessage retired this message in the transaction that enqueued its
      // replacement. Retiring again would be a no-op today, but saying so keeps the
      // one-owner-of-the-retire rule readable.
      console.log("worker: take handed to its new owner", m.entryId);
      return;
    }
    if (result.status === "retry") {
      // The handoff failed, so no replacement exists and this leased message is the only
      // copy of the work. Retiring here would strand a take whose audio is still in
      // storage with nothing left to submit it.
      console.warn("worker: take left for redelivery", m.entryId);
      return;
    }
    await retireMessage(config.queues.transcription, m.msgId);
  } catch (err) {
    // Unexpected: leave the message so VT expiry redelivers it.
    console.error("worker: transcription error (will retry)", m.entryId, err);
  }
}

/** Drain the entry_pipeline queue (the synchronous LLM stages). */
export async function drainEntryPipeline(): Promise<number> {
  const messages = await readJobs(config.queues.entryPipeline, config.entryConcurrency);
  const length = messages.length > 0 ? await queueLength(config.queues.entryPipeline) : null;
  async function processOne(m: PipelineMessage): Promise<void> {
    try {
      // Poison by construction: a payload without a usable entry_id can never succeed,
      // and every query below would raise 22P02 and leave the message for redelivery.
      // Retire it instead of retrying forever. Nothing to fail — with no valid id
      // there is no row to mark.
      if (!isUuid(m.entryId)) {
        console.warn("worker: retiring malformed message (no valid entry_id)", m.msgId);
        await retireMessage(config.queues.entryPipeline, m.msgId);
        return;
      }
      // Before the delivery ceiling, which fails the entry. A withdrawn account
      // is parked instead: entry_pipeline failure is terminal, and Retry is then
      // refused by the admit RPCs. reinstate_account_processing requeues the job.
      const pipelineOwners = await entryOwners([m.entryId]).then(
        (map) => map,
        () => null,
      );
      if (pipelineOwners === null) {
        console.warn("worker: entry pipeline owner lookup failed, left for redelivery", m.entryId);
        return;
      }
      const pipelineGate = await collectionGate(pipelineOwners.get(m.entryId) ?? m.userId);
      if (pipelineGate === "unknown") return;
      if (pipelineGate === "stop") {
        const ownerNow = pipelineOwners.get(m.entryId);
        const fresh = await entryOwners([m.entryId]).then(
          (map) => map,
          () => null,
        );
        if (fresh === null) return;
        const current = fresh.get(m.entryId) ?? ownerNow ?? m.userId;
        if (current !== (ownerNow ?? m.userId)) {
          const moved = await collectionGate(current);
          if (moved === "unknown" || moved !== "stop") return;
        }
        if (queueWithdrawalAction("entry_pipeline") === "park") {
          await parkWithdrawnMessage(
            "entry_pipeline",
            m.msgId,
            m.entryId,
            current,
            m.generation,
          );
          console.warn("worker: entry pipeline parked for withdrawn account", m.entryId);
        }
        return;
      }
      // GOO-1040: no model work for an account with a begun delete (account-delete-gate.ts).
      // Before the delivery ceiling, which fails the entry: a deferral is a fresh copy at read_ct 0.
      const pipelineOwner = pipelineOwners.get(m.entryId) ?? m.userId;
      if (
        (await deferWhileDeleteBegun(config.queues.entryPipeline, m.msgId, pipelinePayload(m), pipelineOwner, m.entryId)) !==
        "proceed"
      ) {
        return;
      }
      if (m.readCt > config.maxAttempts) {
        // Repeated redelivery does NOT imply a broken entry — the same reasoning
        // drainTranscription applies twelve lines above, which this loop was missing
        // (GOO-551). An entry whose enrichment finished still gets redelivered whenever
        // the retire didn't land (retireMessage threw, or the instance recycled between
        // the completion and the retire), and each redelivery bumps readCt. Failing on
        // count alone showed a user their successfully analysed entry as failed, and the
        // obvious response — Retry, i.e. reanalyze_entry — re-ran the whole pipeline.
        //
        // completeJob sets 'done' only after every stage has written its output, so the
        // job row is the signal. Anything else, including no row at all, is not proof of
        // success: retiring without recording a failure would strand a genuinely stuck
        // entry with nothing left to retry into. Retire either way — that is what stops
        // the redelivery loop — but only fail an entry that did not finish.
        // A re-owned entry is not poison. claim_anonymous_data can move an entry to the
        // destination account while its message is near the delivery ceiling; the run then
        // fails on the old uid's FK and requeues, but if THIS delivery is the last allowed
        // one the guard would fail a perfectly healthy entry before anyone resolved its new
        // owner. Hand it to the new owner instead of burying it.
        // A throw here is NOT "no re-owner". Collapsing the error into an empty map let a
        // transient database blip fall straight through to the failure path below and mark
        // a healthy re-owned entry failed on its last delivery — the very race this branch
        // exists to prevent. Leave the leased message instead; the ceiling has already been
        // passed, so one more redelivery costs nothing and this check runs again.
        const owners = await entryOwners([m.entryId]).then(
          (map) => map,
          () => null,
        );
        if (owners === null) {
          console.warn("worker: owner lookup failed at the ceiling, left for redelivery", m.entryId);
          return;
        }
        const currentOwner = owners.get(m.entryId);
        if (currentOwner && currentOwner !== m.userId) {
          // Retire ONLY once the replacement message exists. Swallowing the enqueue error
          // and retiring anyway drops the entry for good: the new owner never gets the
          // work, the old message is gone, and nothing is marked failed — the same silent
          // loss the "retry" status below exists to prevent. Leaving this leased message
          // costs one more redelivery, which this branch handles again.
          // The generation travels with the handoff, same as requeueEntryPipeline does. A
          // poison-age message carrying one would otherwise be replaced by a PERMISSIVE
          // message, so a reanalysis or sweep that advanced the job could no longer reject
          // this stale work and the entry would be processed again (GOO-659).
          const requeued = await handOffMessage(
            config.queues.entryPipeline,
            m.msgId,
            m.generation === null
              ? { entry_id: m.entryId, user_id: currentOwner }
              : { entry_id: m.entryId, user_id: currentOwner, generation: m.generation },
          ).then(
            () => true,
            () => false,
          );
          if (!requeued) {
            console.warn("worker: re-own handoff failed, left for redelivery", m.entryId);
            return;
          }
          console.warn("worker: poison-age message was re-owned, requeued", m.entryId, currentOwner);
          return;
        }

        if (!currentOwner) {
          // The lookup SUCCEEDED and has no row for this entry: it is gone, deleted with its
          // account. There is nothing to fail and nothing to hand over, and the guarded
          // write below would return false for that reason -- which this path would read as
          // "the entry moved" and keep the message, redelivering an orphan forever. Retire
          // it, exactly as drainTranscription does for the same shape.
          console.warn("worker: entry no longer exists, retiring", m.entryId);
          await retireMessage(config.queues.entryPipeline, m.msgId);
          return;
        }

        const job = await getJobStatus(m.entryId);
        // Set by the catch below when the terminal write found the generation had moved on.
        let staleDecision = false;
        if (job?.status !== "done") {
          // Guarded on the owner this message names AND on the generation the read above
          // saw. The owner half covers a claim landing between the lookup and this write.
          // The generation half covers the other race: a reanalysis reset, or simply a
          // newer claim, between reading the status and acting on it -- a decision taken
          // about a run that is already over must not fail the run that replaced it, or
          // the queued retry finds a failed job and is retired as stale.
          //
          // A rejection here is NOT a non-match. Treating every error as "the entry moved"
          // retired the only message after a transient database failure, leaving the entry
          // unfinished with nothing to retry into. Let it throw to the loop's catch, which
          // leaves the message for redelivery; only a clean false means the entry moved.
          const failed = await failEntryAndJob(
            m.entryId,
            "pipeline_delivery_exhausted",
            "max delivery attempts exceeded",
            // The generation the MESSAGE was enqueued for, preferred over the one the read
            // above happened to see. getJobStatus reports current state, so a reanalysis
            // committing between the enqueue and that read would have this decision --
            // taken about a run that is already over -- name the FRESH run's generation
            // and fail it, after which claimJob skips the retry the RPC just queued. The
            // message's own number can only ever match the run this delivery belongs to.
            //
            // Falling back to job.attempt keeps messages queued before the generation was
            // carried behaving exactly as before. No job row at all is the one case with
            // no generation to name -- failEntryAndJob's guard treats that as its own case
            // rather than as a mismatch.
            job ? { owner: m.userId, attempt: m.generation ?? job.attempt } : { owner: m.userId },
          ).catch((err: unknown) => {
            // A stale generation is TERMINAL for this message, and must be told apart from
            // a plain false.
            //
            // failEntryAndJob does not return false when the job has moved on: it rolls
            // back the entry half and throws StaleGenerationError, to stop a half-write.
            // Without this catch that throw reached the loop's outer handler, which leaves
            // the message leased -- and the message is already past the delivery ceiling,
            // so every redelivery lands here and throws again. It loops forever while the
            // replacement run finishes beside it.
            //
            // Returning false would not fix it either: false below means "the entry moved,
            // a replacement may not exist, keep this message", which is the same endless
            // lease. Stale is the opposite -- the decision was about a run that is already
            // over, so there is nothing to do and nothing to lose. `staleDecision` routes
            // it to the retire instead. Genuine database errors still propagate and still
            // buy a redelivery.
            if (err instanceof StaleGenerationError) {
              staleDecision = true;
              return false;
            }
            throw err;
          });
          if (!failed && !staleDecision) {
            // GOO-1040: a begun single-entry delete freezes the status, so the guarded write
            // matched nothing. That is a stale delivery, not a moved entry: delete_entry removes
            // the entry and purges its messages, or cancel_entry_delete re-drives it. Retire.
            // A failed read is not that answer, and keeps the message as below.
            const row = await getEntry(m.entryId).catch(() => undefined);
            if (row?.deleting_at == null) {
              // A false proves the owner-guarded write did not apply. It does NOT prove a
              // replacement exists: a claim can move the entry after the owner snapshot above
              // while this message is already leased, and then this is the only copy of the
              // work. Leave it -- the next delivery re-resolves the owner and hands it over
              // through the branch above, which is the path that creates a replacement.
              console.warn("worker: poison-age entry moved, left for redelivery", m.entryId);
              return;
            }
            // Retired only under the account lock, re-checking the stamp: a cancel committing
            // after the read above counted this leased message as queued and re-drove nothing, so
            // it is then the take's only copy and stays for redelivery (retireUnderBegunDelete).
            // A throw leaves it too, through the catch below.
            const held = await retireUnderBegunDelete(config.queues.entryPipeline, m.entryId, m.msgId);
            if (held === "reinstated") {
              console.warn("worker: poison-age entry's delete was cancelled mid-retire, left for redelivery", m.entryId);
              return;
            }
            console.warn("worker: poison-age entry is under a begun delete, retired", m.entryId);
            return;
          }
        }
        await retireMessage(config.queues.entryPipeline, m.msgId);
        console.warn("worker: poison message retired", m.entryId, job?.status ?? "no job row");
        return;
      }
      const result = await processEntry(m.entryId, m.userId, undefined, m.msgId, m.generation, m.keyRetries ?? 0);
      if (result.status === "withdrawn") {
        await parkWithdrawnMessage("entry_pipeline", m.msgId, m.entryId, result.ownerId!, result.attempt!, true);
        console.warn("worker: entry pipeline parked at the claim gate", m.entryId);
        return;
      }
      if (result.status === "deferred") {
        // GOO-1040: a delete was begun on the account after this run passed the gate, and its
        // write fence refused (DeleteBegunError). The withdrawal park does exactly what is owed:
        // release the claimed job to 'pending', put the entry back at 'received', and retire this
        // delivery with a fresh one in the same transaction. The fresh one meets the gate above.
        await parkWithdrawnMessage("entry_pipeline", m.msgId, m.entryId, result.ownerId!, result.attempt!, true);
        console.warn("worker: entry pipeline released under a begun delete", m.entryId);
        return;
      }
      if (result.status === "retry") {
        // No replacement message exists — either the owner lookup itself failed, or the
        // requeue did. This leased message is the only remaining copy, so it is left for
        // visibility-timeout redelivery rather than retired.
        console.warn("worker: entry left for redelivery", m.entryId);
        return;
      }
      if (result.status === "handed-off") {
        // handOffMessage already retired this message in the transaction that enqueued
        // its replacement. Retiring again would be a no-op today, but saying so keeps the
        // one-owner-of-the-retire rule readable.
        console.log("worker: entry handed to its new owner", m.entryId);
        return;
      }
      await retireMessage(config.queues.entryPipeline, m.msgId);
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
  // Kept leased for the whole batch, including a user's messages still waiting their turn
  // in processGroupSerially (GOO-751, lease-keeper.ts).
  await withLeases(config.queues.entryPipeline, leasesOf(messages), async () => {
    const owners = await ownersForBatch(messages);
    const groups = groupByUserId(messages, owners);
    await mapWithConcurrency(groups, config.entryConcurrency, async (group) => {
      await processGroupSerially(group, (m) => timeJob(config.queues.entryPipeline, m, length, () => processOne(m)));
      await sealAfterWork(groupOwner(group, owners));
    });
  });
  return messages.length;
}

/** Drain the post_enrichment queue (fire-and-forget forecast/memory/embed). */
export async function drainPostEnrichment(): Promise<number> {
  const messages = await readJobs(config.queues.postEnrichment, config.entryConcurrency);
  const length = messages.length > 0 ? await queueLength(config.queues.postEnrichment) : null;
  async function processOne(m: PipelineMessage): Promise<void> {
    try {
      // Drop, don't run. This queue retires either way and never fails the
      // entry; the LLM calls are further collection, not the recording itself.
      // An unknown lookup leaves the message: retiring here would discard a
      // live user's enrichment over a blip.
      // The payload uid is the enqueue-time snapshot. claim_anonymous_data can
      // re-own the entry after this message was leased; the destination is the
      // account whose withdrawal matters. ownersForBatch swallows a lookup
      // failure into an empty map, which is fine for grouping and wrong here.
      const enrichmentOwners = await entryOwners([m.entryId]).then(
        (map) => map,
        () => null,
      );
      if (enrichmentOwners === null) {
        console.warn("worker: post-enrichment owner lookup failed, left for redelivery", m.entryId);
        return;
      }
      const enrichmentGate = await collectionGate(enrichmentOwners.get(m.entryId) ?? m.userId);
      if (enrichmentGate === "unknown") return;
      if (enrichmentGate === "stop" && queueWithdrawalAction("post_enrichment") === "drop") {
        console.warn("worker: post-enrichment dropped for withdrawn account", m.entryId);
      } else {
      // GOO-1040: no model work for an account with a begun delete (account-delete-gate.ts). A
      // deferral re-sent it and a failed gate leaves it: neither may reach the retire below.
      const enrichmentOwner = enrichmentOwners.get(m.entryId) ?? m.userId;
      if (
        (await deferWhileDeleteBegun(config.queues.postEnrichment, m.msgId, pipelinePayload(m), enrichmentOwner, m.entryId)) !==
        "proceed"
      ) {
        return;
      }
      const result = await processPostEnrichment(
        m.entryId,
        m.userId,
        undefined,
        m.msgId,
        m.generation,
        m.epochAborts ?? 0,
      );
      if (result.status === "withdrawn") {
        console.warn("worker: post-enrichment dropped at the owner gate", m.entryId);
      } else if (result.status === "retry") {
        // The cases that are not best-effort: the run found the entry re-owned and could
        // not enqueue a replacement, or (GOO-1040) a cancelled entry delete counted this
        // delivery as queued and sent none, so this leased message is the only remaining copy of
        // the work. Retiring it here would discard a live user's prompts, summaries and
        // memory over a transient pgmq failure. Left for visibility-timeout redelivery.
        console.warn("worker: post-enrichment left for redelivery", m.entryId);
        return;
      }
      if (result.status === "handed-off") {
        console.log("worker: post-enrichment handed to its new owner", m.entryId);
        return;
      }
      }
    } catch (err) {
      console.error("worker: post-enrichment error", m.entryId, err);
    }
    // Always retire otherwise — post-enrichment is best-effort and must not loop.
    await retireMessage(config.queues.postEnrichment, m.msgId).catch(() => {});
  }
  // Bounded overlap (perf audit 2026-08-13): same motivation as drainEntryPipeline.
  // Each message stays individually best-effort and is always retired regardless of
  // its neighbors' outcome, so overlapping them changes nothing about the error
  // contract — only how many entries' post-enrichment can be in flight at once. Grouped
  // by user first (groupByUserId), same reason as drainEntryPipeline: this queue's own
  // summary stages recompute shared per-user rows, so same-user messages must stay
  // serial even though this loop's error handling was already safe either way.
  // Kept leased for the whole batch, including a user's messages still waiting their turn
  // in processGroupSerially (GOO-751, lease-keeper.ts).
  await withLeases(config.queues.postEnrichment, leasesOf(messages), async () => {
    const owners = await ownersForBatch(messages);
    const groups = groupByUserId(messages, owners);
    await mapWithConcurrency(groups, config.entryConcurrency, async (group) => {
      await processGroupSerially(group, (m) => timeJob(config.queues.postEnrichment, m, length, () => processOne(m)));
      await sealAfterWork(groupOwner(group, owners));
    });
  });
  return messages.length;
}

/** Drain the seed_prompts queue (user-level onboarding seed, fire-and-forget). */
export async function drainSeedPrompts(): Promise<number> {
  const messages = await readSeedJobs(config.queues.seedPrompts);
  const length = messages.length > 0 ? await queueLength(config.queues.seedPrompts) : null;
  for (const m of messages) {
    await timeJob(config.queues.seedPrompts, m, length, () => seedOne(m));
    await sealAfterWork(m.userId);
  }
  return messages.length;
}

/** One seed_prompts message, start to retire. A `return` leaves it for redelivery. */
async function seedOne(m: SeedMessage): Promise<void> {
  // null means the lookup itself failed -- told apart from a definite false below.
  let existence: boolean | null = null;
  try {
    if (m.readCt > config.maxAttempts) {
      // Poison message: don't burn another LLM call, just drop it below.
      console.warn("worker: seed poison message retired", m.userId);
      // biome-ignore lint/suspicious/noAssignInExpressions: records the lookup result the catch below reads.
    } else if ((existence = await userExistsForWrite(m.userId).then((v) => v, () => null)) === null) {
      // UNKNOWN, not "gone". A transient database error used to propagate to the catch
      // below, which retires unconditionally -- and seed_prompts stamps
      // profiles.prompts_seeded_at BEFORE enqueueing, so no later client call recreates
      // the work. A brief outage therefore discarded a user's onboarding prompts
      // permanently, which is not what "best-effort" was meant to license.
      //
      // Leaving the message unretired costs one redelivery, and the readCt ceiling
      // above still bounds it: a persistently failing lookup is retired as poison
      // rather than looping forever.
      console.warn("worker: seed existence unknown, left for redelivery", m.userId);
      return;
    } else if (!existence) {
      // The uid this message names is gone -- claimed into another account, or deleted.
      //
      // The claim deletes and re-sends this queue precisely so the destination gets the
      // seed, but a re-send cannot cancel a message pgmq.read has ALREADY leased: this
      // worker still holds the anonymous uid and would spend an LLM call producing
      // prompts for an account that no longer exists, while the fresh message spends
      // another for the destination. "Nobody is seeded twice" needs this check as well
      // as the re-send, because only the consumer can see a lease.
      //
      // A throw from userExists propagates to the catch below and the message is retired
      // -- best-effort, as the whole queue is: seeding again later costs one prompt set,
      // looping costs one per redelivery.
      console.warn("worker: seed target no longer exists, skipping", m.userId);
    } else {
      const seedGate = await collectionGate(m.userId);
      if (seedGate === "unknown") {
        console.warn("worker: seed withdrawal lookup failed, left for redelivery", m.userId);
        return;
      }
      if (seedGate === "stop" && queueWithdrawalAction("seed_prompts") === "drop") {
        // New prompt text is collection. The queue is best-effort, so dropping
        // the message is the same as its error path; reinstatement does not
        // replay it.
        console.warn("worker: seed dropped for withdrawn account", m.userId);
      } else {
      // GOO-1040: no model work for an account with a begun delete (account-delete-gate.ts). A
      // deferral re-sent it and a failed gate leaves it: neither may reach the retire below.
      const seedPayload = m.payload ?? { user_id: m.userId, first_part: m.firstPart, focus: m.focus };
      if ((await deferWhileDeleteBegun(config.queues.seedPrompts, m.msgId, seedPayload, m.userId, null)) !== "proceed") {
        return;
      }
      // Again, immediately before the model call. The gate above can be older
      // than a withdrawal that committed while we were checking the account exists.
      const seedAgain = await collectionGate(m.userId);
      if (seedAgain === "unknown") {
        console.warn("worker: seed withdrawal lookup failed, left for redelivery", m.userId);
        return;
      }
      if (seedAgain === "stop") {
        console.warn("worker: seed dropped at the model gate", m.userId);
      } else {
      // GOO-1137: a request's hints are keys in its row, read only now, past every gate. A failed
      // read is left for redelivery, as an unknown existence is above: retiring would lose the
      // prompts for good, and the readCt ceiling bounds it. The old shape carries them itself.
      let hints = { firstPart: m.firstPart, focus: m.focus };
      if (m.fromRequest === true) {
        try {
          hints = await readSeedRequest(m.userId);
        } catch {
          console.warn("worker: seed request read failed, left for redelivery", m.userId);
          return;
        }
      }
      // entryId is intentionally absent — seeding is user-level, so llm_calls
      // rows carry a null entry_id (buildLlmCallRow handles the missing field).
      // Stage name is "seeding_prompts" (not the queue name) so cost telemetry
      // is attributed to the stage, matching the other pipeline stages.
      try {
        await llmContext.run({ stage: "seeding_prompts", userId: m.userId, origin: "seed_prompts" }, () =>
          processSeed(m.userId, hints.firstPart, hints.focus),
        );
      } catch (err) {
        // GOO-1040: a delete begun during the model call is deferred like one begun before it,
        // never retired. If it has ended since, the lease is left for redelivery, which re-runs it.
        if (!(err instanceof DeleteBegunError)) throw err;
        await deferWhileDeleteBegun(config.queues.seedPrompts, m.msgId, seedPayload, m.userId, null);
        return;
      }
      }
      }
    }
  } catch (err) {
    console.error("worker: seed-prompts error", m.userId, err);
  }
  // Always retire — seeding is best-effort and must not loop. A request's row goes in the same
  // transaction, and only when this delivery retired the message (GOO-1137, retireSeedRequest);
  // every path that returned above keeps both.
  const retired =
    m.fromRequest === true
      ? retireSeedRequest(config.queues.seedPrompts, m.msgId, m.userId)
      : retireMessage(config.queues.seedPrompts, m.msgId);
  await retired.catch(() => {});
}

/**
 * Drain the resynthesis queue (GOO-1040): rebuild what a single-entry delete cleared
 * (resynthesis.ts). User-level and serial, like seed_prompts; held leased while it runs, like the
 * entry queues, since a run is several model calls.
 */
export async function drainResynthesis(): Promise<number> {
  // Through the namespace import, for the reason given at its import above.
  const messages = await db.readResynthesisJobs(config.queues.resynthesis);
  const length = messages.length > 0 ? await queueLength(config.queues.resynthesis) : null;
  const leases = messages.map((m) => ({ msgId: m.msgId, readCt: m.readCt }));
  await withLeases(config.queues.resynthesis, leases, async () => {
    for (const m of messages) {
      recordPass();
      await timeJob(config.queues.resynthesis, m, length, () => resynthesizeOne(m));
      await sealAfterWork(m.userId);
    }
  });
  return messages.length;
}

/** One resynthesis message, start to retire. A `return` before the retire leaves it for redelivery. */
async function resynthesizeOne(m: ResynthesisMessage): Promise<void> {
  // GOO-1040: no model work for an account with a begun delete (account-delete-gate.ts). Before
  // the poison path: a deferral is a fresh copy at read_ct 0, and never the rebuild's retire.
  const queued = m.payload ?? {
    user_id: m.userId,
    part_ids: m.partIds,
    person_ids: m.personIds,
    ...(m.epoch !== null ? { epoch: m.epoch } : {}),
    ...(m.epochAborts > 0 ? { epoch_aborts: m.epochAborts } : {}),
    ...((m.poisonResends ?? 0) > 0 ? { poison_resends: m.poisonResends } : {}),
    ...((m.stepRetries ?? 0) > 0 ? { step_retries: m.stepRetries } : {}),
  };
  if ((await deferWhileDeleteBegun(config.queues.resynthesis, m.msgId, queued, m.userId, null)) !== "proceed") return;
  let outcome: ResynthesisOutcome;
  if (m.readCt > config.maxAttempts) {
    // Past the read_ct ceiling. Not necessarily failing: a redeploy or a lost lease raises read_ct
    // too, and nothing else rebuilds a cleared description, triggers or beliefs. The poison path
    // re-sends a fresh copy a bounded number of times, then retires it with a Sentry report.
    try {
      outcome = await handlePoisonResynthesis(m);
    } catch (err) {
      console.error("worker: resynthesis poison handling failed (will retry)", m.userId, err);
      return;
    }
  } else {
    try {
      outcome = await processResynthesis(m);
    } catch (err) {
      // A lookup failed outside the steps (each step reports its own failure and carries on).
      // Left for redelivery, which the readCt ceiling above bounds.
      console.error("worker: resynthesis error (will retry)", m.userId, err);
      return;
    }
  }
  if (outcome === "retry") {
    console.warn("worker: resynthesis left for redelivery", m.userId);
    return;
  }
  // handOffMessage retired it in the transaction that sent its replacement; parkResynthesis in
  // the one that owed its ids (GOO-1048).
  if (outcome === "resent" || outcome === "parked") return;
  if (outcome !== "done") console.warn("worker: resynthesis not run", m.userId, outcome);
  await retireMessage(config.queues.resynthesis, m.msgId).catch(() => {});
}

/**
 * How often the stranded-completion sweep actually scans, regardless of how fast the poll
 * loop spins.
 *
 * The scan has no index to sit on -- `pipeline_jobs.status` is not indexed, and
 * `entries_user_status_idx` is keyed on user_id first -- so it is a table scan, and the poll
 * loop runs every two seconds when idle. reconcile_abandoned_pipeline_jobs solves the same
 * problem by living in cron at five minutes; this one is in the worker because the effects
 * it has to replay (the push, the Lock Screen card) are not things SQL can send, so it paces
 * itself instead. A minute is well inside the grace it is detecting against, so the pacing
 * adds at most one minute to the recovery bound and nothing to its certainty.
 */
const STRANDED_SWEEP_INTERVAL_MS = 60_000;

/**
 * How many stranded completions one pass will finish.
 *
 * A ceiling, not a target: the pair is produced by instance death, so a backlog means
 * something larger was wrong and the effects below (a push and an APNs session per entry)
 * should not all be attempted inside one poll. Whatever is left is still there next minute.
 */
const STRANDED_SWEEP_LIMIT = 20;

/** Set by the sweep itself; `0` makes the first call of a process always scan. */
let nextStrandedSweepAt = 0;

/**
 * Finish the completions an abandoned run left behind, and replay what it owed (GOO-685).
 *
 * THE PAIR THIS RECOVERS is (entries.status = 'enriched', pipeline_jobs.status = 'running').
 * processEntry writes the first and then calls completeJob; anything that kills the instance
 * between those two statements leaves the pair, and until now nothing looked at it again --
 * see findStrandedCompletions for why each existing sweep passes it over. The entry is on
 * the user's screen as finished, so re-running the pipeline would be wrong; what is missing
 * is only the completion, and everything processEntry does after it.
 *
 * So this finishes rather than retries. db.finishStrandedCompletion makes completeJob's own
 * once-only 'running' -> 'done' transition, which is what stops this from becoming a second
 * driver: if the run turns out to be alive, or another instance's sweep got there first,
 * the UPDATE matches nothing, this returns false, and only the winner replays the effects.
 * That is the identical contract processEntry follows when completeJob returns false.
 *
 * The effects are replayed in the same order processEntry runs them, and with the same
 * error contract: the entry is already analysed, so none of them may fail it. The
 * post-enrichment enqueue is the exception that is NOT best-effort here -- losing it means
 * the entry never gets an embedding, summaries or prompts, and nothing would notice -- so it
 * rides inside the transition's transaction rather than after it.
 *
 * Residual window, stated rather than hidden: the transition commits before the push is
 * sent, so an instance that dies in between loses the push and the trial charge for that
 * entry. That is exactly the window processEntry has always had below completeJob, and it is
 * the right way round -- the reverse order would re-send a push every time the sweep ran.
 */
export async function drainStrandedCompletions(now: number = Date.now()): Promise<number> {
  if (now < nextStrandedSweepAt) return 0;
  nextStrandedSweepAt = now + STRANDED_SWEEP_INTERVAL_MS;

  // An empty list on error, not a throw: the caller is the poll loop, and a scan that fails
  // must not skip the queue drains. The next pass tries again a minute later.
  const stranded: StrandedCompletion[] = await db
    .findStrandedCompletions(STRANDED_SWEEP_LIMIT)
    .catch((err: unknown) => {
      console.error("worker: stranded-completion scan failed", err);
      return [] as StrandedCompletion[];
    });

  let finished = 0;
  for (const s of stranded) {
    try {
      // A CHEAP SKIP, NOT THE GATE. The only thing the withdrawal decides here is
      // post_enrichment, which queueWithdrawalAction drops for a withdrawn account -- the
      // same answer drainPostEnrichment gives the message at consumption time. The completion
      // itself, the trial charge and the push are all about work that was finished BEFORE the
      // withdrawal, so stopping them would not un-collect anything; it would only leave the
      // job row inconsistent with an entry the user can already read.
      //
      // THIS READ DOES NOT DECIDE THE SEND. finishStrandedCompletion re-reads the withdrawal
      // under lock_account_for_write, inside the same transaction as the send, because that is
      // the only place the two serialise with confirmEnforcedCollectionWithdrawals: an answer
      // read out here is a snapshot, and the stamp can land between it and the commit, leaving
      // a withdrawal record that certifies "queued jobs stopped" for an account with LLM work
      // on q_post_enrichment. What survives out here is only the skip below.
      const gate = await collectionGate(s.userId);
      if (gate === "unknown") {
        // Unknown is not "proceed", even now that the decision is re-taken under the lock:
        // a database that cannot answer this read is one to come back to in a minute rather
        // than to take an account lock against. Leaving the pair costs one more pass.
        console.warn("worker: stranded completion withdrawal lookup failed, left", s.entryId);
        continue;
      }
      if (!(await db.finishStrandedCompletion(s.entryId, s.userId, s.attempt))) {
        // Someone else owns this completion -- a live run, or another instance's sweep. They
        // own the effects with it, so nothing is replayed here.
        continue;
      }
      finished += 1;
      console.warn("worker: finished a stranded completion", s.entryId, s.userId);
      // Idempotent on the entry (`where trial_counted_at is null`), so a later pass that
      // reaches it again charges nothing twice. Reported rather than silent for the same
      // reason afterCompletion reports it: a lost charge under-counts the user against the
      // free-entry gate in submit_entry.
      await db.chargeTrialOnce(s.entryId).catch((err: unknown) => {
        console.error("worker: stranded completion trial charge failed", s.entryId, err);
      });
      // Both cannot throw by contract (GOO-355).
      // GOO-620: an import never pushes (017:28-29). The charge above is a no-op for it (stamped
      // at admission) and the card below still ends. The post_enrichment message the finisher
      // sent is routed to embed-only by processPostEnrichment.
      if (s.source !== "import") await sendEntryPush(s.userId, s.entryId, "completed");
      await endLiveActivities(s.userId, s.entryId);
    } catch (err) {
      console.error("worker: stranded completion error", s.entryId, err);
    }
  }
  return finished;
}

/** The Sentry fingerprint for a poll loop stuck on anything but a dropped connection. */
const POLL_LOOP_FINGERPRINT: readonly string[] = ["worker-poll-loop-failing"];

/**
 * Count a pass that threw into runLoop's catch, and report its streak when that calls for it
 * (GOO-756). One failed pass stays a log line, as it always was: the next pass is the retry.
 *
 * A dropped connection goes into the process's one dropped-connection streak, which the
 * deletion drain adds to as well (db-transient.ts). Anything else goes into the loop's own:
 * a refused grant (42501), a failed login (28P01) or a missing relation (42P01) is a
 * different problem from a flapping pooler, so when a dropped connection turns into one of
 * those, it starts a streak of its own and is reported on its own count and age, even though
 * the connection streak has already sent its event. `pollLoop`, not `runLoop`: index.ts
 * already reports a fatal loop exit as runLoop.
 */
function reportLoopFailure(err: unknown, otherErrors: FailureStreak): void {
  const transient = isTransientConnectionError(err);
  const streak = transient ? dbConnectionStreak : otherErrors;
  const n = streak.fail();
  if (!streak.shouldEscalate()) return;
  captureError(
    err,
    { flow: "pollLoop", db_transient: String(transient), streak: String(n) },
    "error",
    transient ? DB_CONNECTION_FINGERPRINT : POLL_LOOP_FINGERPRINT,
  );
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
    "+",
    config.queues.resynthesis,
    "+",
    config.queues.renamePropagation,
  );
  // Passes that threw into the catch below for anything but a dropped connection (GOO-756);
  // dropped connections go into db-transient.ts's dbConnectionStreak. Either streak, once it
  // has lasted 30 s across at least three failed passes, means the queues are not being read,
  // and until these existed a database outage sent nothing at all, since /health never
  // queries the database. A clean pass in between does not end one; 30 s without a failure
  // does, so a pooler that is up for one pass in ten is still reported.
  const otherErrors = createFailureStreak();
  while (!stopped) {
    let processed = 0;
    try {
      processed += await drainTranscription();     // first in the chain
      processed += await drainEntryPipeline();
      processed += await drainPostEnrichment();
      processed += await drainSeedPrompts();
      processed += await drainResynthesis();
      // GOO-1031: deletes applied name events and reseals the renamed rows (rename-propagation.ts).
      processed += await drainRenamePropagation();
      // The deletion-register drain (GOO-670) runs last and its count is deliberately NOT
      // added to `processed`. Two reasons, both about not letting departed users' cleanup
      // interfere with present users' work:
      //   - `processed > 0` suppresses the idle sleep. A register row that keeps failing
      //     would be re-read every pass, so counting it would spin this loop hot against
      //     a provider that is already refusing — the sleep is what paces the retries.
      //   - it never throws (best-effort by contract), so a failure here cannot reach the
      //     catch below and cannot disturb the queue drains above.
      await drainDeletionRegister();
      // GOO-1048: re-send the resyntheses a collection withdrawal dropped, once it is lifted. Paced
      // on a clock and never throws, so, like the drains around it, it is not counted.
      await sweepOwedResynthesis();
      // GOO-1031: re-sends a message for name events left without one. Paced on a clock and never
      // throws, so it is not counted either.
      await sweepStrandedNameEvents();
      // GOO-1170: removes entry audio under a uid that no longer exists and that no entry names, once
      // quiet past the signed-upload window. Paced on a clock and never throws, so not counted.
      await sweepDeadPrefixes();
      // The stranded-completion sweep (GOO-685) is likewise NOT counted into `processed`,
      // and for the first of drainDeletionRegister's two reasons: it paces itself on a
      // clock, so counting the entries it finished would suppress the idle sleep on the one
      // pass per minute that does any work, spinning the loop against queues that are empty.
      // It is also not queue progress in the first place -- nothing it touches came off a
      // queue, which is the whole point of it.
      await drainStrandedCompletions().catch((err) => {
        console.error("worker: stranded-completion sweep failed", err);
      });
      // Confirming enforcement is not queue progress. A failure here must not
      // skip the idle sleep or retry a live message.
      await confirmEnforcedCollectionWithdrawals().catch((err) => {
        console.error("worker: withdrawal confirmation failed", err);
      });
      // The clean end of a pass, and the only place either streak ends: each returns its
      // count on the one pass that comes 30 s after its last failure, and 0 on every other.
      // The drain above may have dropped its connection in this same pass, but that failure
      // is stamped now, so this pass cannot end the streak it just added to.
      const dropped = dbConnectionStreak.succeed();
      if (dropped > 0) {
        console.log(
          "worker: database connection recovered after a streak of",
          dropped,
          "failed passes",
        );
      }
      const failed = otherErrors.succeed();
      if (failed > 0) {
        console.log("worker: poll loop recovered after a streak of", failed, "failed passes");
      }
    } catch (err) {
      console.error("worker: poll loop error", err);
      reportLoopFailure(err, otherErrors);
    }
    // A completed pass, even one whose work threw, is what /health and the Sentry check-in
    // measure. A pass that never completes (a hung await) is the failure they exist to catch.
    recordPass();
    if (processed === 0) await sleep(config.idlePollMs);
  }
  console.log("worker: stopped");
}
