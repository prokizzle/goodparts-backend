import type { sql } from "../db.ts";
import { passesEvidenceGate, type GateThresholds } from "./insight-gate.ts";

type Db = typeof sql;

/**
 * GOO-1005: the UTC day of every cited id that is this user's enriched take. The gate's only source
 * of dates: what the prompt showed, or what the model claimed, is never trusted for this. An id
 * missing from the result (an import, another user's entry, a deleted one) is neither counted nor
 * stored.
 */
export async function loadCitedDays(db: Db, userId: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db<{ id: string; day: string }[]>`
    select id, to_char((coalesce(occurred_at, created_at) at time zone 'UTC')::date, 'YYYY-MM-DD') as day
      from public.entries
     where user_id = ${userId} and status = 'enriched' and source = 'take'
       and id = any(${ids}::uuid[])
  `;
  return new Map(rows.map((r) => [String(r.id), r.day]));
}

interface ActiveInsightRow {
  id: string;
  title: string;
  entry_ids: string[] | null;
}

/**
 * GOO-1005 keep-on-fail: re-checks the user's ACTIVE insights against the full evidence gate,
 * expires every one that fails, and returns the survivors' titles for key_insights.
 *
 * The SQL backstop only enforces the looser `INSIGHT_GATE.backstop` floor, so an insight an old
 * worker wrote between the migration and the redeploy could pass it and then survive forever,
 * because keep-on-fail never replaces the set. Run inside the write transaction, after the per-user
 * advisory lock, so no concurrent run can insert between this read and the expiry. Expires
 * (expires_at = now()), never deletes: the row and its evidence stay for audit. Already-expired
 * insights are neither read nor touched.
 *
 * GOO-1006: `expiredAt` dates the expiry instead of now(). The synthesize stage passes its stats
 * read instant when its cadence stamp recorded that instant, so an expiry this run made is not
 * "after the last run" and does not fire the insights_expired override on the next upload; it
 * passes null (now()) when a newer run's stamp was kept. Either way an expiry is never dated before
 * the insight's created_at: an insight a later-read run wrote cannot have expired before it existed.
 */
export async function revalidateActiveInsights(
  db: Db,
  userId: string,
  thresholds: GateThresholds,
  expiredAt: string | null = null,
): Promise<string[]> {
  const active = await db<ActiveInsightRow[]>`
    select i.id, i.title,
           coalesce(array_agg(ie.entry_id::text) filter (where ie.entry_id is not null), '{}') as entry_ids
      from public.insights i left join public.insight_entries ie on ie.insight_id = i.id
     where i.user_id = ${userId} and (i.expires_at is null or i.expires_at > now())
     group by i.id
     order by i.created_at desc, i.priority desc
  `;
  if (active.length === 0) return [];

  const cited = [...new Set(active.flatMap((row) => row.entry_ids ?? []))];
  const days = await loadCitedDays(db, userId, cited);
  const survivors: string[] = [];
  const failing: string[] = [];
  for (const row of active) {
    const evidence = (row.entry_ids ?? []).filter((id) => days.has(id)).map((id) => ({ id, day: days.get(id)! }));
    if (passesEvidenceGate(evidence, thresholds).ok) survivors.push(row.title);
    else failing.push(String(row.id));
  }

  if (failing.length > 0) {
    await db`
      update public.insights set expires_at = greatest(coalesce(${expiredAt}::text::timestamptz, now()), created_at)
       where user_id = ${userId} and id = any(${failing}::uuid[])
         and (expires_at is null or expires_at > now())
    `;
  }
  return survivors;
}
