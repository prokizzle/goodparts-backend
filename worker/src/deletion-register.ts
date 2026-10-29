import { eraseTranscript } from "./assemblyai.ts";
import {
  isKeyArtifactKind,
  isTransientKeyError,
  KEY_ARTIFACT_KINDS,
  type KeyErasureDeps,
  liveKeyErasureDeps,
  rekeyClaim,
  shredContentKey,
} from "./content-key-erasure.ts";
import {
  admitVendorErasureKinds,
  analyticsIdsOwned,
  countBlockedDeletions,
  markDeletionCovered,
  markDeletionErased,
  readOutstandingDeletions,
  recordDeletionFailure,
  recordPermanentDeletionFailure,
  type DeletionRegisterRow,
} from "./db.ts";
import {
  DB_CONNECTION_FINGERPRINT,
  FAILURES_TO_ESCALATE,
  dbConnectionStreak,
  isTransientConnectionError,
  type FailureStreak,
} from "./db-transient.ts";
import { erasePostHogPerson, isPostHogErasureConfigured } from "./posthog-erasure.ts";
import { erasePostHogPersonIfOrphan } from "./posthog-orphan-erasure.ts";
import { eraseRevenueCatSubscriber, isRevenueCatErasureConfigured } from "./revenuecat-erasure.ts";
import { isSealingEnabled } from "./sealing/enabled.ts";
import { failureCode } from "./sealing/failure-code.ts";
import { captureError } from "./sentry.ts";
import { eraseStorageObject, isStorageConfigured } from "./storage.ts";
import { liveUserRekeyDeps, parseUserRekey, rekeyUser, type UserRekeyDeps } from "./user-rekey.ts";
import { createVendorBackoff } from "./vendor-backoff.ts";
import { VendorErasureError } from "./vendor-erasure-error.ts";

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
//
// A dropped database connection is not reported the first time (GOO-756). The drain runs on
// every poll pass, so the next pass, about two seconds later, is the retry, and postgres.js
// reconnects for it. Sending an event for a one-off drop is what cost GOO-756: the Linear
// alert rules have no level filter, so even a warning would have filed Urgent tickets. The
// drop goes into the process's one dropped-connection streak (db-transient.ts), which the
// poll loop adds its own dropped queue reads to and ends on a clean pass. A database that is
// down altogether never reaches this drain, because the queue read before it throws first,
// but that read's failure lands on the same streak. It sends an event once it has lasted
// 30 s across at least three failed passes, then one every ten minutes while it stays open,
// all under one fingerprint, so an outage is one Sentry issue whichever site saw it.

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
 * The vendor records an account deletion leaves behind (GOO-867, 20261001000004): the
 * PostHog person (ref = profiles.analytics_id) and the RevenueCat customer (ref = the uid),
 * plus the PostHog person of an anonymous account an operator swept, erased only when nothing
 * live owns it (posthog_person_if_orphan, GOO-882, 20261001000006). The auth.users trigger
 * writes them to vendor_erasure_inbox; this drain admits exactly these kinds into the register
 * (admitVendorRows) and erases them.
 */
export const VENDOR_ARTIFACT_KINDS = [
  "posthog_person",
  "revenuecat_subscriber",
  "posthog_person_if_orphan",
] as const;
export type VendorArtifactKind = (typeof VENDOR_ARTIFACT_KINDS)[number];

/**
 * How old a vendor row must be before the drain touches it.
 *
 * The row is written in the deleting transaction, while the app may still be flushing its
 * last PostHog batch and calling Purchases.logOut. Erasing inside that window lets a late
 * event or SDK call recreate the person or the customer we just deleted, under the same id,
 * and nothing would ever register it again. Fifteen minutes is far past any flush or retry
 * the SDKs make, and nobody is waiting on these rows.
 */
export const VENDOR_SETTLE_SECONDS = 15 * 60;

function isVendorKind(kind: string): kind is VendorArtifactKind {
  return (VENDOR_ARTIFACT_KINDS as readonly string[]).includes(kind);
}

/** Vendor kinds paused or suspended after the vendor itself failed (GOO-883). */
const vendorBackoff = createVendorBackoff(VENDOR_ARTIFACT_KINDS);
/**
 * GOO-1035 review: the key kinds pause together on a transient AWS or database failure. Both run
 * on the same KMS key and DynamoDB table, so a throttled call for one is a throttled call for the
 * other. A paused kind is left out of the work query and charges nothing, as a paused vendor does.
 */
const keyBackoff = createVendorBackoff(KEY_ARTIFACT_KINDS);

const VENDOR_CONFIGURED: Record<VendorArtifactKind, () => boolean> = {
  posthog_person: () => isPostHogErasureConfigured(),
  revenuecat_subscriber: () => isRevenueCatErasureConfigured(),
  posthog_person_if_orphan: () => isPostHogErasureConfigured(),
};

/**
 * Kinds already reported as unconfigured by this process. The drain runs every poll pass
 * (about two seconds), so warning per pass would bury the log; once per process per kind is
 * enough to say the records are pending and why. No ref and no uid in the line.
 */
const warnedUnconfigured = new Set<VendorArtifactKind>();

function warnUnconfiguredOnce(kind: VendorArtifactKind): void {
  if (warnedUnconfigured.has(kind)) return;
  warnedUnconfigured.add(kind);
  console.warn(
    "deletion-register: vendor erasure unconfigured, its rows stay outstanding until a configured worker drains them",
    kind,
  );
}

/** Test seam: forget what was reported, so each test sees its own first warning. */
export function resetUnconfiguredVendorWarnings(): void {
  warnedUnconfigured.clear();
  admitFailureReported = false;
  vendorBackoff.reset();
  keyBackoff.reset();
}

/**
 * Inbox rows admitted per pass. Far above any real deletion rate; it only bounds the first pass
 * after a deploy, when everything deleted since the migration is waiting.
 */
export const VENDOR_ADMIT_BATCH = 500;

let admitFailureReported = false;

/**
 * Move the vendor rows the auth.users trigger wrote to vendor_erasure_inbox into the register.
 * They are kept apart because a worker that does not know a kind would skip it at the head of
 * its oldest-first batch and stop erasing everything else. So each worker admits only the kinds
 * it can erase (GOO-882): a kind a later migration adds waits in the inbox for its worker.
 *
 * A failure here must not cost the pass its Storage and AssemblyAI erasures, so it is logged and
 * reported once per process, and the pass goes on. A dropped connection is rethrown instead: the
 * register reads would fail the same way, and the outer catch puts it on the shared streak.
 */
async function admitVendorRows(): Promise<void> {
  try {
    // The content-key kinds (GOO-1035) share the inbox. They are admitted only while sealing is on,
    // the only time this worker has the AWS rights to act on them; otherwise they wait there.
    const kinds = isSealingEnabled() ? [...VENDOR_ARTIFACT_KINDS, ...KEY_ARTIFACT_KINDS] : VENDOR_ARTIFACT_KINDS;
    await admitVendorErasureKinds(kinds, VENDOR_ADMIT_BATCH);
  } catch (err) {
    if (isTransientConnectionError(err)) throw err;
    if (admitFailureReported) return;
    admitFailureReported = true;
    console.error("deletion-register: could not admit vendor erasures, continuing without them", err);
    captureError(err, { flow: "admitVendorErasures" });
  }
}

/**
 * The vendor kinds this pass must not call: the ones with no credentials (each reported once
 * per process), and the ones paused or suspended after a vendor failure. Both are left out of
 * the work query in SQL, so they spend no attempts and cannot crowd the batch.
 */
function unavailableVendorKinds(): VendorArtifactKind[] {
  const missing = VENDOR_ARTIFACT_KINDS.filter((kind) => !VENDOR_CONFIGURED[kind]());
  for (const kind of missing) warnUnconfiguredOnce(kind);
  const backedOff = vendorBackoff.unavailable();
  return VENDOR_ARTIFACT_KINDS.filter((kind) => missing.includes(kind) || backedOff.includes(kind));
}

/**
 * Book a failed erasure. A vendor's VendorErasureError is answered by its disposition
 * (GOO-883); anything else charges the row one attempt and is retried next pass, as before.
 * Log lines carry the register id, the kind and the status: never the ref, never a body.
 */
async function recordEraseFailure(row: DeletionRegisterRow, err: unknown): Promise<void> {
  const tags = {
    flow: "drainDeletionRegister",
    registerId: String(row.id),
    artifactKind: row.artifactKind,
  };
  if (isKeyArtifactKind(row.artifactKind) && isTransientKeyError(err)) {
    let pausedMs = 0;
    for (const kind of KEY_ARTIFACT_KINDS) pausedMs = keyBackoff.pause(kind, undefined);
    console.warn("deletion-register: key erasure unavailable, key kinds paused, row not charged", row.id, failureCode(err), pausedMs);
    captureError(err, { ...tags, code: failureCode(err) }, "warning");
    return;
  }
  if (err instanceof VendorErasureError && isVendorKind(row.artifactKind)) {
    const kind = row.artifactKind;
    switch (err.disposition) {
      case "config":
        // The key, not the row, is wrong: charging rows would write off every one of them
        // within seconds. The kind stops until a revision with a working key serves, and the
        // alert fires once per process.
        if (vendorBackoff.suspend(kind)) {
          console.error(
            "deletion-register: vendor refused the worker's credentials, kind suspended until redeploy",
            kind,
            err.status,
          );
          captureError(err, { ...tags, vendor_config: "true", status: String(err.status) }, "error");
        }
        return;
      case "transient": {
        const pausedMs = vendorBackoff.pause(kind, err.retryAfterMs);
        console.warn("deletion-register: vendor unavailable, kind paused", kind, err.status, pausedMs);
        captureError(err, { ...tags, status: String(err.status) }, "warning");
        await recordDeletionFailure(row.id, describeError(err));
        return;
      }
      case "permanent":
        console.error("deletion-register: vendor refused the erasure, row blocked", row.id, kind, err.status);
        captureError(err, { ...tags, status: String(err.status) });
        await recordPermanentDeletionFailure(row.id, describeError(err), DELETION_MAX_ATTEMPTS);
        return;
    }
  }
  console.error("deletion-register: erase failed, will retry", row.id, row.artifactKind, err);
  captureError(err, tags);
  await recordDeletionFailure(row.id, describeError(err));
}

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
 * Report a failed pass. Anything but a dropped connection is reported as it always was, and
 * does not touch the streak: counting it would start the connection streak part-way up, with
 * its clock already running, so the escalation would fire on the wrong pass.
 */
function reportPassFailure(err: unknown, streak: FailureStreak): void {
  if (!isTransientConnectionError(err)) {
    console.error("deletion-register: drain pass failed", err);
    captureError(err, { flow: "drainDeletionRegister" });
    return;
  }
  const n = streak.fail();
  if (n < FAILURES_TO_ESCALATE) {
    console.warn("deletion-register: transient connection error, next pass retries", n, err);
    return;
  }
  console.error("deletion-register: drain pass failed", n, err);
  // Only once the streak is 30 s old as well (ESCALATE_AFTER_MS): a burst that fails several
  // pooled sockets in a row and heals inside that is a blip, not an outage. After that, one
  // event every REPORT_INTERVAL_MS while the streak stays open; the passes in between add log
  // lines. n counts the poll loop's dropped reads as well as this drain's, since the streak
  // is shared, and the fingerprint is the one the loop reports it under.
  if (streak.shouldEscalate()) {
    captureError(
      err,
      { flow: "drainDeletionRegister", db_transient: "true", streak: String(n) },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
  }
}

/**
 * What became of one row: confirmed erased, settled without a deletion because a live account
 * owns the record (GOO-882), or skipped because this worker cannot act on it right now.
 */
type EraseOutcome = "erased" | "covered" | "skipped";

/**
 * Erase one artifact at its provider. Throws unless the provider confirmed it is gone —
 * both helpers below treat a 404 / "already absent" as confirmation, because absence is
 * the end state being asked for.
 *
 * Returns "skipped" for an artifact this worker cannot act on right now — an unknown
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
let keyErasureDeps: KeyErasureDeps | null = null;

function keyErasure(): KeyErasureDeps {
  keyErasureDeps ??= liveKeyErasureDeps(DELETION_MAX_ATTEMPTS);
  return keyErasureDeps;
}

let userRekeyDeps: UserRekeyDeps | null = null;

function userRekey(): UserRekeyDeps {
  userRekeyDeps ??= liveUserRekeyDeps();
  return userRekeyDeps;
}

async function eraseArtifact(row: DeletionRegisterRow, deadline: number): Promise<EraseOutcome> {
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
        return "skipped";
      }
      await eraseStorageObject(row.artifactRef);
      return "erased";
    case "assemblyai_transcript":
      await eraseTranscript(row.artifactRef);
      return "erased";
    // The vendor kinds are left out of the work query while unconfigured, so these gates only
    // catch a key removed between the read and the call. Same answer as Storage: skip without
    // charging an attempt.
    case "posthog_person":
      if (!isPostHogErasureConfigured()) {
        warnUnconfiguredOnce("posthog_person");
        return "skipped";
      }
      await erasePostHogPerson(row.artifactRef);
      return "erased";
    case "revenuecat_subscriber":
      if (!isRevenueCatErasureConfigured()) {
        warnUnconfiguredOnce("revenuecat_subscriber");
        return "skipped";
      }
      await eraseRevenueCatSubscriber(row.artifactRef);
      return "erased";
    // GOO-882: the person of an anonymous account an operator swept. Deleted only when none of
    // its distinct ids belongs to a live account; otherwise the owner's deletion erases it, and
    // the row settles as covered. No person at all is the end state, so it counts as erased.
    // GOO-1035: crypto-shredding. Both need the AWS rights only sealing has; a row admitted while it
    // was on waits, uncharged, if it has since been switched off (it is also left out of the work
    // query then, so it cannot crowd the batch).
    case "content_key":
      if (!isSealingEnabled()) return "skipped";
      return shredContentKey(row.artifactRef, keyErasure());
    case "claim_rekey":
      if (!isSealingEnabled()) return "skipped";
      // The pass's deadline, so ten sweeps cannot hold the polling loop (GOO-1035 review).
      return rekeyClaim({ sourceId: row.artifactRef, destinationId: row.userId }, keyErasure(), deadline);
    case "user_rekey":
      if (!isSealingEnabled()) return "skipped";
      // GOO-1136: a rotated user's reseal, then the old version's wrap goes. The pass's deadline too.
      return rekeyUser(parseUserRekey(row.artifactRef, row.userId), userRekey(), deadline);
    case "posthog_person_if_orphan": {
      if (!isPostHogErasureConfigured()) {
        warnUnconfiguredOnce("posthog_person_if_orphan");
        return "skipped";
      }
      const outcome = await erasePostHogPersonIfOrphan(row.artifactRef, analyticsIdsOwned);
      return outcome === "covered" ? "covered" : "erased";
    }
    default:
      console.warn(
        "deletion-register: unknown artifact_kind, leaving row outstanding",
        row.id,
        row.artifactKind,
      );
      return "skipped";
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
 * @param streak the dropped-connection streak a failed pass adds to. worker.ts passes nothing
 *   and gets the process's one, dbConnectionStreak; tests pass a fresh one so no count
 *   carries between them. The drain never ends it: runLoop does, on the clean end of a pass.
 * @returns the number of artifacts confirmed erased in this pass.
 */
export async function drainDeletionRegister(
  streak: FailureStreak = dbConnectionStreak,
): Promise<number> {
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

    await admitVendorRows();
    const rows = await readOutstandingDeletions(DELETION_DRAIN_BATCH, DELETION_MAX_ATTEMPTS, {
      skipKinds: [...unavailableVendorKinds(), ...(isSealingEnabled() ? keyBackoff.unavailable() : KEY_ARTIFACT_KINDS)],
      settleKinds: VENDOR_ARTIFACT_KINDS,
      settleSeconds: VENDOR_SETTLE_SECONDS,
    });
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
      // A vendor that failed earlier in this batch is not called again for the rest of it.
      if (isVendorKind(row.artifactKind) && vendorBackoff.isUnavailable(row.artifactKind)) continue;
      if (isKeyArtifactKind(row.artifactKind) && keyBackoff.isUnavailable(row.artifactKind)) continue;
      let outcome: EraseOutcome;
      try {
        outcome = await eraseArtifact(row, deadline);
      } catch (err) {
        // If the bookkeeping write throws it escapes to the outer catch and abandons the rest
        // of the batch on purpose: the database is the thing that just failed, so the
        // remaining rows would fail their bookkeeping too. The next pass re-reads them.
        await recordEraseFailure(row, err);
        continue;
      }
      if (outcome === "skipped") continue;
      if (isVendorKind(row.artifactKind)) vendorBackoff.succeeded(row.artifactKind);
      if (isKeyArtifactKind(row.artifactKind)) for (const kind of KEY_ARTIFACT_KINDS) keyBackoff.succeeded(kind);
      if (outcome === "covered") {
        // Nothing was deleted, so it is not counted as erased. Outside the per-row catch for
        // the same reason as markDeletionErased below.
        await markDeletionCovered(row.id);
        continue;
      }
      // Only reached when the provider confirmed. A throw above skips this line, which
      // is the whole mechanism: erased_at cannot be written on an unconfirmed response.
      //
      // Outside the per-row catch (GOO-756): the provider has already confirmed, so a
      // failure here is the database's. Charging an attempt would count an erased artifact
      // against the ceiling. It escapes to the outer catch instead, and the next pass
      // erases again (a 404 counts as confirmed) and writes erased_at.
      await markDeletionErased(row.id);
      erased += 1;
    }
  } catch (err) {
    reportPassFailure(err, streak);
  }
  return erased;
}
