import { config } from "./config.ts";
import {
  chargeTrialOnce,
  claimJob,
  completeJob,
  enqueue,
  failJob,
  getEntry,
  getEntryAudio,
  setJobStage,
  updateEntry,
  userExists,
} from "./db.ts";
import { openAudioStream, deleteAudio } from "./storage.ts";
import { submitTranscription } from "./assemblyai.ts";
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
import { sendEntryPush } from "./push-sender.ts";
import { endLiveActivities } from "./apns-sender.ts";
import { isUserGoneFkError, stageFailureLevel, stageFailureMessage, stageFailureTags } from "./stage-health.ts";
import type { Stage, StageContext } from "./stages/types.ts";
import { llmContext } from "./observability.ts";
import { mapWithConcurrency } from "./util.ts";

// Core (synchronous) stages — run before the entry is marked enriched.
export const ENTRY_STAGES: Stage[] = [
  cleanupStage,
  analyzeStage,
  detectPersonsStage,
  mapRelationshipsStage,
];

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
export async function processTranscription(entryId: string, userId: string): Promise<ProcessResult> {
  const claim = await claimJob(entryId);
  if (!claim) return { status: "skipped" };

  const info = await getEntryAudio(entryId);
  if (!info?.audioPath) {
    // audio_path is cleared as the LAST step of a successful submission
    // (below, right before the object is deleted) — so a null audio_path does
    // NOT always mean "never submitted". If transcript_provider_id is set, an
    // earlier attempt already submitted this audio to AssemblyAI, and we are
    // seeing a REDELIVERY: archiveMessage failed, or the Cloud Run instance
    // recycled between that update landing and the archive call. claimJob
    // re-admits it (it excludes only the terminal 'done'/'failed', and this job
    // is 'running' — it was claimed, not failed), and without this check we would
    // wrongly fail a healthy in-flight entry — then the AssemblyAI webhook,
    // which only accepts entries still in 'transcribing'
    // (handleTranscriptionWebhook), would discard the real transcript it
    // already produced, with the audio already deleted: permanent loss.
    // Treat this as already-done so pgmq archives the message, WITHOUT
    // re-submitting to AssemblyAI and WITHOUT touching the entry or job
    // status — the entry is left exactly as the earlier successful attempt
    // left it, still awaiting its webhook.
    if (info?.transcriptProviderId) {
      return { status: "done" };
    }
    const err = new Error("audio_path missing");
    captureError(err, { flow: "processTranscription", entryId, userId });
    await updateEntry(entryId, { status: "failed", analysis_error: "audio missing" });
    await failJob(entryId, "audio_path missing");
    return { status: "failed", error: "audio_path missing" };
  }

  // Checked HERE — after the redelivery guard above, before the download/submit/delete
  // sequence. Not at the top of the function: an already-submitted redelivery (which
  // returns early above) must still be able to archive its message on a misconfigured
  // worker, or a healthy in-flight entry would loop to maxAttempts and be wrongly
  // failed. This is the last point at which nothing irreversible has happened yet.
  assertTranscriptionCallbackConfigured(config.publicWebhookBase, config.transcriptionWebhookSecret);

  // Opened, not downloaded: the bytes flow from Storage straight into the upload and are
  // never all resident at once. The object is still untouched at this point, so a failure
  // anywhere in the transfer redelivers and re-reads it.
  const audio = await openAudioStream(info.audioPath);
  const webhookUrl = `${config.publicWebhookBase}/webhooks/transcription?entry_id=${entryId}`;
  const transcriptId = await submitTranscription(
    audio.body,
    webhookUrl,
    config.transcriptionWebhookSecret,
    audio.contentLength,
  );
  // Persist the provider id (dedicated column) so the completion webhook and the
  // reconciliation sweep can correlate the callback back to this entry, and clear
  // audio_path BEFORE the irreversible delete below. If the delete ran first and
  // this update then threw, pgmq would redeliver the message, claimJob would
  // re-admit it, and getEntryAudio would still return the original (never-cleared)
  // audioPath — so openAudioStream would re-run against an already-deleted object and
  // fail permanently, even though AssemblyAI may already hold/complete the
  // transcript. Persisting first makes the submission durable before we touch the
  // object, so a retry after this point only has to (re-)delete, not re-download.
  await updateEntry(entryId, { audio_path: null, transcript_provider_id: transcriptId });
  await deleteAudio(info.audioPath); // residency ends here — AssemblyAI now holds it
  return { status: "done" }; // "done" = submitted; the webhook completes it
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
    captureError(new Error(message), { flow: "processEntry", entryId, userId });
    await updateEntry(entryId, { status: "failed", analysis_error: message });
    await failJob(entryId, message);
    await sendEntryPush(userId, entryId, "failed");
    // After failJob, so this entry already counts as finished when the queue is checked.
    await endLiveActivities(userId, entryId);
    return { status: "failed", error: message };
  }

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
    // The guarded transition, and the point at which this run takes ownership of every
    // post-completion effect below (GOO-551). False means another run already completed
    // this job, so it has already charged the trial, enqueued post-enrichment, sent the
    // push and ended the Lock Screen card — repeating any of them is a duplicate the user
    // can see. Not a failure: the work is done, just not by this run, which is exactly
    // what 'skipped' means to the caller (it archives the message and moves on).
    if (!(await completeJob(entryId))) return { status: "skipped" };

    // PAST THIS LINE THE ENTRY IS ANALYSED AND THE JOB IS ALREADY COMPLETE, so nothing
    // below may reach the catch. If it did, failJob would overwrite a finished job with an
    // error, the caller would archive the message as terminal, and an entry whose analysis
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
    await afterCompletion("chargeTrialOnce", entryId, userId, async () => {
      await chargeTrialOnce(entryId);
    });
    await afterCompletion("enqueuePostEnrichment", entryId, userId, () =>
      enqueue(config.queues.postEnrichment, { entry_id: entryId, user_id: userId }),
    );
    // Here, not after post-enrichment: this is the moment the user's analysis exists and
    // the entry is worth opening. Post-enrichment is additive, individually non-fatal,
    // and may legitimately do nothing — waiting for it would make the notification late
    // and, when every stage no-ops, never send it at all. Cannot throw (GOO-355).
    await sendEntryPush(userId, entryId, "completed");
    // The Lock Screen card is the same news on a different surface, so it ends here for
    // the same reason — except that it ends only once the user's whole queue has drained,
    // because one card covers all of it. Cannot throw (GOO-355).
    await endLiveActivities(userId, entryId);
    return { status: "done" };
  } catch (err) {
    // THIS IS THE SINK FOR pipeline_jobs.error, AND IT IS RENDERED ON AN OPS PAGE.
    // `message` is written verbatim to pipeline_jobs.error by failJob below, and the
    // admin operations dashboard reads that column and displays it to an operator
    // who is told it carries no journal content. Nothing sanitizes it here, on
    // purpose: a filter at this choke point could only cap the length or strip a
    // charset, and neither distinguishes a leak from a diagnostic — a 200-character
    // cap on an echoed transcript is still transcript. So the guarantee is made at
    // every THROW SITE instead, where the code still knows which strings are derived
    // from user content. If you add a throw anywhere reachable from this try block,
    // its message must be content-free: no transcript, no model output, no prompt,
    // no parser excerpt of any of them (see extractJsonObject and gatewayErrorDetail
    // in llm.ts, which is where this last leaked from).
    const message = err instanceof Error ? err.message : String(err);
    // Report before we only leave a trace in entries.analysis_error — this is the
    // path that produced the invisible "empty content" / truncated-JSON failures.
    captureError(err, { flow: "processEntry", entryId, userId });
    await updateEntry(entryId, { status: "failed", analysis_error: message });
    await failJob(entryId, message);
    await sendEntryPush(userId, entryId, "failed");
    await endLiveActivities(userId, entryId);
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

  const ctx: StageContext = {
    entryId,
    userId,
    transcript: entry.transcript,
    cleanedTranscript: entry.cleaned_transcript,
  };

  // Set when a stage's failure proves the user was deleted mid-run (GOO-510):
  // delete_account cascade-deletes everything the remaining stages would read or
  // write, so each subsequent runOne returns early instead of burning an LLM call
  // to fail on the same FK. Batch stages already in flight finish on their own —
  // this queue is best-effort by contract either way.
  let userGone = false;

  // One stage per call, catching exactly what the old serial loop caught, at the same
  // loudness (GOO-347 reasoning in the comment below is unchanged and still applies).
  const runOne = async (stage: Stage): Promise<void> => {
    if (userGone) return;
    try {
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId },
        () => stage.run(ctx),
      );
    } catch (err) {
      // A user_id FK violation from a CONFIRMED-deleted user is not a pipeline
      // failure — it is delete_account racing this run (GOO-510; observed live as
      // memory_user_id_fkey bursts). Quiet skip, no Sentry. The existence check is
      // what keeps a genuine FK bug against a live user on the error path below.
      if (isUserGoneFkError(err) && !(await userExists(userId).catch(() => true))) {
        console.log("worker: post-enrichment skipped, user deleted mid-run", entryId, stage.name);
        userGone = true;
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
        { ...stageFailureTags(err, stage.name), entryId, userId },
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
  // type='disambiguate'/target_kind='part', detect-person-duplicates
  // 'disambiguate'/'person', detect-rename-candidates 'rename', suggest-prompts its own
  // types ('enrich'/'gap_fill'). suggest-prompts used to run BEFORE the three detect-*
  // stages; moving it after them (as the tail) is safe on two counts: the prompts
  // predicates above are disjoint from its own, and none of the three writes any column
  // suggest-prompts reads — detect-duplicates and detect-person-duplicates only touch
  // parts.embedding/embedding_hash and persons.embedding/embedding_hash respectively
  // (suggest-prompts selects id/name/role_category/description/summary/frequency from
  // parts and id/name/relationship/summary from persons — no overlap), and
  // detect-rename-candidates writes only to public.prompts.
  //
  // Batch concurrency 3, not unbounded: bounded concurrency for background LLM calls is
  // the stance this codebase already takes elsewhere (detect-duplicates.ts,
  // summarize-persons.ts) to avoid inviting gateway 429s, and three in flight already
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
  return { status: userGone ? "skipped" : "done" };
}
