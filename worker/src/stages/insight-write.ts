import { sql } from "../db.ts";
import { loadNameKeys, type NameKeys } from "../sealing/name-keys.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { planWithKeys, ProseWriteWithheldError, sealedOnlyColumns, versionGuard } from "../sealing/sealed-only.ts";
import { preloadedOpenerDeps } from "../sealing/preload.ts";
import { stageWriteFence, type ContentEpoch } from "./entry-alive-fence.ts";
import { activeTitlesAfter, applyCarryForward, expireInsights, type InsightWrite } from "./insight-carry-forward.ts";
import { revalidateActiveInsights } from "./insight-evidence.ts";
import { duplicateTitleRows, matchCarryForward, type GateThresholds, type SynthesisStats } from "./insight-gate.ts";
import type { ParsedReply } from "./synthesize-memory.ts";

/** GOO-1005: synthesize-memory's write transaction and its memory-row writes. */

export type Tx = typeof sql;

/** GOO-1006: what the cadence stamp records, from the stats row read at the top of the run. */
export type SynthesisStamp = Pick<SynthesisStats, "takeCount" | "readAt">;

/**
 * The one transaction every non-crisis reply writes in, including a malformed or 0-pass one.
 *
 * GOO-1005 keep-on-fail and GOO-1007 carry-forward. Under the lock, the user's active insights are
 * re-checked against the full gate first (revalidateActiveInsights): the SQL backstop is looser, so
 * an ungated insight an old worker wrote would otherwise survive every later run. Failures are
 * expired. Then:
 *  - when no insight passed (`writes` empty), the re-checked set stays, with no staleness and no
 *    cap: #904's keep-on-fail. Only title duplicates go (duplicateTitleRows): rows written before
 *    GOO-1007 can share a normalized title, and key_insights must never name one twice, so of each
 *    such group the most recently carried forward row is kept and named, and the rest are expired
 *    (dated now(); one row per title stays, so the set is never emptied by them);
 *  - when at least one passed, matchCarryForward pairs them with the survivors. `write` gets the
 *    titles of the set the plan leaves active, and the plan is applied after it: matched rows
 *    refreshed in place (id, created_at and is_read kept), the rest inserted, stale and over-cap
 *    rows expired (applyCarryForward). Nothing is deleted: the user's set is never replaced.
 * The account lock the entry fence takes (lock_account_for_write) is held until commit, and every
 * part rename or merge (rename_part, merge_parts, undo_merge, claim, delete_app_data) takes it
 * before its parts triggers reach expire_insights_naming. So a rename's expiry is serialized with
 * this writer: it lands before the re-check reads or after this commit, never in between, and
 * key_insights names the active set this transaction commits, never the stored array. A rename
 * committing afterwards can still expire a named insight; key_insights then names it until the
 * next run. Per-reply bookkeeping belongs here, after the lock, so it lands on every reply.
 *
 * GOO-1006: the cadence stamp is that bookkeeping. It is written right after the lock, before the
 * re-validation and `write`, so every non-crisis reply that reaches this transaction records its
 * run (a 0-pass, empty or malformed one too) and commits it with whatever else the reply writes,
 * unless a run that read later already committed: that run's pair is kept (stampSynthesisRun).
 * A crisis run never calls this, and a run whose entry was deleted during the model call stamps
 * nothing, like it writes nothing. Nor does a run whose account content epoch moved (GOO-1040).
 *
 * The re-validation dates its expiries at this run's read instant only when this run's stamp
 * landed: then the stored synthesized_at is that instant, so the run's own expiries never read as
 * "expired after the last run" and cannot fire the insights_expired override on the next upload.
 * When a newer run's pair was kept, backdating to this run's earlier read would date the expiry
 * before the stored synthesized_at (and possibly before the insight's own created_at, if that run
 * wrote it), hiding a set emptied after the recorded run from the override. Those expiries are
 * dated now() instead. revalidateActiveInsights also never dates one before the insight existed.
 *
 * GOO-1007: the carry-forward's own staleness and cap expiries are dated now(). They happen only
 * when at least one insight passed, and the plan always leaves that insight active, so they can
 * never leave the set empty: the override's "0 active" condition cannot hold after this run.
 */
export async function writeInsightTransaction(
  ctx: { entryId: string; userId: string; contentEpoch?: ContentEpoch; accountScoped?: boolean },
  stamp: SynthesisStamp | null,
  writes: ReadonlyArray<InsightWrite>,
  thresholds: GateThresholds,
  write: (tx: Tx, keyInsights: string[], sealed: NameKeys | null) => Promise<void>,
  openerDeps: OpenerDeps = {},
): Promise<void> {
  // GOO-1120: the active titles are sealed. Their keys load here, before the account and
  // insights locks, so a cold DynamoDB/KMS fetch never holds them (sealing/preload.ts). So do the
  // keys a tainted run's sealed-only writes take (GOO-1146 B3).
  const titleKeys = await preloadedOpenerDeps(ctx.userId, ["insights"], openerDeps);
  const proseKeys = await loadNameKeys(ctx.userId);
  try {
    await sql.begin(async (rawTx) => {
      const tx = rawTx as unknown as Tx;
      // GOO-835: the journal this run read may have been deleted during the model call. The fence
      // takes lock_account_for_write(user), which also serializes this write with part renames and
      // merges (GOO-1007): it must stay before the insights lock and every insight read.
      // GOO-1040: the same fence re-reads the content epoch under that lock and throws when a delete
      // moved it, so neither the memory text nor the cadence stamp lands over a cleared synthesis. A
      // resynthesis run has no triggering entry and fences on the account and the epoch alone.
      if (!(await stageWriteFence(tx, ctx))) return;
      // GOO-1005: serialise this user's insight writes, so two runs cannot interleave their reads
      // and writes of the active set. Namespaced like lock_account_for_write's two-int key, so it
      // cannot collide with an advisory lock taken elsewhere for another purpose.
      await tx`select pg_advisory_xact_lock(hashtext('goodparts.insights_write'), hashtext(${ctx.userId}::text))`;
      // GOO-1040: a null stamp records no run (a content_removed run whose reply had nothing usable),
      // so memory.stale_since keeps the cleared memory due. Its expiries are then dated now().
      const stamped = stamp !== null && (await stampSynthesisRun(tx, ctx.userId, stamp));
      const { survivors, now } = await revalidateActiveInsights(
        tx,
        ctx.userId,
        thresholds,
        stamped ? stamp.readAt : null,
        titleKeys,
      );
      // GOO-1146 B3: every prompt read is done, the titles just above included. When any showed what
      // the plaintext does not hold, the memory, key_insights and the insights are written
      // sealed-only; without keys, nothing is, and the run (its stamp too) rolls back to be redone.
      const prose = planWithKeys(proseKeys, "synthesize_memory");
      if (prose.mode === "withhold") throw new ProseWriteWithheldError("synthesize_memory");
      const sealed = prose.mode === "sealed" ? prose.keys : null;
      // Sealed-only, key_insights names the opened titles; in plaintext, the stored ones (GOO-1120).
      const named = sealed === null ? survivors : survivors.map((s) => ({ ...s, storedTitle: s.title }));
      if (writes.length === 0) {
        const duplicate = duplicateTitleRows(survivors);
        // GOO-1120: duplicates are found on the opened titles, and named by the stored plaintext.
        await write(tx, named.filter((s) => !duplicate.has(s.id)).map((s) => s.storedTitle), sealed);
        await expireInsights(tx, ctx.userId, [...duplicate]);
        return;
      }
      const plan = matchCarryForward(survivors, writes, now);
      await write(tx, activeTitlesAfter(plan, named, writes), sealed);
      await applyCarryForward(tx, ctx.userId, plan, writes, sealed);
    });
  } finally {
    titleKeys.release();
    proseKeys.release();
  }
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
export async function updateKeyInsightsOnly(
  tx: Tx,
  userId: string,
  keyInsights: string[],
  sealed: NameKeys | null = null,
): Promise<void> {
  if (sealed === null) {
    await tx`update public.memory set key_insights = ${keyInsights} where user_id = ${userId}`;
    return;
  }
  // GOO-1146 B3: sealed-only, under the row's key version (rule C).
  await tx`
    update public.memory set ${tx(sealedOnlyColumns(sealed, "memory", { key_insights: keyInsights }))}
     where user_id = ${userId} ${versionGuard(tx, userId, sealed.version as number) as ReturnType<typeof sql>}
  `;
}

/**
 * The reflection write. A reply with no summary keeps the stored one, decided in SQL from the row
 * as it stands: the prior summary the prompt read was opened, and decision 031 never copies an
 * opened value into a plaintext column (GOO-1120). With no row the summary is ''. A stored null
 * becomes '' too, as before, unless a sealed copy is stored: then the row is left as it is, so the
 * seal guard does not drop that copy over a blank the user never wrote.
 */
export async function upsertMemory(
  tx: Tx,
  userId: string,
  memory: ParsedReply["memory"],
  keyInsights: string[],
  sealed: NameKeys | null = null,
): Promise<void> {
  if (sealed !== null) return upsertSealedMemory(tx, userId, memory, keyInsights, sealed);
  await tx`
    insert into public.memory
      (user_id, summary, key_insights, active_parts, recurring_themes, trigger_patterns, growth_areas, updated_at)
    values (
      ${userId},
      ${memory.summary},
      ${keyInsights},
      ${memory.activeParts},
      ${memory.recurringThemes},
      ${memory.triggerPatterns},
      ${memory.growthAreas},
      now()
    )
    on conflict (user_id) do update
      set summary          = case
                               when excluded.summary <> '' then excluded.summary
                               when public.memory.summary is null and public.memory.summary_enc is null then ''
                               else public.memory.summary
                             end,
          key_insights     = excluded.key_insights,
          active_parts     = excluded.active_parts,
          recurring_themes = excluded.recurring_themes,
          trigger_patterns = excluded.trigger_patterns,
          growth_areas     = excluded.growth_areas,
          updated_at       = now()
  `;
}

/**
 * The reflection write of a tainted run (GOO-1146 B3): the summary and the five lists sealed-only,
 * their plaintext null, under the row's key version (rule C); a row under another is left. A
 * reply with no summary keeps the stored one, both copies, as upsertMemory does. The row exists:
 * stampSynthesisRun inserted it earlier in the same transaction when it did not.
 */
async function upsertSealedMemory(
  tx: Tx,
  userId: string,
  memory: ParsedReply["memory"],
  keyInsights: string[],
  keys: NameKeys,
): Promise<void> {
  const lists = {
    key_insights: keyInsights,
    active_parts: memory.activeParts,
    recurring_themes: memory.recurringThemes,
    trigger_patterns: memory.triggerPatterns,
    growth_areas: memory.growthAreas,
  };
  const set = sealedOnlyColumns(keys, "memory", memory.summary === "" ? lists : { ...lists, summary: memory.summary });
  await tx`
    update public.memory set ${tx(set)}, updated_at = now()
     where user_id = ${userId} ${versionGuard(tx, userId, keys.version as number) as ReturnType<typeof sql>}
  `;
}
