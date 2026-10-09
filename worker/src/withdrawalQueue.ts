// What a drain does with one message once the account has withdrawn collection (GOO-685).
//
// The four queues do not share a failure mode, so they cannot share an action.
// entry_pipeline goes terminal when it fails: the user is shown a broken take and
// Retry is the only way back. post_enrichment and seed_prompts always retire and
// never fail the entry. transcription is the sharp one — the audio is deleted the
// moment AssemblyAI accepts it, so a wrong drop destroys the only recording.

export type QueueWithdrawalAction = "park" | "drop";

/**
 * entry_pipeline is parked, not failed. Failing it would report a stop the user
 * asked for as a pipeline error, and the admit RPCs then refuse the Retry that
 * the error invites. Retiring the message leaves the job non-terminal;
 * reinstate_account_processing is what puts a message back under it.
 *
 * post_enrichment and seed_prompts are dropped. Both are best-effort and already
 * retire on any error, and neither is holding the only copy of a recording.
 * Re-running them later is a new derivation, not a recovery.
 *
 * resynthesis (GOO-1040) is dropped too: it re-derives what a delete cleared, which is new
 * collection. Dropping it leaves that text cleared, the conservative side, and nothing re-sends it
 * after a reinstatement: a cleared part's triggers and beliefs stay empty, and its description and
 * summary (or a person's summary) come back only when a later entry names it. The handler reports
 * each drop to Sentry with the ids. It is not parked: confirming a withdrawal waits on its queue.
 */
export function queueWithdrawalAction(
  queue: "entry_pipeline" | "post_enrichment" | "seed_prompts" | "resynthesis",
): QueueWithdrawalAction {
  if (queue === "entry_pipeline") return "park";
  return "drop";
}

export type TranscriptionWithdrawalAction = "park" | "withhold" | "unrecoverable";

/**
 * Audio still in Storage: the take can be submitted again. Park it — retire the
 * queue message, do not submit, do not fail the entry. The recovery sweep skips
 * a withdrawn account and resumes the take after reinstatement.
 *
 * Already at AssemblyAI: the audio is gone, but the webhook has not saved the
 * words yet. Withhold the queue message only. Do not register the provider id
 * for erasure here — the deletion drain would DELETE it before the webhook
 * fetched the text. The webhook registers the erasure after it has the words.
 *
 * Neither copy exists: there is nothing to park and no webhook can arrive.
 * That is the audio-missing failure, not a withhold. Retiring it as a withhold
 * would leave the entry `transcribing` with nothing left to drive it.
 */
export function transcriptionWithdrawalAction(facts: {
  audioStillStored: boolean;
  submittedToVendor: boolean;
}): TranscriptionWithdrawalAction {
  if (facts.submittedToVendor) return "withhold";
  if (facts.audioStillStored) return "park";
  return "unrecoverable";
}
