/**
 * The fence a post-enrichment write takes so it cannot outlive a per-app delete (GOO-835).
 *
 * WHY. Post-enrichment stages read the user's journal, spend minutes in model calls, then write
 * rows keyed only on `user_id`: forecasts, memory, insights, prompts, llm_calls. They used to rely
 * on one thing to stop a write for data the user has deleted: the `user_id` foreign key to
 * `auth.users`, which fails once `delete_account` removes the account (GOO-510). A per-app delete,
 * `delete_app_data('goodparts')`, keeps the account, so that check never fires, and a run already
 * past `purge_pgmq_for_user` would write a summary of a journal that no longer exists.
 *
 * THE FENCE. Inside the write's own transaction, take `lock_account_for_write(user)` — the lock
 * `delete_app_data` holds for its whole delete — and then confirm the entry this run was started
 * for still exists under that user. Either the delete committed first, so the entry is gone and
 * the stage writes nothing, or the write commits first and the delete then removes what it wrote.
 * The check is positive (the entry is there), not inferred from a constraint failing.
 *
 * The entry is anchored on `user_id` as well as `id`: an entry a claim re-owned mid-run belongs to
 * another account now, and these stages read their inputs under the old one, so they skip rather
 * than write the source account's synthesis over the destination's.
 */
export async function entryStillOwned(
  tx: any,
  entryId: string,
  userId: string,
  epoch?: ContentEpoch,
): Promise<boolean> {
  await tx`select public.lock_account_for_write(${userId}::uuid)`;
  // GOO-1040: after the lock, before anything is written. Throws when it moved.
  await assertContentEpoch(tx, epoch);
  const rows = await tx`
    select 1 from public.entries where id = ${entryId}::uuid and user_id = ${userId}::uuid
  `;
  return Array.isArray(rows) && rows.length > 0;
}

/**
 * The account content epoch a run read its inputs under (GOO-1040, decision 032).
 *
 * `profiles.content_epoch` is bumped by delete_entry and delete_app_data_goodparts in the same
 * transaction that removes content. A run that read the journal before that commit may have read
 * the deleted entry (a quote, a summary, a part description it fed), and nothing it writes records
 * which entries it read. So every write that derives text from more than one entry re-reads the
 * epoch under `lock_account_for_write`, the lock the delete holds for its whole transaction, and
 * writes nothing when it moved: either the delete committed first and the run's inputs are stale,
 * or the write commits first and the delete then clears what it wrote (and queues the rebuild).
 *
 * `userId` is the account the epoch was read for, which is the account whose journal the run read.
 * A claim that re-owns the entry mid-run does not move it: the anonymous account's profile goes
 * with the claim, and a missing profile reads as 0, as it did before the account had one.
 */
export interface ContentEpoch {
  userId: string;
  value: number;
}

/**
 * Thrown from inside a write transaction when the account's content epoch moved since the run
 * read it. Throwing rolls the transaction back, so nothing the stage wrote in it lands. The runner
 * that owns the run decides what replaces it: post-enrichment re-enqueues the entry, the entry
 * pipeline re-runs the stage, resynthesis re-sends its message.
 */
export class ContentEpochMovedError extends Error {
  readonly userId: string;
  readonly readEpoch: number;
  readonly currentEpoch: number;

  constructor(userId: string, readEpoch: number, currentEpoch: number) {
    super(`content epoch moved from ${readEpoch} to ${currentEpoch}`);
    this.name = "ContentEpochMovedError";
    this.userId = userId;
    this.readEpoch = readEpoch;
    this.currentEpoch = currentEpoch;
  }
}

/**
 * Thrown from inside a write transaction when a single-entry delete was begun on the account during
 * the run (GOO-1040, decision 032 option b). begin_entry_delete moves no epoch, so a run that passed
 * the worker's gate (account-delete-gate.ts) before the begin would otherwise write text it may have
 * built from the deleting entry's derived text. A subclass of the moved-epoch error, so every runner
 * that already aborts and re-sends on one does the same here: post-enrichment re-enqueues its entry,
 * resynthesis re-sends its message, and the next delivery meets the gate. The entry pipeline does not
 * re-run the stage (runEntryStage): it releases the job and re-sends (processEntry, `deferred`).
 */
export class DeleteBegunError extends ContentEpochMovedError {
  constructor(userId: string, epoch: number) {
    super(userId, epoch, epoch);
    this.name = "DeleteBegunError";
    this.message = "a delete was begun on the account during the run";
  }
}

/**
 * A run a moved epoch aborted (post_enrichment for one entry, a resynthesis message) is re-sent,
 * never dropped: the resynthesis is the only thing that re-derives what delete_entry cleared, and
 * the post-enrichment run is the entry's own reflection, prompts and insights. A bound on the
 * re-sends turned a burst of deletes into lost work. The payload's `epoch_aborts` counts them:
 * every abort needs a delete that committed during the run, so the chain ends once the user stops
 * deleting. Not a retry budget for failures.
 *
 * Only the resynthesis re-send waits, longer each time, so a burst does not pay for a full rebuild
 * between each delete. The post-enrichment re-send never waits: a delayed q_post_enrichment row
 * still counts as the entry's live message, and begin_entry_delete would refuse that entry for
 * the whole delay (pipeline.ts, requeueAfterEpochAbort).
 */
export const EPOCH_ABORT_BASE_DELAY_SECONDS = 30;
export const EPOCH_ABORT_MAX_DELAY_SECONDS = 300;
/** The abort count at which a chain is reported to Sentry, once, at warning level. */
export const EPOCH_ABORT_REPORT_AT = 3;

/** The pgmq delay for the re-send after `priorAborts` earlier aborts: doubling, capped. */
export function epochAbortDelaySeconds(priorAborts: number): number {
  const n = Number.isFinite(priorAborts) && priorAborts > 0 ? Math.floor(priorAborts) : 0;
  // 2**n overflows to Infinity long before it matters; min() still answers the cap.
  return Math.min(EPOCH_ABORT_BASE_DELAY_SECONDS * 2 ** n, EPOCH_ABORT_MAX_DELAY_SECONDS);
}

export function isContentEpochMoved(err: unknown): err is ContentEpochMovedError {
  return err instanceof ContentEpochMovedError;
}

/**
 * For a catch that degrades a failed model call to a fallback: rethrow a fenced error (a moved
 * epoch, or a delete begun on the account) before degrading. Those are aborts the runner re-sends
 * on, not failures; swallowing one lets the run go on and reports a refusal as a failure.
 * model-gate-catch-contract.test.ts holds every catch around chat() and embed() to it.
 */
export function rethrowIfFenced(err: unknown): void {
  if (isContentEpochMoved(err)) throw err;
}

/** The account's content epoch: 0 when it has no profile row, or the read answers nothing usable. */
export async function readContentEpoch(db: any, userId: string): Promise<number> {
  const rows = await db`
    select content_epoch from public.profiles where user_id = ${userId}::uuid
  `;
  const value = Array.isArray(rows) ? Number(rows[0]?.content_epoch ?? 0) : 0;
  return Number.isFinite(value) ? value : 0;
}

/** Read the epoch a run starts under. */
export async function startContentEpoch(db: any, userId: string): Promise<ContentEpoch> {
  return { userId, value: await readContentEpoch(db, userId) };
}

/**
 * Throw {@link DeleteBegunError} when a delete is begun on the account, else
 * {@link ContentEpochMovedError} when the epoch moved. Call it inside the write transaction, after
 * `lock_account_for_write`, which begin_entry_delete and delete_entry also take: before the lock, a
 * begin or a delete can still commit between the check and the write. No epoch (a caller that never
 * read one) passes. One read: the epoch, and whether any entry of the account is stamped.
 */
export async function assertContentEpoch(tx: any, epoch: ContentEpoch | undefined): Promise<void> {
  if (epoch === undefined) return;
  const rows = await tx`
    select (select content_epoch from public.profiles where user_id = ${epoch.userId}::uuid) as content_epoch,
           exists (select 1 from public.entries
                    where user_id = ${epoch.userId}::uuid and deleting_at is not null) as delete_begun
  `;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  const value = Number(row?.content_epoch ?? 0);
  const current = Number.isFinite(value) ? value : 0;
  if (row?.delete_begun === true) throw new DeleteBegunError(epoch.userId, current);
  if (current !== epoch.value) throw new ContentEpochMovedError(epoch.userId, epoch.value, current);
}

/**
 * {@link assertContentEpoch} for a write that holds `account`'s lock, which may not be the account
 * the run read its epoch for: a claim re-owns an entry mid-run, and writeUnderEntryOwner re-targets
 * to the new owner. Checking the old account's epoch there would check nothing (the destination's
 * deletes never move it, and a claimed-away profile reads 0 every time), so a different account is
 * itself a moved epoch: the runner re-reads it for the entry's owner and runs again.
 */
export async function assertContentEpochFor(tx: any, epoch: ContentEpoch | undefined, account: string): Promise<void> {
  if (epoch === undefined) return;
  if (epoch.userId !== account) {
    throw new ContentEpochMovedError(epoch.userId, epoch.value, await readContentEpoch(tx, account));
  }
  await assertContentEpoch(tx, epoch);
}

/**
 * The fence for a write that has no triggering entry (the resynthesis queue): the account lock,
 * then the epoch. It replaces {@link entryStillOwned}, whose positive check needs an entry that
 * still exists, for a run that was started because an entry stopped existing.
 */
export async function accountEpochHolds(tx: any, epoch: ContentEpoch): Promise<void> {
  await tx`select public.lock_account_for_write(${epoch.userId}::uuid)`;
  await assertContentEpoch(tx, epoch);
}

/**
 * The fence every post-enrichment write that reads more than its own entry takes, chosen by the
 * run: a resynthesis run (`accountScoped`) fences on the account and the epoch alone; every other
 * run on its entry still being owned (GOO-835) and on the epoch. False means "write nothing";
 * a moved epoch throws.
 */
export async function stageWriteFence(
  tx: any,
  ctx: { entryId: string; userId: string; contentEpoch?: ContentEpoch; accountScoped?: boolean },
): Promise<boolean> {
  if (ctx.accountScoped === true) {
    // An account-scoped run has no entry to anchor on, so the epoch is its whole fence.
    if (ctx.contentEpoch === undefined) throw new Error("an account-scoped write needs the epoch its run read");
    await accountEpochHolds(tx, ctx.contentEpoch);
    return true;
  }
  return entryStillOwned(tx, ctx.entryId, ctx.userId, ctx.contentEpoch);
}
