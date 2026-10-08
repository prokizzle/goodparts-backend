import { sql } from "../db.ts";
import { entryStillOwned } from "./entry-alive-fence.ts";
import { revalidateActiveInsights } from "./insight-evidence.ts";
import type { GateThresholds } from "./insight-gate.ts";
import type { GatedInsight, ParsedReply } from "./synthesize-memory.ts";

/** GOO-1005: synthesize-memory's write transaction and its memory-row writes. */

export type Tx = typeof sql;

/**
 * The one transaction every non-crisis reply writes in, including a malformed or 0-pass one.
 * Keep-on-fail (GOO-1005): the insight set is replaced only when at least one insight passed the
 * gate. Otherwise the existing set stays, but only after the user's active insights are re-checked
 * against the full gate under the lock: the SQL backstop is looser, so an ungated insight an old
 * worker wrote would otherwise survive every later run. Failures are expired, and `write` gets the
 * survivors' titles as key_insights, never the stored array. Per-reply bookkeeping belongs here,
 * after the lock, so it lands on every reply.
 */
export async function writeInsightTransaction(
  ctx: { entryId: string; userId: string },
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
    const keyInsights =
      kept.length > 0 ? kept.map((i) => i.title) : await revalidateActiveInsights(tx, ctx.userId, thresholds);
    await write(tx, keyInsights);
  });
}

/** A reply with nothing usable: key_insights follows the re-validated set; nothing else changes,
 *  and a user with no memory row still has none (an update, never an upsert). */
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
