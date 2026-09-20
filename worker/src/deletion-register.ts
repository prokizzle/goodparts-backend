import { eraseTranscript } from "./assemblyai.ts";
import {
  countBlockedDeletions,
  markDeletionErased,
  readOutstandingDeletions,
  recordDeletionFailure,
  type DeletionRegisterRow,
} from "./db.ts";
import { captureError } from "./sentry.ts";
import { eraseStorageObject, isStorageConfigured } from "./storage.ts";

// The consumer of public.deletion_register (GOO-670).
//
// delete_account() writes down, in the deleting transaction, every artifact the cascade
// could not reach: entry-audio objects the client's own best-effort purge missed, and
// AssemblyAI transcripts whose ids die with the entries row. Registering is not erasing.
// Without this drain the table is a list of promises nothing keeps, and the UI's
// "recorded for erasure" has no execution path behind it.
//
// The one rule the whole feature rests on: erased_at is written ONLY when the provider
// confirmed the artifact is gone. Everything else here follows from refusing to guess.

/**
 * Rows attempted per pass.
 *
 * Each row is one serial provider round trip, so this bounds the drain at roughly
 * 25 × (a few hundred ms) ≈ a couple of seconds of a poll iteration — short enough that
 * it never delays the transcription drain by more than one cycle, which matters because
 * this work is background cleanup for users who have already left and the queues are
 * serving users who are still here. It also clears an ordinary account's residue (a
 * handful of artifacts at most; on a healthy account, none) in a single pass, so the
 * batch limit only ever bites on a backlog.
 */
export const DELETION_DRAIN_BATCH = 25;

/**
 * Wall-clock ceiling for one pass, independent of how many rows it got through.
 *
 * The batch limit alone does NOT bound the pass: each row is a serial provider call with its
 * own 15s timeout, so a batch of failing rows could hold the poll loop for 25 x 15s — over
 * six minutes in which no live queue is served. The batch size bounds the work; this bounds
 * the TIME, which is the thing the live queues actually care about. Whatever is left stays
 * outstanding and is picked up next pass, oldest-first, exactly as if the batch had been
 * smaller.
 */
export const DELETION_PASS_BUDGET_MS = 20_000;

/**
 * How many unconfirmed attempts an artifact gets before the drain stops trying it.
 *
 * Deliberately NOT config.maxAttempts (3), which governs pgmq redelivery of live user
 * work: there a fast give-up protects the queue, here a give-up abandons a data-deletion
 * promise, so the ceiling is loose. It exists only so a permanently poisoned row — a
 * malformed ref, an artifact the provider will never accept a delete for — cannot spin
 * against a provider forever. A blocked row is logged, never erased and never dropped,
 * so raising the ceiling later resumes exactly where it stopped.
 */
export const DELETION_MAX_ATTEMPTS = 10;

/**
 * last_error is untyped text and the input is a provider response, which on a bad day is
 * an HTML error page. Truncate before it reaches the row: the column is for diagnosing a
 * stuck artifact, and an unbounded write of remote content into a table nobody reads
 * routinely is how a diagnostic column becomes a storage problem.
 */
const LAST_ERROR_MAX_CHARS = 500;

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, LAST_ERROR_MAX_CHARS);
}

/**
 * Erase one artifact at its provider. Throws unless the provider confirmed it is gone —
 * both helpers below treat a 404 / "already absent" as confirmation, because absence is
 * the end state being asked for.
 *
 * Returns false for an artifact this worker cannot act on right now — an unknown
 * artifact_kind, or a storage object on a worker with no Storage credentials. Skipping
 * without recording a failure is the only non-destructive answer in both cases: recording
 * one would burn a row's attempts against the ceiling for a local configuration or
 * deployment-ordering artefact, so a later, properly configured worker would arrive to
 * find the artifact already written off.
 *
 * The table's check constraint bounds the kind set, but a migration adding a kind lands
 * before the worker that understands it, so this worker WILL see unknown kinds in that
 * window.
 */
async function eraseArtifact(row: DeletionRegisterRow): Promise<boolean> {
  switch (row.artifactKind) {
    case "storage_object":
      // Gated per kind rather than for the whole pass. Storage and AssemblyAI are separate
      // credentials, and skipping the entire drain when only Storage is missing would leave
      // transcripts — which need nothing but the AssemblyAI key — unerased with no signal
      // that anything was skipped. A deletion promise silently doing nothing at all is the
      // exact failure this feature exists to prevent.
      if (!isStorageConfigured()) {
        console.warn(
          "deletion-register: Storage unconfigured, leaving object outstanding",
          row.id,
        );
        return false;
      }
      await eraseStorageObject(row.artifactRef);
      return true;
    case "assemblyai_transcript":
      await eraseTranscript(row.artifactRef);
      return true;
    default:
      console.warn(
        "deletion-register: unknown artifact_kind, leaving row outstanding",
        row.id,
        row.artifactKind,
      );
      return false;
  }
}

/**
 * Erase the outstanding registered artifacts, oldest first, and confirm each one.
 *
 * Best-effort by contract: this NEVER throws and never rejects. It runs inside the same
 * poll iteration as the queue drains, and a failure to clean up after a departed user
 * must not cost a present user their entry — hence the outer catch as well as the
 * per-row one.
 *
 * @returns the number of artifacts confirmed erased in this pass.
 */
export async function drainDeletionRegister(): Promise<number> {
  let erased = 0;
  try {
    const blocked = await countBlockedDeletions(DELETION_MAX_ATTEMPTS);
    if (blocked > 0) {
      // These rows are invisible to every other signal — excluded from the work query,
      // never deleted, and erased_at still null. This log line is the only thing that
      // distinguishes "nothing left to erase" from "artifacts this worker has given up
      // on", and they mean opposite things for a deletion promise.
      console.warn(
        "deletion-register: artifacts past the attempts ceiling, not retried",
        blocked,
        DELETION_MAX_ATTEMPTS,
      );
    }

    const rows = await readOutstandingDeletions(DELETION_DRAIN_BATCH, DELETION_MAX_ATTEMPTS);
    // Serial, not concurrent. There is no latency requirement here — every owner of this
    // residue is already gone — and serial keeps the pass's provider pressure and its
    // share of the poll iteration predictable next to the queue drains it shares with.
    const deadline = Date.now() + DELETION_PASS_BUDGET_MS;
    for (const row of rows) {
      // Checked before each row rather than after, so the budget bounds when the pass STOPS
      // starting new provider calls. A row already in flight still runs to its own timeout —
      // that is the granularity available without cancelling a delete mid-request, which
      // would leave us unable to say whether the provider acted on it.
      if (Date.now() >= deadline) {
        console.warn(
          "deletion-register: pass budget spent, remaining rows deferred to the next pass",
          rows.length - erased,
        );
        break;
      }
      try {
        const handled = await eraseArtifact(row);
        if (!handled) continue;
        // Only reached when the provider confirmed. A throw above skips this line, which
        // is the whole mechanism: erased_at cannot be written on an unconfirmed response.
        await markDeletionErased(row.id);
        erased += 1;
      } catch (err) {
        console.error(
          "deletion-register: erase failed, will retry",
          row.id,
          row.artifactKind,
          err,
        );
        captureError(err, {
          flow: "drainDeletionRegister",
          registerId: String(row.id),
          artifactKind: row.artifactKind,
        });
        // If THIS write throws it escapes to the outer catch and abandons the rest of the
        // batch on purpose: the database is the thing that just failed, so the remaining
        // rows would fail their bookkeeping too. The next pass re-reads them unchanged.
        await recordDeletionFailure(row.id, describeError(err));
      }
    }
  } catch (err) {
    console.error("deletion-register: drain pass failed", err);
    captureError(err, { flow: "drainDeletionRegister" });
  }
  return erased;
}
