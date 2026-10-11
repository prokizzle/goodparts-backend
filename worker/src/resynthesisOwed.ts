import { config } from "./config.ts";
import { sql } from "./db.ts";
import { captureError } from "./sentry.ts";

/**
 * Resyntheses owed to an account whose collection withdrawal dropped them (GOO-1048).
 *
 * delete_entry clears the synthesis an entry may have fed and sends a resynthesis to write it again
 * (resynthesis.ts). While the account's GoodParts collection withdrawal stands, that run is new
 * collection, so it is dropped from the queue: by the drain (processResynthesis) or by the
 * withdrawal confirming pass, which deletes an unread delayed copy (withdrawalGate.ts). It is not
 * parked in the queue, because confirming a withdrawal waits until the account has nothing queued.
 * Instead the drop records the message's part and person ids in public.resynthesis_owed, in the
 * transaction that deletes it, and once the withdrawal is lifted a paced sweep sends one
 * resynthesis per account with every id owed, deleting the row in the same transaction.
 *
 * Bounded: one row per account, at most RESYNTHESIS_OWED_MAX_IDS part ids and as many person ids
 * (an account that reaches the cap is reported, and the ids past it are not rebuilt by this), and
 * at most RESYNTHESIS_OWED_RELEASE_BATCH accounts a sweep, one sweep a RESYNTHESIS_OWED_SWEEP_MS.
 * A withdrawal made again before the re-sent run is read drops it again, into a new row.
 *
 * Ids only, no content. The row goes with the account (on delete cascade).
 */

/** The most part ids, and the most person ids, one account's row holds. */
export const RESYNTHESIS_OWED_MAX_IDS = 200;
/** The most accounts one sweep releases. */
export const RESYNTHESIS_OWED_RELEASE_BATCH = 25;
/** How often the release sweep runs, however fast the poll loop spins. */
export const RESYNTHESIS_OWED_SWEEP_MS = 60_000;

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
type Db = any;

/**
 * Merges the ids into the account's owed row, in the caller's transaction. One upsert, so two drops
 * at once cannot lose each other's ids. Answers whether the row is at the cap, where ids may have
 * been left out.
 */
export async function oweResynthesis(
  db: Db,
  userId: string,
  partIds: readonly string[],
  personIds: readonly string[],
): Promise<boolean> {
  const max = RESYNTHESIS_OWED_MAX_IDS;
  const rows: { at_cap: boolean }[] = await db`
    insert into public.resynthesis_owed as o (user_id, part_ids, person_ids)
    values (${userId}::uuid,
            (array(select distinct x from unnest(${[...partIds]}::uuid[]) x order by x))[1:${max}],
            (array(select distinct x from unnest(${[...personIds]}::uuid[]) x order by x))[1:${max}])
    on conflict (user_id) do update set
      part_ids = (array(select distinct x from unnest(o.part_ids || excluded.part_ids) x order by x))[1:${max}],
      person_ids = (array(select distinct x from unnest(o.person_ids || excluded.person_ids) x order by x))[1:${max}],
      last_dropped_at = now()
    returning cardinality(o.part_ids) >= ${max} or cardinality(o.person_ids) >= ${max} as at_cap
  `;
  return rows[0]?.at_cap === true;
}

/** An account whose owed row reached the cap: some ids past it will not be rebuilt by the re-send. */
export function reportOwedAtCap(userId: string): void {
  captureError(
    new Error("resynthesis owed under a collection withdrawal reached its cap: ids past it are not re-sent"),
    { flow: "resynthesisOwedAtCap", userId, cap: String(RESYNTHESIS_OWED_MAX_IDS) },
    "warning",
  );
}

/**
 * The drain's drop: retires the message and owes its ids in one transaction. "parked" once the
 * message is retired here; "gone" when it was no longer there to retire (another delivery took it),
 * and nothing is owed. Throws on a database failure, with nothing changed.
 */
export async function parkResynthesis(
  msgId: number,
  userId: string,
  partIds: readonly string[],
  personIds: readonly string[],
): Promise<"parked" | "gone"> {
  const atCap = await sql.begin(async (tx: Db) => {
    const rows: { retired: boolean | null }[] = await tx`
      select pgmq.delete(${config.queues.resynthesis}, ${msgId}::bigint) as retired
    `;
    if (!rows[0]?.retired) return null;
    return await oweResynthesis(tx, userId, partIds, personIds);
  });
  if (atCap === null) return "gone";
  if (atCap) reportOwedAtCap(userId);
  return "parked";
}

/**
 * Sends one resynthesis for each owed account whose GoodParts collection withdrawal has been lifted
 * (the predicate collectionGate reads), oldest drop first, deleting its row in the same transaction.
 * Rows another sweep holds are skipped. Answers how many accounts it released.
 */
export async function releaseOwedResynthesis(limit: number = RESYNTHESIS_OWED_RELEASE_BATCH): Promise<number> {
  return await sql.begin(async (tx: Db) => {
    const rows: { user_id: string }[] = await tx`
      with due as (
        select o.user_id
          from public.resynthesis_owed o
         where not exists (
                 select 1 from public.processing_withdrawals w
                  where w.user_id = o.user_id and w.app = 'goodparts' and w.scope = 'collection'
                    and w.reinstated_at is null)
         order by o.first_dropped_at
         limit ${limit}
           for update of o skip locked
      ), released as (
        delete from public.resynthesis_owed o using due
         where o.user_id = due.user_id
        returning o.user_id, o.part_ids, o.person_ids
      )
      select r.user_id,
             pgmq.send(${config.queues.resynthesis},
                       jsonb_build_object('user_id', r.user_id, 'part_ids', to_jsonb(r.part_ids),
                                          'person_ids', to_jsonb(r.person_ids))) as msg_id
        from released r
    `;
    return rows.length;
  });
}

let lastSweepAt = Number.NEGATIVE_INFINITY;

/**
 * The poll loop's call: releases at most once a RESYNTHESIS_OWED_SWEEP_MS. Never throws: a failure
 * is logged and reported, and the next sweep tries again, the rows untouched.
 */
export async function sweepOwedResynthesis(nowMs: number = Date.now()): Promise<number> {
  if (nowMs - lastSweepAt < RESYNTHESIS_OWED_SWEEP_MS) return 0;
  lastSweepAt = nowMs;
  try {
    const released = await releaseOwedResynthesis();
    if (released > 0) console.info("resynthesis-owed: re-sent after a reinstatement", released);
    return released;
  } catch (err) {
    console.error("resynthesis-owed: release failed (next sweep retries)", err);
    captureError(err, { flow: "resynthesisOwedRelease" });
    return 0;
  }
}

/** Tests only: forget when the last sweep ran. */
export function resetOwedSweepClockForTests(): void {
  lastSweepAt = Number.NEGATIVE_INFINITY;
}
