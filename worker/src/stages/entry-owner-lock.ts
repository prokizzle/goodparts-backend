import { sql } from "../db.ts";
import { assertContentEpochFor, type ContentEpoch } from "./entry-alive-fence.ts";

/**
 * The account-locked, generation-fenced write every entry stage that touches
 * account-scoped rows goes through.
 *
 * WHAT THIS REPLACED, and why it is one module rather than a copy per stage.
 *
 * analyze.ts and map-relationships.ts each carried their own four-line
 * `generationHoldsJob` plus a `lock_account_for_write(ctx.userId)`, and
 * map-relationships.ts's comment justified the duplication on the grounds that a fence is
 * four lines of SQL. That was true while the fence asked ONE question. It now asks two —
 * "does my generation still hold this job" AND "whose entry is this" — and the second one
 * is answered by a bounded re-target loop, which is not something three stages may each
 * own a copy of. The predicate is still written out once; it is just written out HERE.
 *
 * THE HOLE. `ctx.userId` is resolved once, in processEntry, before the stage list runs
 * (pipeline.ts: `const owner = claim.ownerId`), and the stage list takes minutes.
 * `claim_anonymous_data` (20260920000019) re-owns `entries` and `pipeline_jobs` in one
 * transaction, does NOT advance `pipeline_jobs.attempt`, and deletes the anonymous source
 * account as its last step. It can therefore commit in the middle of a stage, and the only
 * thing the stage notices is nothing: the generation fence still passes, because the
 * generation genuinely did not move. Every write the stage then makes carries a uid that
 * no longer owns the entry, and usually no longer exists:
 *
 *   * `delete from public.entry_parts ... and user_id = <old uid>` matches NOTHING — the
 *     claim re-owned those rows — so a crisis entry re-owned mid-analysis keeps the
 *     previous run's non-crisis parts on screen. That is the exact GOO-659 outcome this
 *     fence exists to make impossible, reached by a different door.
 *   * `reconcile_part` / `reconcile_person` REFUSE outright. Both carry a tenancy guard —
 *     `if not exists(select 1 from public.entries where id = p_entry_id and user_id =
 *     p_user_id) then raise exception 'entry_not_found'` — so a stale uid raises P0002,
 *     measured, rather than writing a cross-tenant row. For an ENTRY_STAGES stage that
 *     throw is a TERMINAL failure on an entry whose analysis is finished and correct.
 *   * map-relationships' part lookups (`where user_id = <old uid>`) return nothing, so the
 *     stage silently writes no relationships at all.
 *
 * And the account lock was taken on that same stale uid, so it serialised this transaction
 * against nobody: the destination's withdrawal confirming pass holds the DESTINATION's
 * lock.
 *
 * THE FIX IS RE-TARGET, NOT REFUSE, and the distinction is the one db.ts already draws
 * between `failTranscription` and `completeTranscription`. A completion may not be
 * re-targeted because it carries a withdrawal decision taken outside the transaction,
 * against the old owner. These stages carry no such decision: `reconcile_part(owner,
 * entryId, …)` derives the owner's parts from the owner's OWN entry, and the entry moved
 * to the destination wholesale — with its `entry_parts`, its folded `parts` and its
 * `pipeline_jobs` row. It is the right write for either owner, which is precisely
 * `failTranscription`'s test for whether a re-lock is allowed.
 *
 * Refusing is also not a neutral fallback here. There is no second run to pick the work
 * up: `claim_anonymous_data` re-sends only PENDING queue rows and says so in its own
 * comment, and this entry's `entry_pipeline` message is LEASED, so the claim cannot reach
 * it. A stage that declined to write would leave the entry enriched with a summary and no
 * parts, with nothing left to produce them.
 *
 * THE ANCHOR IS `public.entries.user_id`, not `pipeline_jobs.user_id` and not
 * `ctx.userId`. The writes are entry-scoped — `entry_parts.entry_id` references `entries`,
 * and `reconcile_part`/`reconcile_person` are keyed on (user_id, entry_id) — so the uid
 * that has to be right is the uid of THIS ENTRY's owner; the job row is a proxy for it.
 * It is also the anchor every other locked writer in this PR re-reads under the lock
 * (`failTranscription`, `completeTranscription`, `withholdCompletedTranscription`,
 * `settleVendorSubmission`), and even the one fence that does read the job's owner,
 * `reserveTranscriptionSubmission`, hands its `moved` answer straight to a `getEntry` for
 * the owner it actually acts on (pipeline.ts). Anchoring here keeps all of them on one row.
 *
 * The fence predicate itself is UNCHANGED — entry, generation, `status = 'running'`. It is
 * the generation question and the generation is what it should ask. Adding `user_id` to it
 * would answer the ownership question with a refusal, which is the outcome ruled out above;
 * the ownership question is answered by the re-read instead.
 */
export const STAGE_OWNER_RETARGET_ROUNDS = 3;

/** The entry's current owner, or undefined when no entry row answered. */
async function entryOwner(tx: any, entryId: string): Promise<string | undefined> {
  const rows = await tx<{ user_id: string }[]>`
    select user_id from public.entries where id = ${entryId}
  `;
  // A test double returns undefined; production postgres.js always returns an array.
  // Mirrors settleVendorSubmission's read of the same row.
  return Array.isArray(rows) ? rows[0]?.user_id : undefined;
}

/**
 * Does `attempt` still hold this entry's job, asked inside the caller's transaction?
 *
 * The same predicate {@link updateEntryForGeneration} writes under — the claim's
 * generation AND its 'running' state — but asked HERE, after `lock_account_for_write`,
 * where it still constrains the writes that follow it in the same transaction. A fence
 * taken before the lock is only a fence until the lock blocks: this run can then sit
 * behind a newer crisis run's transaction for as long as that one holds the account, and
 * a `reconcile_part` afterwards recreates the `entry_parts` that run had just removed
 * (GOO-659).
 *
 * Asked AFTER the owner has settled, not before, for the same reason the lock comes first:
 * the answer is only meaningful once this transaction holds the right account's lock, and
 * a round that is about to come again should not have asked it at all.
 */
async function generationHoldsJob(tx: any, entryId: string, attempt: number): Promise<boolean> {
  const rows = await tx`
    select 1 from public.pipeline_jobs
     where entry_id = ${entryId} and attempt = ${attempt} and status = 'running'
  `;
  return rows.length > 0;
}

/**
 * Run `write` in ONE transaction that holds the entry owner's account lock and has
 * re-asked the generation fence inside it.
 *
 * `write` receives the owner read UNDER the lock and must scope every account-scoped
 * statement to it rather than to `ctx.userId`. It is not called at all when the generation
 * has been superseded.
 *
 * The owner is read TWICE and only the second read counts, exactly as `failTranscription`
 * and `settleVendorSubmission` do it. The first is unlocked and can only be a guess; the
 * claim takes `lock_account_for_write(v_anon)` before it re-owns anything, so once this
 * transaction holds that lock the claim has either already committed — and the re-read sees
 * the destination — or it cannot commit until this one does, and the re-read agreeing means
 * the guess stays right. There is no third ordering.
 *
 * `guessedOwner` (the stage's `ctx.userId`) is the fallback for an entry that no longer has
 * a row to read an owner from — the user deleted it, or the whole account went. That is the
 * behaviour these stages already had, and it keeps a unit suite's `sql` double, which
 * answers every unmatched read with `[]`, on the path it was written against.
 *
 * Exhaustion does NOT throw, unlike `failTranscription`'s. That one's caller leaves the
 * webhook unacked so a redelivery retries it; these stages are ENTRY_STAGES, where a throw
 * is a TERMINAL failure on an entry whose analysis has already been paid for and is
 * correct. The last round writes under the freshest owner it has instead — a row naming the
 * right account with a narrow serialisation gap is recoverable, a lost one is not, which is
 * `settleVendorSubmission`'s trade for the same reason. It is unreachable while a claim can
 * move an entry at most once (its source must be `is_anonymous` and it deletes that account
 * as its last step).
 *
 * The lock is taken on whatever the read returned, unguarded by `isUuid`, which is what
 * these stages already did — a non-uuid owner only ever reaches here from a unit double.
 *
 * GOO-1040: `epoch`, when the caller read one at the start of its run, is re-read after the owner
 * has settled and the generation still holds. A delete that committed since (delete_entry,
 * delete_app_data) moved it, and the run's inputs may hold the deleted entry's text, so this
 * throws ContentEpochMovedError and the transaction rolls back with nothing written. It is read
 * for the account this transaction locked; an epoch the run read for another account (the
 * anonymous one, before a claim re-owned the entry) is treated as moved, never checked under the
 * wrong lock. The caller's runner owns the replacement (entry-alive-fence.ts).
 */
export async function writeUnderEntryOwner(
  entryId: string,
  guessedOwner: string,
  attempt: number | undefined,
  write: (tx: any, owner: string) => Promise<void>,
  epoch?: ContentEpoch,
): Promise<void> {
  for (let round = 0; round < STAGE_OWNER_RETARGET_ROUNDS; round += 1) {
    const lastRound = round === STAGE_OWNER_RETARGET_ROUNDS - 1;
    const body = async (tx: any) => {
      // A guess at which account to lock. It is NOT trusted after the lock is taken.
      const lockOn = (await entryOwner(tx, entryId)) ?? guessedOwner;
      await tx`select public.lock_account_for_write(${lockOn}::uuid)`;
      // The read that decides. Read committed gives each statement its own snapshot, so
      // this one sees a claim that committed while the lock above was being waited on.
      const confirmed = await entryOwner(tx, entryId);
      if (confirmed !== undefined && confirmed !== lockOn) {
        // Locked the wrong account. Leave this round without writing — the advisory lock
        // is transaction-scoped, so ending the transaction releases it — and come round
        // again against the owner that is actually there.
        if (!lastRound) return "moved" as const;
        console.warn(
          "worker: stage write exhausted its re-targets, writing under the re-read owner",
          entryId,
          confirmed,
        );
      }
      const owner = confirmed ?? lockOn;
      if (attempt !== undefined && !(await generationHoldsJob(tx, entryId, attempt))) {
        return "superseded" as const;
      }
      // After the generation: a superseded run writes nothing either way, and a throw would only
      // make its runner pay for the stage again. The epoch checked is the one for the account
      // whose lock this holds; one read for another account (before a claim) counts as moved.
      await assertContentEpochFor(tx, epoch, lockOn);
      await write(tx, owner);
      return "applied" as const;
    };
    // `sql.begin` is absent from the unit suites' double, which is why every stage that
    // owns one of these transactions already carries this fallback. Without a transaction
    // a "moved" round cannot roll back, but nothing was written in one either.
    const outcome =
      typeof sql.begin === "function" ? ((await sql.begin(body)) as unknown as string) : await body(sql);
    if (outcome !== "moved") return;
    console.warn("worker: stage write re-targeted, the entry was re-owned", entryId);
  }
}
