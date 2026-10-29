import { withTaintScope } from "./sealing/taint.ts";
import { ENTRY_STAGE_KEYS } from "./entry-stage-keys.ts";
import { config } from "./config.ts";
import {
  chargeTrialOnce,
  claimJob,
  completeJob,
  enqueue,
  failEntryAndJob,
  StaleGenerationError,
  handOffMessage,
  getEntry,
  getEntryAudio,
  getJobStatus,
  recordTranscriptionSubmission,
  recordAudioDeleted,
  retireHeldPostEnrichment,
  setJobStage,
  sql,
  updateEntry,
  updateEntryForGeneration,
  userExists,
} from "./db.ts";
import { analysisErrorCodeFor } from "./analysis-error.ts";
import { openAudioStream, deleteAudio } from "./storage.ts";
import { submitTranscription, VendorUploadUnrecordedError } from "./assemblyai.ts";
import { cleanupStage } from "./stages/cleanup.ts";
import { analyzeStage } from "./stages/analyze.ts";
import { detectPersonsStage } from "./stages/detect-persons.ts";
import { summarizePersonsStage } from "./stages/summarize-persons.ts";
import { mapRelationshipsStage } from "./stages/map-relationships.ts";
import { forecastStage } from "./stages/forecast.ts";
import { synthesizeMemoryStage } from "./stages/synthesize-memory.ts";
import { reflectEntryStage } from "./stages/reflect-entry.ts";
import { embedStage } from "./stages/embed.ts";
import { suggestPromptsStage } from "./stages/suggest-prompts.ts";
import { suggestPartsStage } from "./stages/suggest-parts.ts";
import { isSuggestOnlySource } from "./part-suggestions/types.ts";
import {
  collectionGate,
  enqueueUnlessWithdrawn,
  registerVendorUpload,
  reserveTranscriptionSubmission,
  settleVendorSubmission,
} from "./withdrawalGate.ts";
import { summarizePartsStage } from "./stages/summarize-parts.ts";
import { detectDuplicatesStage } from "./stages/detect-duplicates.ts";
import { detectPersonDuplicatesStage } from "./stages/detect-person-duplicates.ts";
import { detectRenameCandidatesStage } from "./stages/detect-rename-candidates.ts";
import { captureError } from "./sentry.ts";
import { sendEntryPush, sendLookBackPush } from "./push-sender.ts";
import { endLiveActivities } from "./apns-sender.ts";
import { isUserGoneFkError, stageFailureLevel, stageFailureMessage, stageFailureTags } from "./stage-health.ts";
import { detectCrisisSignal } from "./crisisSignal.ts";
import { preflightEchoKeys } from "./sealing/key-preflight.ts";
import { SealingKeysUnavailableError } from "./sealing/opener.ts";
import type { Stage, StageContext } from "./stages/types.ts";
import {
  EPOCH_ABORT_REPORT_AT,
  epochAbortDelaySeconds,
  DeleteBegunError,
  isContentEpochMoved,
  startContentEpoch,
  type ContentEpoch,
} from "./stages/entry-alive-fence.ts";
import { llmContext } from "./observability.ts";
import { isUuid, mapWithConcurrency } from "./util.ts";

// Core (synchronous) stages — run before the entry is marked enriched.
const entryStages: Record<(typeof ENTRY_STAGE_KEYS)[number], Stage> = {
  cleaning: cleanupStage,
  analyzing: analyzeStage,
  detecting_persons: detectPersonsStage,
  mapping: mapRelationshipsStage,
};
export const ENTRY_STAGES: Stage[] = ENTRY_STAGE_KEYS.map((key) => entryStages[key]);

/**
 * How many times an entry is handed to a fresh, delayed message because sealing keys could not
 * be loaded for now (GOO-1139), before it fails like any other error. With the epoch-abort backoff
 * (30 s doubling to 300 s) that is about 17 minutes of outage.
 */
export const KEY_RETRY_LIMIT = 6;

// Post-enrichment stages — run off the post_enrichment queue, fire-and-forget,
// each non-fatal (a failure here does not fail the already-enriched entry).
export const POST_ENRICHMENT_STAGES: Stage[] = [
  // embed runs FIRST so ctx.embedding is available to the stages that retrieve by
  // similarity. It used to sit after synthesize-memory, which meant this entry's vector
  // did not exist yet at the moment the stage that most wants it ran. embed depends only
  // on the transcript, so moving it forward is safe; every stage here is independent and
  // individually non-fatal.
  embedStage,
  // Moved out of ENTRY_STAGES (perf audit 2026-08-13): up to 5 serial chat() calls
  // delayed the completed push by ~2-20s for cumulative profiles the user is not
  // waiting on, and — because ENTRY_STAGES is terminal — one flaky per-person call
  // failed the whole entry after cleanup+analyze+detect were already paid for. Its
  // exact sibling summarize-parts has always lived here, best-effort.
  // Ordering note: suggest-prompts DOES read persons.summary (suggest-prompts.ts
  // selects it and renders it into the prompt), and runs later in this array;
  // map-relationships and detect-person-duplicates never touch it. Keep this stage
  // ahead of suggest-prompts — it is in the serial head (SERIAL_HEAD_STAGES, below)
  // now that this array runs concurrently — so prompts are built from this entry's
  // summary rather than the previous one's.
  summarizePersonsStage,
  forecastStage,
  summarizePartsStage,
  synthesizeMemoryStage,
  // GOO-763: the entry's own IFS reflection. Needs ctx.embedding for its echoes, which the serial
  // head's embedStage sets; reads only this entry's parts, so it runs in the concurrent batch.
  reflectEntryStage,
  suggestPromptsStage,
  detectDuplicatesStage,
  detectPersonDuplicatesStage,
  detectRenameCandidatesStage,
];

// GOO-620 (decision 017 §1): the import lane, chosen per entry from entries.source.
// ALLOWLISTS, never "the take list minus X": a stage added to a take list (GOO-763's reflection
// is the first) must not reach imported past writing by default.
// - Core keys are ENTRY_STAGE_KEYS members, so every status the loop writes is an entry_status
//   value that every shipped app bundle already knows, and one parkWithdrawnMessage can reset
//   (its status whitelist in db.ts). 'embedding' is not an entry_status value, which is why
//   embed stays in post-enrichment.
// - "Reconcile" is not a stage: part reconcile runs inside analyze, person reconcile inside
//   detect-persons. Order matters: detect-persons reads ctx.analysis.parts from this same run.
// - No cleanup (017 leaves it out; its prompt repairs speech-to-text errors and would echo up to
//   20,000 characters back) and no mapping (not in 017's list).
const IMPORT_ENTRY_STAGE_KEYS: readonly (typeof ENTRY_STAGE_KEYS)[number][] = ["analyzing", "detecting_persons"];
export const IMPORT_ENTRY_STAGES: Stage[] = IMPORT_ENTRY_STAGE_KEYS.map((key) => entryStages[key]);
export const IMPORT_POST_ENRICHMENT_STAGES: Stage[] = [embedStage];
// GOO-785 (decision 020, amending 017 §4 for these classes): a suggest-only import (a journal
// export) runs the same core lane, but analyze writes no part, and post-enrichment adds
// suggest-parts, which writes candidates the user confirms or declines. Chosen from the import's
// class, entry_imports.source_kind, which getEntry reads with its one join: the class never picks
// the CORE lane (every status written is still an entry_status value), only this list. Still an
// allowlist; nothing from the take list reaches it.
export const SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES: Stage[] = [embedStage, suggestPartsStage];

/** The post-enrichment list an entry's row picks: the take's, the import's, or the suggest-only import's. */
function postEnrichmentStagesFor(entry: { source?: "take" | "import"; import_source_kind?: string | null }): Stage[] {
  if (entry.source !== "import") return POST_ENRICHMENT_STAGES;
  return isSuggestOnlySource(entry.import_source_kind) ? SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES : IMPORT_POST_ENRICHMENT_STAGES;
}

export interface ProcessResult {
  /**
   * `retry` means: do NOT retire this message, leave it for visibility-timeout
   * redelivery. It exists for two cases — a re-owned entry whose replacement message could
   * not be enqueued, and (GOO-1040) a post-enrichment delivery whose entry's delete was
   * cancelled while it was being skipped, so cancel_entry_delete counted it as queued. Both entry-pipeline and post-enrichment retire unconditionally
   * otherwise, so without it a transient pgmq failure silently discards the work.
   *
   * `handed-off` means the opposite: the leased message has ALREADY been retired, in the
   * same transaction that enqueued its replacement (`handOffMessage`). The drain must not
   * retire it a second time.
   *
   * `deferred` (GOO-1040, entry pipeline only): a delete was begun on the account mid-run and a
   * write fence refused (DeleteBegunError). Like `withdrawn`, it carries the claimed attempt and
   * owner, and the drain releases the job and re-sends the delivery.
   */
  status: "done" | "skipped" | "failed" | "retry" | "handed-off" | "withdrawn" | "deferred";
  error?: string;
  attempt?: number;
  ownerId?: string;
}

/**
 * How many of POST_ENRICHMENT_STAGES run serially, in order, before the rest run
 * concurrently. Three data dependencies among these stages, all from the ordering
 * notes on POST_ENRICHMENT_STAGES above:
 *   - ctx.embedding: embedStage (index 0) writes it; the similarity consumers read it.
 *   - persons.summary: summarizePersonsStage (index 1) writes it; suggest-prompts
 *     reads it (selects persons.summary and renders it into the prompt).
 *   - parts.summary: summarizePartsStage writes it; suggest-prompts reads it the same
 *     way (selects parts.summary and renders it into the prompt).
 * The first two are handled by keeping embedStage and summarizePersonsStage in this
 * serial head — SERIAL_HEAD_STAGES stays 2, not 3, because summarizePartsStage is by
 * far the longest stage here (up to 5 serial per-part LLM calls), and serializing it
 * would gut the concurrency win this file exists to get. The third dependency is
 * handled the other way round instead: suggestPromptsStage is pulled out of the
 * concurrent batch and run as a SERIAL TAIL, alone, after the whole batch (including
 * summarizePartsStage) finishes — see the stages.filter split in processPostEnrichment.
 */
const SERIAL_HEAD_STAGES = 2;

/**
 * Guard the two env vars that make an AssemblyAI submission *recoverable*, both of
 * which default to "" under this codebase's fail-closed convention (config.ts) and
 * neither of which AssemblyAI validates for us:
 *
 *   PUBLIC_WEBHOOK_BASE          — without it the callback URL is a bare
 *                                  "/webhooks/transcription?..." that AssemblyAI can
 *                                  never reach, so the completion callback is lost.
 *   TRANSCRIPTION_WEBHOOK_SECRET — without it the callback carries an empty secret,
 *                                  which handleTranscriptionWebhook's fail-closed
 *                                  authorizeWebhook rejects with a 401.
 *
 * Either way the submission is money spent on a transcript that can never be
 * delivered, and processTranscription would have already deleted the only copy of the
 * user's audio by then, leaving the entry to be failed by the reconcile sweep ~20
 * minutes later. Throwing instead routes the job into the existing retry path
 * (drainTranscription leaves the pgmq message for VT redelivery) so the work survives
 * until the deploy is fixed, and names the offending env var(s) in the message.
 *
 * Pure + exported so the message contract is unit-testable without mutating config.
 */
export function assertTranscriptionCallbackConfigured(webhookBase: string, webhookSecret: string): void {
  const missing: string[] = [];
  if (webhookBase.trim() === "") missing.push("PUBLIC_WEBHOOK_BASE");
  if (webhookSecret.trim() === "") missing.push("TRANSCRIPTION_WEBHOOK_SECRET");
  if (missing.length === 0) return;
  throw new Error(
    `transcription: ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not configured — ` +
      "refusing to submit audio to AssemblyAI, because its completion webhook could never be " +
      "received/authorized and the uploaded audio is deleted right after submission. " +
      "Set the missing env var(s) on the worker.",
  );
}

/**
 * Transcription stage: download the uploaded WAV, submit it to AssemblyAI with a
 * webhook callback, delete the Storage object, and leave the entry in 'transcribing'
 * awaiting the webhook (handleTranscriptionWebhook writes the transcript + enqueues
 * entry_pipeline). Throwing here leaves the pgmq message for VT redelivery.
 *
 * Idempotent against a REDELIVERY of an already-submitted job (audio_path null +
 * transcript_provider_id set) — see the check inside for why a null audio_path
 * alone must not be treated as "audio missing".
 */
export async function processTranscription(
  entryId: string,
  userId: string,
  generation: number | null = null,
  msgId: number | null = null,
): Promise<ProcessResult> {
  // The claim IS the reservation for the irreversible step below (GOO-659).
  //
  // Two workers can hold the same take at once: a visibility-timeout redelivery, or a
  // claim_anonymous_data handoff whose replacement becomes visible while the original is
  // still leased. Both would open the audio and submit it to AssemblyAI, billing two
  // transcriptions and leaving one of the two webhooks addressed to a provider id the entry
  // no longer holds. Every guard before this was a snapshot taken BEFORE the submit, which
  // is the wrong side of an operation that cannot be undone.
  //
  // Claiming at the message's generation makes the reservation atomic instead: the claim
  // advances the number in the same statement that tests it, so the first worker wins and
  // the second is refused before it opens the stream. Retiring the refused one is safe
  // because recover_unsubmitted_transcriptions (20260920000018) now retries a take whose
  // worker died before submitting -- without that sweep this tightening would strand any
  // run that crashed between claiming and submitting, since redelivery could no longer
  // re-claim it.
  const claim = await claimJob(entryId, generation);
  if (!claim) return { status: "skipped" };

  const info = await getEntryAudio(entryId);
  // A claim can land while THIS message is leased -- claim_anonymous_data deletes and
  // re-sends q_transcription, and a re-send cannot reach a message pgmq.read already holds.
  // So the replacement is visible to another worker while this run is still going, and
  // both would submit the same audio to AssemblyAI and bill two transcriptions. The entry
  // row is the one thing correct on both sides of a claim: if it has moved, this run is the
  // stale one and the replacement owns the work.
  // The empty-owner case is excluded from the comparison, not folded into it. readJobs
  // defaults a MISSING or malformed user_id to "", and this drain validates only the ENTRY
  // id -- so for a valid-entry message with a broken owner field this test was always true,
  // and a perfectly good take was retired without ever being submitted. The entry row is
  // the authority on both sides of a claim, so no usable payload owner means "trust the
  // row", not "hand it away".
  //
  // Deliberately `!== ""` rather than isUuid: a non-empty owner that simply does not match
  // IS a real mismatch and must still hand off. Only the absent case is exempt.
  if (info && userId !== "" && info.userId !== userId) {
    // Hand the message over rather than dropping it. Returning `skipped` made the drain
    // retire the leased message, and the claim that re-owned the entry CANNOT have
    // replaced it -- pgmq.read had already handed it out. With audio_path still set and no
    // provider id, the take was then left with no message driving it; it is recoverable
    // now that recover_unsubmitted_transcriptions exists, but only after the sweep's
    // timeout, and only because that sweep landed in this same branch. An atomic handoff
    // makes the replacement exist in the transaction that retires this one.
    if (msgId !== null) {
      const handed = await handOffMessage(
        config.queues.transcription,
        msgId,
        generation === null
          ? { entry_id: entryId, user_id: info.userId }
          : { entry_id: entryId, user_id: info.userId, generation: claim.attempt },
      ).then(
        () => true,
        () => false,
      );
      console.warn("worker: take re-owned mid-run, handed to the new owner", entryId, info.userId);
      // `retry` keeps the leased message when the handoff failed: it is then the only copy.
      return { status: handed ? "handed-off" : "retry" };
    }
    console.warn("worker: take re-owned mid-run, leaving it to the replacement", entryId, info.userId);
    return { status: "skipped" };
  }
  if (info && userId === "") {
    console.warn("worker: transcription payload owner missing, using the entry row", entryId, info.userId);
  }
  if (!info?.audioPath) {
    // audio_path is cleared as the LAST step of a successful submission
    // (below, right before the object is deleted) — so a null audio_path does
    // NOT always mean "never submitted". If transcript_provider_id is set, an
    // earlier attempt already submitted this audio to AssemblyAI, and we are
    // seeing a REDELIVERY: retireMessage failed, or the Cloud Run instance
    // recycled between that update landing and the retire call. claimJob
    // re-admits it (it excludes only the terminal 'done'/'failed', and this job
    // is 'running' — it was claimed, not failed), and without this check we would
    // wrongly fail a healthy in-flight entry — then the AssemblyAI webhook,
    // which only accepts entries still in 'transcribing'
    // (handleTranscriptionWebhook), would discard the real transcript it
    // already produced, with the audio already deleted: permanent loss.
    // Treat this as already-done so pgmq retires the message, WITHOUT
    // re-submitting to AssemblyAI and WITHOUT touching the entry or job
    // status — the entry is left exactly as the earlier successful attempt
    // left it, still awaiting its webhook.
    if (info?.transcriptProviderId) {
      return { status: "done" };
    }
    const err = new Error("audio_path missing");
    captureError(err, { flow: "processTranscription", entryId, userId });
    // Guarded on the entry still being 'transcribing'. This path never claimed a job, so
    // it has no generation to compare -- but reanalyze_entry moves the entry to 'received'
    // as part of the same reset, so the status IS the generation from here. Without it a
    // stale run could fail the entry the retry is about to work on, and claimJob would then
    // skip the message that RPC just enqueued.
    // owner + status + GENERATION. This path does claim a job, and submit_audio_entry
    // re-admits a failed entry by putting it back to 'transcribing' with a fresh job -- so
    // owner and status alone still match after a re-admit, and a stale worker would fail
    // the new attempt. The generation is what distinguishes them.
    const applied = await failEntryAndJob(entryId, "audio_missing", "audio_path missing", {
      owner: userId,
      entryStatus: "transcribing",
      attempt: claim.attempt,
    }).catch((err: unknown) => {
      if (err instanceof StaleGenerationError) return false;
      throw err;
    });
    if (!applied) {
      console.warn("worker: transcription terminal write was stale, leaving the entry", entryId);
      return { status: "skipped" };
    }
    return { status: "failed", error: "audio_path missing" };
  }

  // Checked HERE — after the redelivery guard above, before the download/submit/delete
  // sequence. Not at the top of the function: an already-submitted redelivery (which
  // returns early above) must still be able to retire its message on a misconfigured
  // worker, or a healthy in-flight entry would loop to maxAttempts and be wrongly
  // failed. This is the last point at which nothing irreversible has happened yet.
  assertTranscriptionCallbackConfigured(config.publicWebhookBase, config.transcriptionWebhookSecret);

  // Last check before the upload, which deletes the audio once AssemblyAI accepts it.
  //
  // A RESERVATION rather than a read, because a read cannot make this claim true. The
  // drain's gate is a snapshot from before this function, and so was this one: a
  // withdrawal committing between the select and submitTranscription would still have
  // sent the audio to AssemblyAI. No lock can be held across the upload, so the
  // reservation closes the race from the other end — it re-checks the withdrawal and
  // re-stamps this run's claimed job in one transaction under lock_account_for_write, the
  // lock withdraw_account_processing itself takes. Either the withdrawal is already
  // committed and is seen here, or it commits after and finds an in-flight submission on
  // the record, which confirmEnforcedCollectionWithdrawals refuses to stamp over.
  // `unknown` leaves the message leased rather than uploading while the read failed.
  const submitGate = await reserveTranscriptionSubmission(entryId, info.userId, claim.attempt);
  if (submitGate === "unknown") return { status: "retry" };
  if (submitGate === "stop") return { status: "withdrawn", attempt: claim.attempt, ownerId: info.userId };
  // The take was RE-OWNED while this run was getting here, at the generation it claimed.
  //
  // Retiring this message — which is what `skipped` does — would be the second time that
  // mistake was made in this function: the entry-owner branch above already had to stop
  // doing it and hand off instead. A claim re-owns `pipeline_jobs` and re-sends the queue
  // rows naming the anonymous uid, but `pgmq.read` had already handed THIS row out, so no
  // replacement exists for it (20260920000010 says as much in its own comment). Dropping it
  // leaves an entry at 'transcribing' with its audio still in Storage, no provider id, and
  // nothing driving it until recover_unsubmitted_transcriptions' 45 minutes elapse.
  //
  // The generation is this run's own: the reservation answers `moved` only while the job's
  // attempt still matches, so `claim_anonymous_data` — which rewrites `user_id` and leaves
  // `attempt` alone — has not moved the number the replacement must name.
  if (submitGate === "moved") {
    const current = await getEntry(entryId);
    const newOwner = current?.user_id;
    if (msgId !== null && newOwner !== undefined && newOwner !== info.userId) {
      const handed = await handOffMessage(config.queues.transcription, msgId, {
        entry_id: entryId,
        user_id: newOwner,
        generation: claim.attempt,
      }).then(
        (ok) => ok === true,
        () => false,
      );
      console.warn("worker: take re-owned before the submit, handed to the new owner", entryId, newOwner);
      // `retry` keeps the leased message when the handoff failed: it is then the only copy.
      return { status: handed ? "handed-off" : "retry" };
    }
    // No message to hand over, or the owner could not be re-read. Keep the lease rather
    // than retire it — leaving it is recoverable, and every other outcome here is not.
    console.warn("worker: take re-owned before the submit, leaving the message leased", entryId);
    return { status: "retry" };
  }
  // The job moved to a NEWER GENERATION while this run was getting here — a reanalysis
  // reset it, a park released it, or recover_unsubmitted_transcriptions did. Its
  // replacement owns the take now, and the guarded write after the upload would match
  // nothing anyway.
  if (submitGate === "stale") return { status: "skipped" };

  // Opened, not downloaded: the bytes flow from Storage straight into the upload and are
  // never all resident at once. The object is still untouched at this point, so a failure
  // anywhere in the transfer redelivers and re-reads it.
  const audio = await openAudioStream(info.audioPath);
  const webhookUrl = `${config.publicWebhookBase}/webhooks/transcription?entry_id=${entryId}`;
  // Captured from the recorder hook rather than returned, so the bookkeeping below can
  // retire the row this run wrote without submitTranscription having to know about the
  // register at all. A null url means the upload never completed (and there is nothing at
  // the vendor to retire) or the hook never fired.
  //
  // An object rather than two `let`s so the catch below reads the values that the hook
  // actually wrote: TypeScript's control-flow analysis does not follow assignments made
  // inside a callback, and would narrow a plain `let` back to `null` at the very point the
  // recovery has to look at it.
  const vendorUpload: { url: string | null; recorded: boolean } = { url: null, recorded: false };
  let transcriptId: string;
  try {
    transcriptId = await submitTranscription(
      audio.body,
      webhookUrl,
      config.transcriptionWebhookSecret,
      audio.contentLength,
      // Awaited inside submitTranscription, between /v2/upload and /v2/transcript. This is
      // the window where AssemblyAI holds the recording and the database has no handle for
      // it; see the hook's call site for the whole argument. A throw here leaves the message
      // leased and never reaches the create request, which is the intended fail-closed shape.
      async (uploadUrl) => {
        vendorUpload.url = uploadUrl;
        // The entry anchor is what lets the row follow a claim: claim_anonymous_data
        // re-owns entries but not deletion_register, so `user_id` alone names an account
        // that may be deleted by the time anyone counts residue.
        await registerVendorUpload(info.userId, uploadUrl, entryId);
        vendorUpload.recorded = true;
      },
    );
  } catch (err) {
    // The fail-closed abort stands — this catch does not resume the submission, it only
    // stops the run from taking the one handle to an existing vendor copy down with it.
    //
    // `/v2/upload` has already returned by the time the recorder runs, so AssemblyAI holds
    // the complete recording; the create request never went out, so no transcript id exists
    // and `entries.transcript_provider_id` stays null. AssemblyAI publishes no list-uploads
    // endpoint, so nothing can ENUMERATE what this run uploaded: the redelivery simply
    // uploads ANOTHER copy — audio_path is still set and recordTranscriptionSubmission never
    // ran — and every aborted attempt adds one more orphan. What the row's `entry_id`
    // (20260923000013) buys is not recovery but attribution: the copy is counted as residue
    // against whoever owns the entry, including an account that inherited it from a claim.
    //
    // The timing is the whole point. `confirmOneCollectionWithdrawal`'s in-flight-submit
    // clause shields this entry only while `j.updated_at > now() - interval '45 minutes'`;
    // once the entry finally succeeds or fails past the ceiling, that clause stops matching
    // and the next pass stamps effective_at with `unerased_vendor_copies = 0` over copies
    // still at the vendor. Deferring this write to a later sweep is therefore the same as
    // not doing it.
    //
    // The retry is the same insert that just failed, and it is
    // `on conflict (artifact_kind, artifact_ref) do nothing`, so repeating it is safe. If it
    // fails too, the url goes to the log and to Sentry — evidence for residue accounting
    // only, never a handle for erasure: there is no delete for a bare upload.
    const url = err instanceof VendorUploadUnrecordedError ? err.uploadUrl : vendorUpload.url;
    if (url !== null && !vendorUpload.recorded) {
      await registerVendorUpload(info.userId, url, entryId).catch((again: unknown) => {
        console.error("worker: vendor upload left unrecorded at AssemblyAI", entryId, url, again);
        captureError(again, { flow: "registerVendorUpload", entryId, userId: info.userId, uploadUrl: url });
      });
    }
    throw err;
  }
  // Persist the provider id (dedicated column) so the completion webhook and the
  // reconciliation sweep can correlate the callback back to this entry, and clear
  // audio_path BEFORE the irreversible delete below. If the delete ran first and
  // this update then threw, pgmq would redeliver the message, claimJob would
  // re-admit it, and getEntryAudio would still return the original (never-cleared)
  // audioPath — so openAudioStream would re-run against an already-deleted object and
  // fail permanently, even though AssemblyAI may already hold/complete the
  // transcript. Persisting first makes the submission durable before we touch the
  // object, so a retry after this point only has to (re-)delete, not re-download.
  //
  // Guarded on the audio_path this run opened. submit_audio_entry can re-admit the entry
  // during the upload above, putting a NEW recording at a new path into 'transcribing'; an
  // unconditional write would clear that take's audio_path and install this run's provider
  // id over it, so the replacement reads as already-submitted and the new recording is
  // deleted with nothing holding its transcript.
  const recorded = await recordTranscriptionSubmission(entryId, info.audioPath, transcriptId, claim.attempt);
  // Runs on BOTH outcomes, and the `false` one is the reason it exists.
  //
  // A refused write used to end the run with the transcript id only ever held in this local
  // variable. AssemblyAI transcribes the recording regardless — the create already
  // succeeded — so the take was billed, produced, and left with no row anywhere pointing at
  // it: not on the entry, not in the deletion register, which meant the deletion drain
  // could not erase it and every withdrawal-readiness clause read the account as having
  // nothing at the vendor. The withdrawal drain parking a live mid-upload run is the way
  // that happens on purpose (it advances the generation this predicate is guarded on), so
  // the losing branch is exactly the branch an enforced withdrawal produces.
  //
  // RETRIED IN THIS RUN, because no later delivery and no sweep can do it instead.
  //
  // This used to be an afterCompletion call whose `false` nobody read, which made a failed
  // settle indistinguishable from an optional effect. It is not one. Neither of the two
  // routes back here exists:
  //   * the redelivery of this very message hits the already-submitted early return above
  //     (audio_path null + provider id set) and returns `done` without touching the books —
  //     and on the `recorded === false` branch it does not even get that far, because the
  //     guard that refused the write is the guard claimJob re-tests, so the delivery is
  //     refused as a superseded generation;
  //   * a sweep cannot find the work: `deletion_register` is keyed on
  //     `(artifact_kind, artifact_ref)` with no entry_id, so nothing can look up what this
  //     run uploaded, and AssemblyAI publishes no list-uploads endpoint.
  // The same reason registerVendorUpload's own recovery retries inside this run one step
  // earlier, and the same transient failures — a deadlock, a lock_timeout on
  // lock_account_for_write, a pooled connection dropped, pool exhaustion at max: 5 — which a
  // second attempt moments later wins. The settle is idempotent by construction (the
  // transcript insert is on-conflict, the upload delete is keyed on a url), so repeating it
  // is free.
  //
  // It still must not throw, which is why this is a report and not a rejection: the call
  // sits between the entry write and deleteAudio below with audio_path already null, so an
  // escaping rejection would strand the Storage object for good. See settleVendorSubmission
  // for that trade.
  //
  // `entryId` as well as the owner, because `info.userId` is a read from BEFORE the network
  // upload and a claim can invalidate it mid-flight: it re-owns the entry and its job, leaves
  // `attempt` alone, deletes the anonymous source account, and does not move
  // `deletion_register` rows. The settle re-reads the owner under that account's lock and
  // files the transcript there; the pre-upload uid is still passed separately because the
  // upload row this run wrote carries it and nothing else matches it.
  await settleVendorSubmissionOrReport(entryId, info.userId, vendorUpload.url, transcriptId, recorded);
  if (!recorded) {
    // The entry moved on: this upload is the orphan. Do NOT delete the object -- it is no
    // longer the one this run read, and the run that owns it still needs it.
    console.warn("worker: take was re-admitted during upload, leaving the new one alone", entryId);
    return { status: "skipped" };
  }
  // Residency ends here — AssemblyAI now holds it. Only a confirmed delete is timed (GOO-596).
  if (await deleteAudio(info.audioPath)) await recordAudioDeleted(entryId, info.audioPath, transcriptId);
  return { status: "done" }; // "done" = submitted; the webhook completes it
}

/**
 * How many times the vendor settle is attempted before the run gives up on it.
 *
 * Bounded, and bounded low. The retries sit between the entry write and `deleteAudio`, so
 * looping holds the pgmq lease open and delays the only deletion of the user's recording
 * this run will ever do; and every failure reachable here is transient
 * (`reserveTranscriptionSubmission` answers `unknown` on a database error and never reaches
 * the upload, so a wholly-down database does not get this far). Three rather than
 * registerVendorUpload's two only because this one is not running inside the upload/create
 * gap, where each extra round holds an unreferenced copy at the vendor for longer.
 *
 * No backoff, for the reason that constant gives: a deadlock victim is told after the
 * conflicting transaction has already rolled back, and sleeping helps only the one failure —
 * pool exhaustion — that a longer wait does not reliably fix either.
 *
 * Exported so the test can pin the bound rather than a literal.
 */
export const VENDOR_SETTLE_ROUNDS = 3;

/**
 * Close the vendor books for a submission AssemblyAI has already accepted, retrying in the
 * run and reporting — never throwing — when the retries are spent.
 *
 * Returns whether it settled. The one call site deliberately does not branch on it — the
 * run carries on either way, because both alternatives are worse than the residue: throwing
 * strands the Storage object (audio_path is already null by then), and keeping the message
 * leased only burns deliveries against a generation claimJob will refuse. The answer is
 * returned rather than dropped so that a future caller in a position to act on it does not
 * have to rediscover which of the two failures it is looking at.
 *
 * THE TWO EXHAUSTED OUTCOMES ARE NOT THE SAME SIZE, so they are not reported at the same
 * level:
 *   * `recordedOnEntry` — `entries.transcript_provider_id` holds the id, so the transcript
 *     is still reachable by the entry-anchored readiness clause and the deletion drain can
 *     still erase it. What is lost is the retirement of the `assemblyai_upload` row, which
 *     confirmOneCollectionWithdrawal counts into `unerased_vendor_copies` unconditionally
 *     and no drain ever clears: a healthy submission reported as permanent residue.
 *     Over-reporting is the safe direction — `warning`, not silence, because it is
 *     permanent.
 *   * refused — the id is on no row anywhere. The entry does not hold it, the register row
 *     was not written, and `confirmOneCollectionWithdrawal`'s backfill only reaches ids that
 *     ARE on an entry. AssemblyAI keeps transcribing and keeps the result; nothing this
 *     worker can send will ever erase it, and the id exists only in this frame. That is an
 *     `error`, and the log line plus the Sentry tag are the last places it is written down.
 */
async function settleVendorSubmissionOrReport(
  entryId: string,
  registeredUnder: string,
  uploadUrl: string | null,
  transcriptId: string,
  recordedOnEntry: boolean,
): Promise<boolean> {
  let last: unknown;
  for (let round = 0; round < VENDOR_SETTLE_ROUNDS; round += 1) {
    try {
      await settleVendorSubmission(entryId, registeredUnder, uploadUrl, transcriptId, recordedOnEntry);
      return true;
    } catch (err) {
      last = err;
      console.warn("worker: vendor settle failed, retrying before the run returns", entryId, round + 1, err);
    }
  }
  console.error(
    recordedOnEntry
      ? "worker: vendor settle exhausted, the upload row stays outstanding against this account"
      : "worker: vendor settle exhausted, AssemblyAI holds a transcript no row can name",
    entryId,
    transcriptId,
    uploadUrl,
  );
  captureError(
    last,
    {
      flow: "settleVendorSubmission",
      entryId,
      userId: registeredUnder,
      transcriptId,
      uploadUrl: uploadUrl ?? undefined,
      recordedOnEntry: recordedOnEntry ? "true" : "false",
    },
    recordedOnEntry ? "warning" : "error",
  );
  return false;
}

/**
 * Run a side effect that happens AFTER the entry is enriched and the job is completed,
 * where a rejection must not be allowed to fail the entry.
 *
 * Failure is reported at `warning` rather than swallowed. These calls are not optional —
 * losing one has a real consequence — but that consequence is smaller than telling a user
 * their finished entry failed, and the queue has already treated the job as done, so there
 * is nothing left to retry into.
 *
 * Returns whether the effect succeeded, so a caller can branch on it. Never throws:
 * captureError is itself guarded.
 */
async function afterCompletion(
  flow: string,
  entryId: string,
  userId: string,
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    captureError(err, { flow, entryId, userId }, "warning");
    return false;
  }
}

/**
 * GOO-1040: the epoch a stage runs again under after a moved epoch aborted its write: read for the
 * entry's owner NOW, not for `ctx.userId`. A claim that re-owned the entry mid-run moves the stage's
 * writes to the destination (writeUnderEntryOwner), so the epoch they are checked against must be
 * the destination's. A failed or empty read keeps the uid the run started under.
 */
async function epochForEntryOwner(ctx: StageContext): Promise<ContentEpoch> {
  const owner = (await getEntry(ctx.entryId).catch(() => null))?.user_id ?? ctx.userId;
  return startContentEpoch(sql, owner);
}

const sameEpoch = (a: ContentEpoch | undefined, b: ContentEpoch): boolean =>
  a !== undefined && a.userId === b.userId && a.value === b.value;

/**
 * Run one entry-pipeline stage under its fence. The stages that write text read from more than
 * this entry (analyze, detect-persons and mapping read the parts roster, which carries other
 * entries' descriptions) write through writeUnderEntryOwner, which re-reads the content epoch
 * under the account lock. A moved epoch rolls the write back, so the stage is run again, from
 * its reads, under the epoch as it is now: the entry is the user's own live take and must not
 * be failed for a delete of another one.
 *
 * NO COUNT BOUND, on purpose. A bound turned the third delete of another entry during a long
 * analyze into a terminal failure of this take. Each re-run instead needs the epoch to have really
 * advanced (a delete committed, or a claim moved the entry to another account), so the loop ends
 * when the user stops deleting: an entry can be deleted once, and begin_entry_delete refuses this
 * one while it runs. An abort that no such change explains is not a delete, and fails the stage
 * like any other error rather than looping.
 */
async function runEntryStage(stage: Stage, ctx: StageContext): Promise<void> {
  for (;;) {
    try {
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId, origin: "entry_pipeline" },
        () => stage.run(ctx),
      );
      return;
    } catch (err) {
      // A begun delete is not a moved epoch to wait out: re-running the stage would send the model
      // the derived text the gate keeps from it. processEntry releases the job instead.
      if (!isContentEpochMoved(err) || err instanceof DeleteBegunError) throw err;
      const fresh = await epochForEntryOwner(ctx);
      if (sameEpoch(ctx.contentEpoch, fresh)) throw err;
      console.warn("pipeline: content epoch moved during a stage, running it again", ctx.entryId, stage.name);
      ctx.contentEpoch = fresh;
    }
  }
}

/**
 * Process one entry through the pipeline. Idempotent: a stale redelivery of an
 * already-finished job is skipped. Failures are recorded on the entry + job and
 * are terminal (the caller retires the message).
 */
export function processEntry(
  entryId: string,
  userId: string,
  stagesOverride?: Stage[],
  msgId: number | null = null,
  generation: number | null = null,
  keyRetries = 0,
): Promise<ProcessResult> {
  // One taint scope for the run (GOO-1146): the transcripts read below taint every stage after.
  return withTaintScope(() => processEntryInScope(entryId, userId, stagesOverride, msgId, generation, keyRetries));
}

async function processEntryInScope(
  entryId: string,
  userId: string,
  stagesOverride: Stage[] | undefined,
  msgId: number | null,
  generation: number | null,
  keyRetries: number,
): Promise<ProcessResult> {
  // The owner is read BEFORE the claim, not after. claimJob increments attempt, so a stale
  // message that claims first bumps the generation out from under the destination's run --
  // whose guarded stage and completion writes then match nothing, discarding a full
  // pipeline's work and forcing yet another replacement. Reading first means a message that
  // is going to be handed back never touches the generation at all.
  const entry = await getEntry(entryId);
  if (!entry) return { status: "skipped" }; // entry deleted
  // GOO-620: the lane comes from the row, never the payload. Every producer and recovery path
  // sends only {entry_id, user_id, generation}, and entries.source never changes after insert
  // (the claim re-owns user_id only), so this pre-claim read holds for the whole run.
  const imported = entry.source === "import";
  const stages = stagesOverride ?? (imported ? IMPORT_ENTRY_STAGES : ENTRY_STAGES);
  if (entry.user_id !== userId && msgId !== null) {
    // This message's own generation: nothing has claimed, so the job has not moved.
    const handed = await requeueEntryPipeline(entryId, entry.user_id, msgId, generation);
    console.warn("pipeline: entry re-owned before the claim, handed back", entryId, entry.user_id);
    return { status: handed ? "handed-off" : "retry" };
  }

  // Claiming AT the generation this message was enqueued for. A mismatch means the job has
  // moved on since -- a reanalysis reset it, or the sweep recovered it -- so this delivery
  // is redundant work whose guarded writes would all match nothing anyway. Refusing the
  // claim is what stops it paying for a full stage list first (GOO-659). Null skips the
  // check, for messages queued before the generation was carried.
  const claim = await claimJob(entryId, generation);
  if (!claim) return { status: "skipped" }; // already done, or a superseded generation

  // The owner claimJob just read, not the getEntry snapshot. A claim_anonymous_data
  // that lands between those two would otherwise run the paid stages for a
  // destination that has already withdrawn.
  const entryGate = await collectionGate(claim.ownerId);
  if (entryGate === "unknown") return { status: "retry" };
  if (entryGate === "stop") return { status: "withdrawn", attempt: claim.attempt, ownerId: claim.ownerId };

  // The OWNER comes from the entry row, not from the queued payload.
  //
  // claim_anonymous_data re-owns an anonymous account's entries and rewrites the queued
  // messages that still name it (20260920000010). What it cannot reach is a message a
  // worker has ALREADY leased via pgmq.read — that payload is in this process's memory,
  // holding a uid the claim is about to delete. Trusting it would charge the trial and the
  // cost telemetry to a non-existent account, and enqueue post_enrichment under it, where
  // the FK-backed writes fail. The entry row moved inside the claim's transaction, so it is
  // the one source that is correct on both sides of the claim.
  //
  // Same reasoning as the transcription webhook, which already sources the uid this way
  // (index.ts) rather than taking it from the request.
  // From the CLAIM, not the pre-claim snapshot. claimJob reads the owner in the same
  // statement that claims, so a claim_anonymous_data commit landing between the snapshot
  // above and the claim cannot leave this run holding the anonymous uid while it works on
  // the destination's job -- which would write under the wrong account AND advance the
  // generation out from under the destination's own replacement message (GOO-659).
  const owner = claim.ownerId;
  if (owner !== userId && msgId !== null) {
    // Hand it back rather than carry on under the new owner.
    //
    // drainEntryPipeline groups a batch by the owner it resolved BEFORE dispatch, and that
    // resolution is a snapshot: a claim committing between it and this run leaves this
    // message grouped under the anonymous uid while the destination's own messages sit in a
    // different group. Both then resolve to the destination here and run concurrently --
    // exactly the same-user overlap the grouping exists to prevent, and the one the
    // per-user summary stages and the Live Activity end-of-batch push are not built for.
    //
    // A fresh message is re-grouped correctly on its next read, and the handoff retires
    // this one in the same transaction. Nothing is marked failed: the run simply has not
    // happened yet, which is true.
    // The claim already advanced the generation, so the replacement must name the number
    // the row holds NOW -- passing this message's original would make the handoff its own
    // stale message and the drain would retire the work instead of doing it.
    const handed = await requeueEntryPipeline(entryId, owner, msgId, claim.attempt);
    console.warn("pipeline: entry re-owned since enqueue, handed back", entryId, owner);
    return { status: handed ? "handed-off" : "retry" };
  }
  if (owner !== userId) {
    console.warn("pipeline: entry re-owned since enqueue, using the entry row", entryId, owner);
  }

  // entries.transcript is nullable since the audio-first path (see EntryRow), and the
  // enrichment stages genuinely must not run without one — every stage interpolates
  // ctx.transcript into an LLM prompt, so a null would be stringified into a prompt
  // and burn real money analyzing the word "null". Nothing should enqueue
  // entry_pipeline before a transcript exists (submit_entry inserts one;
  // handleTranscriptionWebhook writes one BEFORE enqueueing), so a null here means
  // that invariant broke — fail the entry loudly and terminally, exactly like any
  // other stage failure, rather than papering over it with a non-null assertion.
  if (entry.transcript === null) {
    const message = "transcript missing";
    captureError(new Error(message), { flow: "processEntry", entryId, userId: owner });
    // One guarded transaction rather than two loose writes. The entry update and the job
    // update must agree, and BOTH must be conditional on this run still being the current
    // one: reanalyze_entry can reset the job and enqueue a retry while this run is in
    // flight, and a stale terminal write would then overwrite the new run's status and
    // notify the user about a failure that no longer applies. The user-visible effects
    // below happen only when the guarded transition actually landed.
    // Only a STALE generation becomes false here. A transient database error must not be
    // read as "another run owns this" -- that returns skipped, the drain retires the only
    // message, and the entry is left unfinished with nothing to retry into. Let it throw:
    // the drain's catch leaves the message for visibility-timeout redelivery.
    const applied = await failEntryAndJob(entryId, "transcript_missing", message, {
      owner,
      attempt: claim.attempt,
    }).catch((err: unknown) => {
      if (err instanceof StaleGenerationError) return false;
      throw err;
    });
    if (!applied) {
      console.warn("worker: terminal write was stale, another run owns this entry", entryId);
      return { status: "skipped" };
    }
    if (!imported) await sendEntryPush(owner, entryId, "failed");
    await endLiveActivities(owner, entryId);
    return { status: "failed", error: message };
  }

  const ctx: StageContext = {
    // The generation this run claimed, so a stage's own writes to `entries` can be
    // conditioned on it rather than landing after the run that superseded this one.
    attempt: claim.attempt,
    entryId,
    // The stages and the LLM cost telemetry bill this uid; it has to be the owner, not the
    // payload, or a claim that lands mid-flight attributes the work to a deleted account.
    userId: owner,
    transcript: entry.transcript,
    cleanedTranscript: entry.cleaned_transcript,
    // GOO-785: analyze skips its part write for a suggest-only import. Read pre-claim with the
    // lane, and for the same reason: the batch's class never changes after admission.
    importSourceKind: entry.import_source_kind ?? null,
    // GOO-1040: read after the claim and before any stage reads the journal (runEntryStage).
    contentEpoch: await startContentEpoch(sql, owner),
  };

  try {
    // The keys the echo checks will open with, before any paid stage: an outage then hands the
    // entry off (the catch below) without having paid for a model call (GOO-1139 review). Not for
    // a crisis entry: its flow needs no key to finish, and must not wait on one.
    if (!detectCrisisSignal([entry.transcript, entry.cleaned_transcript]).detected) await preflightEchoKeys(owner);
    for (const stage of stages) {
      await setJobStage(entryId, stage.name, claim.attempt);
      // Checked at every stage boundary, BEFORE the stage runs. A superseded run used to
      // carry on through the whole list, paying for each LLM call, and only have its job
      // writes rejected at the end; the entry writes were not guarded at all, so it also
      // dragged the status the user is watching backwards through stages the live run had
      // already passed. Stopping here bounds the waste at the stage in progress when the
      // claim landed rather than the remainder of the pipeline (GOO-659).
      //
      // This is a boundary check, not a lease: a claim committing DURING a stage is not
      // noticed until that stage returns. Closing that window entirely would mean holding
      // a lock across a multi-minute LLM call, which is a worse trade.
      if (!(await updateEntryForGeneration(entryId, { status: stage.name }, claim.attempt))) {
        console.warn("pipeline: generation superseded mid-run, stopping", entryId, stage.name);
        return { status: "skipped" };
      }
      await runEntryStage(stage, ctx);
    }

    // Guarded for the same reason, and this is the write that mattered most: 'enriched' is
    // what the user sees as "done". A stale run writing it left an entry presented as
    // finished whose own job was still pending, with the real run yet to produce anything.
    if (!(await updateEntryForGeneration(entryId, { status: "enriched" }, claim.attempt))) {
      console.warn("pipeline: generation superseded before completion, stopping", entryId);
      return { status: "skipped" };
    }
    // The guarded transition, and the point at which this run takes ownership of every
    // post-completion effect below (GOO-551). False means another run already completed
    // this job, so it has already charged the trial, enqueued post-enrichment, sent the
    // push and ended the Lock Screen card — repeating any of them is a duplicate the user
    // can see. Not a failure: the work is done, just not by this run, which is exactly
    // what 'skipped' means to the caller (it retires the message and moves on).
    if (!(await completeJob(entryId, claim.attempt))) return { status: "skipped" };

    // PAST THIS LINE THE ENTRY IS ANALYSED AND THE JOB IS ALREADY COMPLETE, so nothing
    // below may reach the catch. If it did, the terminal write would overwrite a finished job with an
    // error, the caller would retire the message as terminal, and an entry whose analysis
    // succeeded would be shown to the user as failed — with no retry, because the work
    // genuinely is done and a redelivery is skipped as stale.
    //
    // The two calls below the push were already made non-throwing for exactly this reason
    // (GOO-355). The trial charge and the enqueue were not, and both are bare `await sql`
    // calls that a transient database or pgmq error rejects.
    //
    // Reported rather than silent: a lost trial charge under-counts a user against the
    // gate in submit_entry, and a lost enqueue means post-enrichment never runs for this
    // entry, so it gets no prompts and no refreshed part summaries. Neither is worth
    // failing a finished entry over. Neither should pass unnoticed either.
    //
    // chargeTrialOnce's own `false` is NOT one of those losses and is deliberately not
    // reported: it means the entry was already counted, which is the ordinary outcome of a
    // re-analysis and the whole point of the guard (GOO-551).
    // Re-read the owner here rather than reusing the one from before the stages.
    //
    // The stages take minutes, and claim_anonymous_data can commit anywhere in that
    // window — the single read above is correct when it happens and stale by the time
    // these effects run. This is the point where staleness actually costs something: the
    // trial charge bills an account, the enqueue writes a uid the NEXT worker will act on,
    // and the push and Lock Screen card address a device. Paying one extra SELECT to get
    // them right is cheap next to a post-enrichment run attributed to a deleted account.
    //
    // This narrows the window rather than closing it — a claim landing between this read
    // and the effects below is still possible, and genuinely closing it would mean holding
    // lock_account_for_write across a multi-minute LLM run, which would block the user's
    // own writes for the duration. What remains is bounded and self-correcting: the claim
    // re-owns llm_calls rows it can see, and any telemetry written under the old uid during
    // the stages is an orphaned row with no FK, not a failed write or a lost effect.
    //
    // `.catch` is load-bearing, not defensive noise: this await sits BELOW completeJob, and
    // the block comment above that line says nothing past it may reach the catch. A bare
    // await here would break exactly that invariant — a transient database error on this
    // re-read would fall through to the terminal write, overwrite a completed job, and
    // show the user a successfully analysed entry as failed, with no retry because the
    // caller retires the message as terminal. Falling back to the pre-stage owner is the
    // right failure mode: it is the value this code used before the re-read existed.
    const current = (await getEntry(entryId).catch(() => null))?.user_id ?? owner;
    if (current !== owner) {
      console.warn("pipeline: entry re-owned during the run, billing the new owner", entryId, current);
    }

    await afterCompletion("chargeTrialOnce", entryId, current, async () => {
      await chargeTrialOnce(entryId);
    });
    // GATED AND LOCKED, not a bare enqueue.
    //
    // q_post_enrichment being empty for an account is one of the four things
    // confirmOneCollectionWithdrawal reads as proof that "queued jobs stopped" before it
    // stamps effective_at. The only gate this run ever passed for that queue is the
    // collectionGate read at the top of processEntry, and the stage list runs between them
    // — minutes, and a withdrawal can commit anywhere in that window. An unlocked send
    // could therefore put a message on that queue for an account whose enforcement had just
    // been certified, making the certificate false the moment after it was written.
    //
    // enqueueUnlessWithdrawn re-reads the withdrawal and sends in one transaction holding
    // the same account lock the confirming pass holds across its snapshot, so the two
    // serialise: the pass sees the message, or this send sees the withdrawal.
    //
    // A `stopped` is not a loss to report. Post-enrichment is additive and individually
    // non-fatal, the entry is already enriched and complete, and the account has asked us
    // to stop deriving from it — which is the same outcome drainPostEnrichment produces for
    // a message that does reach the queue.
    await afterCompletion("enqueuePostEnrichment", entryId, current, async () => {
      const sent = await enqueueUnlessWithdrawn(config.queues.postEnrichment, current, {
        entry_id: entryId,
        user_id: current,
        // The generation this run completed under. A reanalysis started while this message
        // is queued advances it, which is what lets the consumer tell a stale delivery from
        // the one its own run enqueued (GOO-659).
        generation: claim.attempt,
      });
      if (sent === "stopped") {
        console.warn("pipeline: post-enrichment withheld for withdrawn account", entryId, current);
      } else if (sent === "gone") {
        // The entry was deleted (account deletion, or a claim that moved it) after this run
        // completed. Nothing is left to enrich, and a message would only outlive its owner.
        console.warn("pipeline: post-enrichment skipped, the entry no longer exists under this owner", entryId);
      }
    });
    // Here, not after post-enrichment: this is the moment the user's analysis exists and
    // the entry is worth opening. Post-enrichment is additive, individually non-fatal,
    // and may legitimately do nothing — waiting for it would make the notification late
    // and, when every stage no-ops, never send it at all. Cannot throw (GOO-355).
    //
    // GOO-620: an import never pushes. 017:28-29: fifty imported entries must not become fifty
    // notifications, for success or failure; a failed import still shows as failed in the app and
    // Retry (reanalyze_entry) still works. The card below still ends: the app's card counts every
    // in-flight entry, imports included, and batchStateFor counts the same jobs, so an import's
    // completion can be the one that drains it.
    if (!imported) await sendEntryPush(current, entryId, "completed");
    // GOO-603: the opt-in look-back push, after the entry's own. An import never sends it either:
    // a batch of imports would otherwise claim a part's one push in the middle of the batch.
    // Cannot throw.
    if (!imported) await sendLookBackPush(current, entryId);
    // The Lock Screen card is the same news on a different surface, so it ends here for
    // the same reason — except that it ends only once the user's whole queue has drained,
    // because one card covers all of it. Cannot throw (GOO-355).
    await endLiveActivities(current, entryId);
    return { status: "done" };
  } catch (err) {
    // GOO-1040: a delete was begun on the account mid-run, and a stage's fenced write refused it.
    // Not a failure of this take: the drain releases the job and re-sends the delivery, which waits
    // at the gate until the delete is finished or cancelled (account-delete-gate.ts).
    if (err instanceof DeleteBegunError) {
      console.warn("pipeline: a delete was begun on the account mid-run, deferring", entryId);
      return { status: "deferred", attempt: claim.attempt, ownerId: owner };
    }
    // GOO-1139: the echo check (names/echo.ts) could not load a key, for a reason that may pass:
    // KMS or DynamoDB refused, or a network fault. Failing the entry would show the user an error
    // for an outage, and finishing without the check would drop every new name. So the entry goes
    // to a fresh message, held back longer each time, under the generation this run's claim took.
    // Not the leased message left for redelivery: it carries the generation before the claim,
    // which the next claim refuses, and the entry would wait for the abandoned-job sweep. After
    // KEY_RETRY_LIMIT hand-offs it fails below like any other error. The opener has already
    // reported the failure, once per code.
    if (err instanceof SealingKeysUnavailableError && keyRetries < KEY_RETRY_LIMIT) {
      console.warn("pipeline: sealing keys unavailable for now, handing off with a delay", entryId);
      const handed = await requeueEntryPipeline(entryId, owner, msgId, claim.attempt, {
        keyRetries: keyRetries + 1,
        delaySeconds: epochAbortDelaySeconds(keyRetries),
      });
      return { status: handed ? (msgId === null ? "skipped" : "handed-off") : "retry" };
    }
    // THIS IS THE SINK FOR pipeline_jobs.error, AND IT IS RENDERED ON AN OPS PAGE.
    // `message` is written verbatim to pipeline_jobs.error below, and the
    // admin operations dashboard reads that column and displays it to an operator
    // who is told it carries no journal content. Nothing sanitizes it here, on
    // purpose: a filter at this choke point could only cap the length or strip a
    // charset, and neither distinguishes a leak from a diagnostic — a 200-character
    // cap on an echoed transcript is still transcript. So the guarantee is made at
    // every THROW SITE instead, where the code still knows which strings are derived
    // from user content. If you add a throw anywhere reachable from this try block,
    // its message must be content-free: no transcript, no model output, no prompt,
    // no parser excerpt of any of them (see extractJsonObject and providerErrorDetail
    // in llm.ts, which is where this last leaked from).
    const message = err instanceof Error ? err.message : String(err);
    // entries.analysis_error is rendered verbatim to the person who recorded the entry
    // (apps/goodparts/app/entry/[id].tsx), and pipeline_jobs.error is read by whoever is
    // debugging. Different audiences, so different values: the operator gets `message`, the
    // entry gets a CODE chosen by the error's class and that code's fixed copy, never the
    // message (GOO-1039). Any exception can reach this catch, including Postgres errors that
    // echo a value, so nothing it says may reach the entry.
    const code = analysisErrorCodeFor(err);
    // Report before we only leave a trace in entries.analysis_error — this is the
    // path that produced the invisible "empty content" / truncated-JSON failures.
    // A claim can delete the old owner while a stage is mid-flight, and the stages write
    // user-scoped rows (analyze inserts parts and entry_parts), so the first one to touch
    // them fails the FK. Failing the entry there would be wrong in the most visible way:
    // the journal is alive under the destination account, and the user would be shown a
    // terminal analysis failure for a merge they just completed. Same distinction as in
    // processPostEnrichment — the entry row survives a claim and does not survive a
    // deletion — so a re-owned entry is handed back rather than failed.
    // The probe stays INSIDE the FK branch: a non-FK failure must not pay for a round trip,
    // and one test pins exactly that.
    //
    // An unknown answer is NOT "the user is alive". Swallowing the throw used to fall
    // through to the terminal failure path -- and during a claim the old owner
    // disappearing is the EXPECTED reading, so this is precisely when the probe matters
    // most. Leave the message instead; the next delivery re-resolves it.
    const ownerState = isUserGoneFkError(err)
      ? await userExists(owner).then(
          (exists) => (exists ? "alive" : "gone"),
          () => "unknown",
        )
      : "alive";
    if (ownerState === "unknown") {
      console.warn("worker: owner probe failed after FK error, leaving for redelivery", entryId);
      return { status: "retry" };
    }
    if (ownerState === "gone") {
      // A throw here is not "no entry". Falling through on a transient lookup failure would
      // mark a possibly-healthy entry terminally failed, so it gets its own answer.
      let lookup: Awaited<ReturnType<typeof getEntry>> | "unknown";
      try {
        lookup = await getEntry(entryId);
      } catch {
        lookup = "unknown";
      }
      if (lookup === "unknown") {
        console.warn("worker: owner lookup failed after FK error, leaving for redelivery", entryId);
        return { status: "retry" };
      }
      if (lookup === null) {
        // The account cascade removed the entry. That is the expected shape of this race,
        // not a fault: failing it would write to a row that no longer exists, push a
        // failure notification to a deleted account and report the whole thing to Sentry.
        // processPostEnrichment already treats this as a quiet skip; match it.
        console.log("worker: entry deleted mid-run, skipping", entryId);
        return { status: "skipped" };
      }
      const reowned = lookup.user_id ?? null;
      if (reowned && reowned !== owner) {
        // A FRESH message, not redelivery of this one. drainEntryPipeline applies its
        // readCt poison guard BEFORE processEntry, so a claim landing on the last allowed
        // delivery would see readCt > maxAttempts next time and fail a perfectly healthy
        // re-owned entry — the recovery turning into the permanent failure it exists to
        // prevent. A new message starts at readCt 0, out of that guard's reach.
        // The generation this run holds, not the one the message arrived with: the claim
        // advanced it, and the replacement has to match the row to be claimable at all.
        const requeued = await requeueEntryPipeline(entryId, reowned, msgId, claim.attempt);
        console.warn("worker: entry re-owned mid-run, requeued under the new owner", entryId, reowned);
        // Nothing is marked failed and no push is sent: from the user's side this run
        // simply has not finished yet, which is the truth.
        //
        // `handed-off` says the leased message is already gone: handOffMessage retired it
        // in the same transaction that enqueued the replacement, so the drain must not
        // retire again. If the handoff failed, nothing moved — the leased message is all
        // that is left and must survive, which is what `retry` asks for.
        return { status: requeued ? (msgId === null ? "skipped" : "handed-off") : "retry" };
      }
    }
    captureError(err, { flow: "processEntry", entryId, userId: owner });
    // One guarded transaction rather than two loose writes. The entry update and the job
    // update must agree, and BOTH must be conditional on this run still being the current
    // one: reanalyze_entry can reset the job and enqueue a retry while this run is in
    // flight, and a stale terminal write would then overwrite the new run's status and
    // notify the user about a failure that no longer applies. The user-visible effects
    // below happen only when the guarded transition actually landed.
    // Only a STALE generation becomes false here. A transient database error must not be
    // read as "another run owns this" -- that returns skipped, the drain retires the only
    // message, and the entry is left unfinished with nothing to retry into. Let it throw:
    // the drain's catch leaves the message for visibility-timeout redelivery.
    const applied = await failEntryAndJob(entryId, code, message, {
      owner,
      attempt: claim.attempt,
    }).catch((err: unknown) => {
      if (err instanceof StaleGenerationError) return false;
      throw err;
    });
    if (!applied) {
      console.warn("worker: terminal write was stale, another run owns this entry", entryId);
      return { status: "skipped" };
    }
    if (!imported) await sendEntryPush(owner, entryId, "failed");
    await endLiveActivities(owner, entryId);
    return { status: "failed", error: message };
  }
}

/**
 * Hand an entry-pipeline run back to the queue under a given owner, as a NEW message.
 *
 * Deliberately not redelivery of the leased one: drainEntryPipeline checks readCt against
 * maxAttempts before it calls processEntry, so a re-owned entry redelivered near that
 * ceiling gets failed and retired without anyone ever resolving its new owner. A fresh
 * message starts at readCt 0.
 *
 * The generation travels with the work. A handoff moves the same run to a new owner, not a
 * new run, so dropping the field here would quietly downgrade the replacement to the
 * permissive claim — and every subsequent handoff of that entry with it (GOO-659). Omitted
 * rather than sent as null when there is none, so the payload shape matches what the RPCs
 * enqueue.
 */
async function requeueEntryPipeline(
  entryId: string,
  userId: string,
  msgId: number | null,
  generation: number | null = null,
  keyRetry: { keyRetries: number; delaySeconds: number } | null = null,
): Promise<boolean> {
  try {
    const base: Record<string, unknown> =
      generation === null
        ? { entry_id: entryId, user_id: userId }
        : { entry_id: entryId, user_id: userId, generation };
    const payload = keyRetry === null ? base : { ...base, key_retries: keyRetry.keyRetries };
    if (msgId === null) {
      await enqueue(config.queues.entryPipeline, payload);
    } else if (keyRetry !== null) {
      await handOffMessage(config.queues.entryPipeline, msgId, payload, keyRetry.delaySeconds);
    } else {
      await handOffMessage(config.queues.entryPipeline, msgId, payload);
    }
    return true;
  } catch (err) {
    captureError(err, { flow: "entryPipelineRequeue", entryId });
    return false;
  }
}

/**
 * Hand a post-enrichment run back to the queue under a given owner.
 *
 * Its own function because the two callers below reach it for opposite reasons — a
 * confirmed re-own, and a lookup that could not say — and both need the same thing: a
 * fresh message, since drainPostEnrichment retires the leased one unconditionally.
 *
 * Returns whether the replacement is durably enqueued. A `false` has to reach the caller
 * rather than stopping here: this enqueue IS the remedy, so a transient pgmq failure would
 * otherwise let the drain retire the original and discard the work for good. The caller
 * turns it into a `retry`, which keeps the leased message for redelivery.
 */
async function requeuePostEnrichment(
  entryId: string,
  userId: string,
  msgId: number | null,
  generation: number | null = null,
  epochAborts = 0,
): Promise<boolean> {
  try {
    // The generation travels with the handoff: this moves the same run to a new owner, not
    // a new run, so dropping it would downgrade the replacement to an unchecked delivery
    // and every later handoff of that entry with it (GOO-659). The epoch-abort count travels
    // too (GOO-1040), so a handoff cannot reset the count Sentry reports a long chain at.
    const payload: Record<string, unknown> =
      generation === null
        ? { entry_id: entryId, user_id: userId }
        : { entry_id: entryId, user_id: userId, generation };
    if (epochAborts > 0) payload.epoch_aborts = epochAborts;
    // Never delayed (GOO-1040): see requeueAfterEpochAbort.
    if (msgId === null) {
      await enqueue(config.queues.postEnrichment, payload);
    } else {
      await handOffMessage(config.queues.postEnrichment, msgId, payload);
    }
    return true;
  } catch (err) {
    captureError(err, { flow: "postEnrichmentRequeue", entryId });
    return false;
  }
}

/**
 * GOO-1040: re-enqueue post_enrichment for an entry whose run a moved content epoch aborted.
 *
 * The existing re-enqueue contract (requeuePostEnrichment: same entry, same owner, same
 * generation, retired with its replacement in one transaction), plus `epoch_aborts`, one more than
 * this delivery's, which only decides when Sentry hears of a long chain. It is never dropped: a
 * bound here lost the entry's own reflection, prompts and insights to a burst of deletes
 * elsewhere. An abort means a delete really committed during the run, so the chain ends when the
 * deletes stop.
 *
 * The replacement is visible at once, never delayed. begin_entry_delete counts every
 * q_post_enrichment row for the entry as in flight, whatever its vt, so a delayed re-send kept this
 * entry undeletable for the whole delay, and each further delete elsewhere started a longer one.
 * Sent at once, the entry is deletable again within one run, as before the fence. Resynthesis
 * keeps its backoff (resynthesis.ts): it is account-level and blocks no delete.
 */
async function requeueAfterEpochAbort(
  entryId: string,
  owner: string,
  msgId: number | null,
  generation: number | null,
  epochAborts: number,
  epoch: ContentEpoch,
): Promise<"requeued" | "failed"> {
  const next = epochAborts + 1;
  if (next === EPOCH_ABORT_REPORT_AT) {
    // Once per chain: a burst of deletes is keeping this entry's post-enrichment waiting.
    captureError(
      new Error("post-enrichment aborted repeatedly by a moved content epoch"),
      { flow: "postEnrichmentEpochAbort", entryId, userId: owner, epochAborts: String(next), epoch: String(epoch.value) },
      "warning",
    );
  }
  const sent = await requeuePostEnrichment(entryId, owner, msgId, generation, next);
  return sent ? "requeued" : "failed";
}

/**
 * Run the post-enrichment stages for an already-enriched entry. Each stage is
 * non-fatal: a failure is logged but does not affect the entry's enriched state
 * (the user already has their analysis).
 */
export function processPostEnrichment(
  entryId: string,
  userId: string,
  stagesOverride?: Stage[],
  msgId: number | null = null,
  generation: number | null = null,
  epochAborts = 0,
): Promise<ProcessResult> {
  // One taint scope for the run (GOO-1146), as processEntry.
  return withTaintScope(() =>
    processPostEnrichmentInScope(entryId, userId, stagesOverride, msgId, generation, epochAborts),
  );
}

async function processPostEnrichmentInScope(
  entryId: string,
  userId: string,
  stagesOverride: Stage[] | undefined,
  msgId: number | null,
  generation: number | null,
  epochAborts: number,
): Promise<ProcessResult> {
  const entry = await getEntry(entryId);
  if (!entry) return { status: "skipped" };
  // GOO-1040: a single-entry delete has begun on this entry. Everything this run would derive
  // from it is about to be removed. begin_entry_delete refuses an entry with a live message, so
  // this message was sent after begin: in the gap between processEntry's completeJob and its
  // enqueue. It cannot stay queued (a live message refuses delete_entry). The send stamped
  // entries.post_enrichment_held_at (entries_hold_post_enrichment_while_deleting), and
  // cancel_entry_delete sends post-enrichment again from that stamp, so a skip loses nothing.
  // The retire is conditional (retireHeldPostEnrichment): a cancel committing after the read above
  // sees this leased message as queued and sends none, so the message is left for redelivery then.
  if (entry.deleting_at != null) {
    if (msgId !== null) {
      // A failed retire leaves the message too: the drain retires on a throw, which could remove
      // the copy a cancel counted on.
      const held = await retireHeldPostEnrichment(entryId, msgId).catch((err: unknown) => {
        console.warn("pipeline: held post-enrichment retire failed, left for redelivery", entryId, err);
        return "failed" as const;
      });
      if (held === "failed") return { status: "retry" };
      if (held === "reinstated") {
        console.warn("pipeline: post-enrichment delete was cancelled mid-skip, left for redelivery", entryId);
        return { status: "retry" };
      }
    }
    console.warn("pipeline: post-enrichment held, the entry is being deleted", entryId);
    captureError(
      new Error("post-enrichment held for an entry under a begun delete; a cancel re-sends it"),
      { flow: "postEnrichmentDeleting", entryId, userId },
      "info",
    );
    return { status: "skipped" };
  }
  // GOO-620: embed only for an import (IMPORT_POST_ENRICHMENT_STAGES), from the row, as in processEntry;
  // GOO-785: plus suggest-parts for a suggest-only import.
  const stages = stagesOverride ?? postEnrichmentStagesFor(entry);

  // These stages are best-effort, but they are not free and they are not isolated: they
  // recompute shared per-user rows (part and person summaries, memory) and each one is an
  // LLM call. A reanalysis started while this message was queued means the old delivery and
  // the new run's own post-enrichment message both process the same entry, repeating the
  // spend and leaving the shared rows dependent on which finished last.
  //
  // The generation separates them. A null one is "do not check", for messages queued before
  // this shipped; a missing job row is also left alone, since post-enrichment legitimately
  // runs after the job is done and there is nothing to compare against.
  if (generation !== null) {
    const job = await getJobStatus(entryId);
    if (job && job.attempt !== generation) {
      console.warn("pipeline: post-enrichment generation superseded, skipping", entryId);
      return { status: "skipped" };
    }
  }

  // Same nullable-transcript reality as processEntry, but this queue is best-effort
  // by contract (the user already has their analysis), so a missing transcript is a
  // skip, not a failure — post_enrichment is only ever enqueued by processEntry after
  // it succeeded on a non-null transcript, so reaching here with a null means the row
  // changed underneath us. Log it and do nothing rather than run eight LLM stages on
  // an empty prompt or fail an already-enriched entry.
  if (entry.transcript === null) {
    console.warn("worker: post-enrichment skipped, entry has no transcript", entryId);
    return { status: "skipped" };
  }

  // The entry row's owner, not the leased payload. A claim can have moved the
  // entry onto an account that has withdrawn since the message was enqueued.
  const enrichmentGate = await collectionGate(entry.user_id);
  if (enrichmentGate === "unknown") return { status: "retry" };
  if (enrichmentGate === "stop") return { status: "withdrawn" };

  // The owner comes from the entry ROW, for the same reason processEntry takes it there:
  // claim_anonymous_data rewrites the queued messages naming an anonymous account, but
  // cannot reach one a worker has already leased. A stale payload uid here means every
  // post-enrichment write — prompts, part summaries, memory — is attempted for an account
  // that no longer exists, and the run is written off as "user deleted mid-run" when the
  // user is very much still there under a different uid.
  const owner = entry.user_id;
  if (owner !== userId && msgId !== null) {
    // Hand it back rather than carry on under the new owner.
    //
    // drainPostEnrichment groups a batch by the owner it resolved BEFORE dispatch, and that
    // resolution is a snapshot: a claim committing between it and this run leaves this
    // message grouped under the anonymous uid while the destination's own messages sit in a
    // different group. Both then resolve to the destination here and run concurrently --
    // exactly the same-user overlap the grouping exists to prevent, and this queue is the
    // one that cannot tolerate it: summarize-persons and summarize-parts recompute shared
    // per-user rows, so an overlap burns the LLM call twice and leaves the result dependent
    // on write order.
    //
    // POST_ENRICHMENT, not entry_pipeline. Requeueing onto the wrong queue would re-run the
    // whole entry pipeline AND try to retire this msgId from a queue it was never on, so
    // the handoff reports failure and the message loops until the poison guard eats it.
    const handed = await requeuePostEnrichment(entryId, owner, msgId, generation, epochAborts);
    console.warn("pipeline: post-enrichment entry re-owned since enqueue, handed back", entryId, owner);
    return { status: handed ? "handed-off" : "retry" };
  }
  if (owner !== userId) {
    console.warn("pipeline: entry re-owned since enqueue, using the entry row", entryId, owner);
  }

  // GOO-1040: the account content epoch, read before any stage reads the journal. Every write
  // that derives text from more than this entry re-reads it under the account lock and throws
  // ContentEpochMovedError when a delete moved it (entry-alive-fence.ts); runOne below turns that
  // into one bounded re-enqueue of this entry.
  const contentEpoch = await startContentEpoch(sql, owner);
  const ctx: StageContext = {
    entryId,
    userId: owner,
    transcript: entry.transcript,
    cleanedTranscript: entry.cleaned_transcript,
    importSourceKind: entry.import_source_kind ?? null,
    contentEpoch,
    ...(generation !== null ? { deliveryGeneration: generation } : {}),
  };

  // Set when a stage's failure proves the user was deleted mid-run (GOO-510):
  // delete_account cascade-deletes everything the remaining stages would read or
  // write, so each subsequent runOne returns early instead of burning an LLM call
  // to fail on the same FK. Batch stages already in flight finish on their own —
  // this queue is best-effort by contract either way.
  let userGone = false;
  // Set when the replacement message could not be enqueued. The run then asks the drain to
  // leave the leased message alone so redelivery can retry, rather than letting it retire
  // and lose the work.
  let requeueFailed = false;
  // Set when handOffMessage retired this message together with its replacement.
  let handedOff = false;
  /**
   * The owner a replacement message is owed to, recorded by a stage and acted on only once
   * every stage has settled (GOO-659).
   *
   * The batch stages run under mapWithConcurrency, so enqueueing from inside one of them
   * publishes the replacement while its siblings are still in flight -- another worker can
   * pick it up immediately and re-run the same entry's remaining stages alongside this
   * invocation, racing the shared per-user summary rows and paying for the LLM calls twice.
   * Deferring costs nothing: the handoff exists to move work to the destination account,
   * and a few seconds later is still the destination account.
   */
  let pendingHandoff: string | null = null;
  /**
   * GOO-1040: set when a stage's fenced write found the content epoch moved: a single-entry
   * delete (or delete_app_data) committed after this run read the journal, so what it derived
   * may hold the deleted entry's text and nothing was written. The remaining stages are skipped
   * (their writes would abort too) and the entry is re-enqueued once every stage has settled.
   */
  let epochMoved = false;

  // One stage per call, catching exactly what the old serial loop caught, at the same
  // loudness (GOO-347 reasoning in the comment below is unchanged and still applies).
  const runOne = async (stage: Stage): Promise<void> => {
    if (userGone || epochMoved) return;
    try {
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId, origin: "post_enrichment" },
        () => stage.run(ctx),
      );
    } catch (err) {
      // GOO-1040: not a stage failure and not for Sentry. The write rolled back with nothing in
      // it; the re-enqueue below re-runs the entry against the journal as it is now.
      if (isContentEpochMoved(err)) {
        if (!epochMoved) console.warn("pipeline: post-enrichment content epoch moved, stopping", entryId, stage.name);
        epochMoved = true;
        return;
      }
      // A user_id FK violation from a CONFIRMED-deleted user is not a pipeline
      // failure — it is delete_account racing this run (GOO-510; observed live as
      // memory_user_id_fkey bursts). Quiet skip, no Sentry. The existence check is
      // what keeps a genuine FK bug against a live user on the error path below.
      //
      // But "the uid this run started under is gone" has TWO causes, and they want
      // opposite responses. delete_account means there is nothing left to enrich.
      // claim_anonymous_data means the entry was re-owned and the old anonymous uid
      // deleted — the journal is alive under the destination account, and treating that
      // as a deletion would skip every remaining stage and quietly cost a real user their
      // prompts, part summaries and memory. The entry row is what distinguishes them: it
      // survives a claim (re-owned) and does not survive a deletion.
      // Probed only for an FK failure -- a non-FK one stays on the loud path below without
      // paying for a round trip, which a test pins.
      const ownerState = isUserGoneFkError(err)
        ? await userExists(owner).then(
            (exists) => (exists ? "alive" : "gone"),
            () => "unknown",
          )
        : "alive";
      if (ownerState === "unknown") {
        // An unknown probe during a claim must not read as a live owner: drainPostEnrichment
        // always retires, so the work would be lost outright. Keep the message AND still
        // report -- GOO-510's contract is that a failing probe is never swallowed, and that
        // is independent of whether the work is retried.
        console.warn("worker: post-enrichment owner probe failed, keeping the message", entryId);
        captureError(err, { ...stageFailureTags(err, stage.name), entryId, userId: owner });
        requeueFailed = true;
        return;
      }
      if (ownerState === "gone") {
        // Claim the recovery BEFORE any await. The batch stages run concurrently, so
        // several can be inside this branch at once; if the guard were set after the
        // lookup and the enqueue, each would enqueue its own replacement message and the
        // entry would be post-enriched several times over, at full LLM cost.
        if (userGone) return;
        userGone = true;

        // Three outcomes, not two. `null` from a THROW is not the same as `null` from no
        // row: a transient lookup failure would otherwise read as "entry deleted", and
        // since drainPostEnrichment always retires, that reading loses the work outright.
        let lookup: Awaited<ReturnType<typeof getEntry>> | "unknown";
        try {
          lookup = await getEntry(entryId);
        } catch {
          lookup = "unknown";
        }

        if (lookup === "unknown") {
          // Cannot tell a deletion from a claim, so assume the work is still owed and hand
          // it back to the queue. The next run re-resolves the owner from the entry row at
          // the top, so a recovered database lands on the right account; a genuinely
          // deleted entry is skipped there in one cheap query.
          console.warn("worker: post-enrichment owner lookup failed, will re-enqueue", entryId);
          pendingHandoff = owner;
          return;
        }

        const reowned = lookup?.user_id ?? null;
        if (reowned && reowned !== owner) {
          // Not a deletion — re-enqueue rather than skip.
          //
          // Continuing this run is not an option: ctx was built once with the old uid, so
          // every remaining stage would fail the same FK. Nor can it simply stop, because
          // drainPostEnrichment ALWAYS retires this message — there is no redelivery to
          // fall back on, so stopping silently would cost a live user their prompts, part
          // summaries and memory. A fresh message under the current owner is the only path
          // that actually does the work. It terminates: after the claim the entry belongs
          // to the destination, so the next run does not reach this branch.
          console.warn("worker: post-enrichment entry re-owned mid-run, will re-enqueue", entryId, reowned);
          pendingHandoff = reowned;
          return;
        }
        console.log("worker: post-enrichment skipped, user deleted mid-run", entryId, stage.name);
        return;
      }
      // Still non-fatal to the entry — the loop continues and the enriched analysis the
      // user already has is untouched. What changes is how loudly this lands: a failure
      // that means the code and the schema disagree will recur for every entry until a
      // human applies a migration, and reporting it at the same level as a flaky LLM
      // response is how five days passed before anyone noticed (GOO-347).
      console.warn(stageFailureMessage(err, stage.name), entryId, err);
      captureError(
        err,
        { ...stageFailureTags(err, stage.name), entryId, userId: owner },
        stageFailureLevel(err),
      );
    }
  };

  // SERIAL_HEAD_STAGES stages run first, in order (see its comment above) — they write
  // data later stages read (ctx.embedding, persons.summary).
  //
  // suggestPromptsStage is then pulled out of everything after the head and run alone,
  // LAST, as a serial tail, matched by identity so injected test stages that don't
  // include the real suggestPromptsStage exercise a plain two-bucket head/batch split.
  // It has to run after summarizePartsStage commits parts.summary, which it also reads
  // (see SERIAL_HEAD_STAGES's comment for why that dependency is handled this way
  // instead of by growing the head).
  //
  // Four stages write public.prompts, each scoped to its own disjoint slice — verified
  // before parallelizing any of them: detect-duplicates deletes
  // type='disambiguate'/target_kind='part' (except analyze's prompts.source
  // 'analyze_user_label' rows, written earlier in the core, GOO-928), detect-person-duplicates
  // 'disambiguate'/'person' (except reconcile_person's prompts.source 'relationship_guard' rows,
  // written by detect-persons in the core, GOO-938), detect-rename-candidates 'rename', suggest-prompts its own
  // types ('enrich'/'gap_fill'). suggest-prompts used to run BEFORE the three detect-*
  // stages; moving it after them (as the tail) is safe on two counts: the prompts
  // predicates above are disjoint from its own, and none of the three writes any column
  // suggest-prompts reads — detect-duplicates and detect-person-duplicates only touch
  // parts.embedding_1024/embedding_1024_hash and persons.embedding_1024/embedding_1024_hash respectively
  // (suggest-prompts selects id/name/role_category/description/summary/frequency from
  // parts and id/name/relationship/summary from persons — no overlap), and
  // detect-rename-candidates writes only to public.prompts.
  //
  // Batch concurrency 3, not unbounded: bounded concurrency for background LLM calls is
  // the stance this codebase already takes elsewhere (detect-duplicates.ts,
  // summarize-persons.ts) to avoid inviting provider 429s, and three in flight already
  // cuts wall clock 2-3x on the remaining stages.
  const head = stages.slice(0, SERIAL_HEAD_STAGES);
  const afterHead = stages.slice(SERIAL_HEAD_STAGES);
  const batch = afterHead.filter((stage) => stage !== suggestPromptsStage);
  const tail = afterHead.filter((stage) => stage === suggestPromptsStage);

  for (const stage of head) {
    await runOne(stage);
  }
  await mapWithConcurrency(batch, 3, runOne);
  for (const stage of tail) {
    await runOne(stage);
  }
  // Now that every stage has settled, hand the work over if one of them asked for it.
  // Doing it here rather than inside the stage is what keeps the replacement from being
  // consumed while this invocation is still running.
  if (pendingHandoff !== null) {
    requeueFailed = !(await requeuePostEnrichment(entryId, pendingHandoff, msgId, generation, epochAborts));
    handedOff = !requeueFailed && msgId !== null;
  } else if (epochMoved && !userGone) {
    const requeue = await requeueAfterEpochAbort(entryId, owner, msgId, generation, epochAborts, contentEpoch);
    requeueFailed = requeue === "failed";
    handedOff = requeue === "requeued" && msgId !== null;
  }
  // `retry` outranks `skipped`: the replacement never landed, so the leased message is the
  // only remaining copy of this work and must not be retired.
  if (requeueFailed) return { status: "retry" };
  // A handoff retired this message inside its own transaction; retiring again is the
  // drain's default, so say so explicitly.
  if (handedOff) return { status: "handed-off" };
  return { status: userGone ? "skipped" : "done" };
}
