import { sql } from "../db.ts";
import { entryStillOwned } from "./entry-alive-fence.ts";
import { revalidateActiveInsights } from "./insight-evidence.ts";
import type { GateThresholds, SynthesisStats } from "./insight-gate.ts";
import type { GatedInsight, ParsedReply } from "./synthesize-memory.ts";

/** GOO-1005: synthesize-memory's write transaction and its memory-row writes. */

export type Tx = typeof sql;

/** GOO-1006: what the cadence stamp records, from the stats row read at the top of the run. */
export type SynthesisStamp = Pick<SynthesisStats, "takeCount" | "readAt">;

/**
 * The one transaction every non-crisis reply writes in, including a malformed or 0-pass one.
 * Keep-on-fail (GOO-1005): the insight set is replaced only when at least one insight passed the
 * gate. Otherwise the existing set stays, but only after the user's active insights are re-checked
 * against the full gate under the lock: the SQL backstop is looser, so an ungated insight an old
 * worker wrote would otherwise survive every later run. Failures are expired, and `write` gets the
 * survivors' titles as key_insights, never the stored array. Per-reply bookkeeping belongs here,
 * after the lock, so it lands on every reply.
 *
 * GOO-1006: the cadence stamp is that bookkeeping. It is written right after the lock, before the
 * re-validation and `write`, so every non-crisis reply that reaches this transaction records its
 * run (a 0-pass, empty or malformed one too) and commits it with whatever else the reply writes,
 * unless a run that read later already committed: that run's pair is kept (stampSynthesisRun).
 * A crisis run never calls this, and a run whose entry was deleted during the model call stamps
 * nothing, like it writes nothing.
 *
 * The re-validation dates its expiries at this run's read instant only when this run's stamp
 * landed: then the stored synthesized_at is that instant, so the run's own expiries never read as
 * "expired after the last run" and cannot fire the insights_expired override on the next upload.
 * When a newer run's pair was kept, backdating to this run's earlier read would date the expiry
 * before the stored synthesized_at (and possibly before the insight's own created_at, if that run
 * wrote it), hiding a set emptied after the recorded run from the override. Those expiries are
 * dated now() instead. revalidateActiveInsights also never dates one before the insight existed.
 */
export async function writeInsightTransaction(
  ctx: { entryId: string; userId: string },
  stamp: SynthesisStamp,
  kept: GatedInsight[],
  thresholds: GateThresholds,
  write: (tx: Tx, keyInsights: string[]) => Promise<void>,
): Promise<void> {
  await sql.begin(async (rawTx) => {
    const tx = rawTx as unknown as Tx;
    // GOO-835: the journal this run read may have been deleted during the model call.
    if (!(await entryStillOwned(tx, ctx.entryId, ctx.userId))) return;
    // GOO-1005: serialise this user's insight writes, so two runs cannot interleave a delete
    // and an insert. Namespaced like lock_account_for_write's two-int key, so it cannot collide
    // with an advisory lock taken elsewhere for another purpose.
    await tx`select pg_advisory_xact_lock(hashtext('goodparts.insights_write'), hashtext(${ctx.userId}::text))`;
    const stamped = await stampSynthesisRun(tx, ctx.userId, stamp);
    const keyInsights =
      kept.length > 0
        ? kept.map((i) => i.title)
        : await revalidateActiveInsights(tx, ctx.userId, thresholds, stamped ? stamp.readAt : null);
    await write(tx, keyInsights);
  });
}

/**
 * GOO-1006: the pair (synthesized_at, synthesized_take_count) records the run's stats read: the
 * instant it read (`readAt`, the database now() in that query, before chat()) and the N it read
 * then (not a recount: takes enriched during the model call count as new next time). Stamping the
 * read instant, not this transaction's now(), is what makes `created_at > synthesized_at` exact: a
 * take created during the model call was not in N, and it still counts as new when a deletion in
 * the same window brings N back to the stored count. With an unknown `readAt` it falls back to
 * now(). Touches only the cadence columns, so a stored reflection stays as it was; a user with no
 * memory row gets one with the table's defaults, or every later upload would find the account due
 * again.
 *
 * Out-of-order commits: two workers can both find a user due, and the one with the slower model
 * call commits last. The two columns are kept or replaced together:
 *  - stored synthesized_at later than this run's `readAt`: a run that read later already
 *    committed, so its view is newer. The stored pair stays whole. Mixing them breaks the next due
 *    check: A reads N=10, a deletion and an upload make B read N=8, B commits, A commits last.
 *    A's instant with max(10, 8) would hide every take uploaded between the two reads.
 *  - otherwise (no stored stamp, one not later than this read, or an unknown `readAt`): this
 *    run's (readAt, N) replaces it, downwards too, since deletions lower N.
 *
 * Returns whether this run's pair was written (false when the stored, newer pair was kept), so the
 * caller dates its expiries at this run's read only when that read is the stored stamp.
 *
 * Only writeInsightTransaction calls it, after the entry fence and the per-user lock; exported for
 * the integration tests of the out-of-order cases.
 */
export async function stampSynthesisRun(tx: Tx, userId: string, stamp: SynthesisStamp): Promise<boolean> {
  // readAt goes over as text (::text::timestamptz): bound as a timestamptz parameter, postgres.js
  // would serialise it through a JS Date and drop the microseconds the comparisons need.
  const written = await tx`
    insert into public.memory (user_id, synthesized_at, synthesized_take_count)
    values (${userId}, coalesce(${stamp.readAt}::text::timestamptz, now()), ${stamp.takeCount})
    on conflict (user_id) do update
      set synthesized_at         = excluded.synthesized_at,
          synthesized_take_count = excluded.synthesized_take_count
      where ${stamp.readAt}::text::timestamptz is null
         or public.memory.synthesized_at is null
         or public.memory.synthesized_at <= ${stamp.readAt}::text::timestamptz
    returning 1
  `;
  return written.length > 0;
}

/** A reply with nothing usable: key_insights follows the re-validated set and no reflection field
 *  changes. This is an update, never an upsert; any row a new user has comes from the cadence stamp
 *  (stampSynthesisRun, run earlier in the same transaction), not from here. */
export async function updateKeyInsightsOnly(tx: Tx, userId: string, keyInsights: string[]): Promise<void> {
  await tx`update public.memory set key_insights = ${keyInsights} where user_id = ${userId}`;
}

export async function upsertMemory(
  tx: Tx,
  userId: string,
  memory: ParsedReply["memory"],
  priorSummary: string,
  keyInsights: string[],
): Promise<void> {
  await tx`
    insert into public.memory
      (user_id, summary, key_insights, active_parts, recurring_themes, trigger_patterns, growth_areas, updated_at)
    values (
      ${userId},
      ${memory.summary || priorSummary},
      ${keyInsights},
      ${memory.activeParts},
      ${memory.recurringThemes},
      ${memory.triggerPatterns},
      ${memory.growthAreas},
      now()
    )
    on conflict (user_id) do update
      set summary          = excluded.summary,
          key_insights     = excluded.key_insights,
          active_parts     = excluded.active_parts,
          recurring_themes = excluded.recurring_themes,
          trigger_patterns = excluded.trigger_patterns,
          growth_areas     = excluded.growth_areas,
          updated_at       = now()
  `;
}
