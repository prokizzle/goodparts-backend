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
export async function entryStillOwned(tx: any, entryId: string, userId: string): Promise<boolean> {
  await tx`select public.lock_account_for_write(${userId}::uuid)`;
  const rows = await tx`
    select 1 from public.entries where id = ${entryId}::uuid and user_id = ${userId}::uuid
  `;
  return Array.isArray(rows) && rows.length > 0;
}
