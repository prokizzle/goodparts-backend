import type { sql } from "../db.ts";
import type { SynthesisStats } from "./insight-gate.ts";

/**
 * GOO-1006: the read behind the synthesize stage's cadence. The decision itself is pure
 * (insight-gate.ts, cadenceDecision); the stamp is written in insight-write.ts's transaction
 * (stampSynthesisRun).
 */

type Db = typeof sql;

interface StatsRow {
  take_count: number | string | null;
  distinct_days: number | string | null;
  first_day: string | null;
  last_day: string | null;
  active_insights: number | string | null;
  last_expired_at: Date | string | null;
  synthesized_at: Date | string | null;
  synthesized_take_count: number | string | null;
  takes_created_since?: number | string | null;
  read_at?: Date | string | null;
  stale_since?: Date | string | null;
}

const count = (v: number | string | null | undefined): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

const instant = (v: Date | string | null | undefined): Date | null => {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** ISO-8601 UTC with up to microseconds, as the stats query's to_char writes it. */
const EXACT_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/** The read time, microseconds kept: the query's text as is, or a Date's ms form; junk is none. */
const exactInstant = (v: Date | string | null | undefined): string | null => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  return typeof v === "string" && EXACT_INSTANT.test(v) ? v : null;
};

/** A row's fields as SynthesisStats; absent or junk values read as none. Exported for tests. */
export function toSynthesisStats(row: StatsRow | undefined): SynthesisStats {
  const stored = row?.synthesized_take_count;
  return {
    takeCount: count(row?.take_count),
    distinctDays: count(row?.distinct_days),
    firstDay: row?.first_day ?? null,
    lastDay: row?.last_day ?? null,
    activeInsights: count(row?.active_insights),
    synthesizedAt: instant(row?.synthesized_at),
    synthesizedTakeCount: stored === null || stored === undefined ? null : count(stored),
    lastExpiredAt: instant(row?.last_expired_at),
    takesCreatedSince: count(row?.takes_created_since),
    readAt: exactInstant(row?.read_at),
    staleSince: instant(row?.stale_since),
  };
}

/**
 * Everything the cadence needs, in one round trip, every part bound to `userId`:
 *  - the user's enriched takes (imports excluded, GOO-620), counted by the same predicate and UTC
 *    day key as the evidence gate: N, distinct days, first and last day, and how many were
 *    created after memory.synthesized_at (none when it is null);
 *  - their insights: how many are active (expires_at null or in the future, the app's read), and
 *    when one last expired;
 *  - memory's cadence columns, null when the user has no memory row yet, and stale_since (GOO-1040);
 *  - takes only while no delete is under way on them (deleting_at null, GOO-1040);
 *  - now(), the read time stampSynthesisRun records as synthesized_at and its guard compares with,
 *    as text with microseconds (a JS Date would round it to milliseconds).
 * The aggregates always yield one row, so the left join cannot drop it.
 *
 * Keep the `as take_count` alias, and keep `any(` and `from public.memory` out of it: stage tests
 * route on all three (memory is joined, never selected from).
 */
export async function loadSynthesisStats(db: Db, userId: string): Promise<SynthesisStats> {
  const [row] = await db<StatsRow[]>`
    select t.take_count, t.distinct_days, t.first_day, t.last_day, t.takes_created_since,
           a.active_insights, a.last_expired_at,
           m.synthesized_at, m.synthesized_take_count, m.stale_since,
           to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as read_at
      from (select count(*)::int as take_count,
                   count(distinct day)::int as distinct_days,
                   to_char(min(day), 'YYYY-MM-DD') as first_day,
                   to_char(max(day), 'YYYY-MM-DD') as last_day,
                   (count(*) filter (where after_run))::int as takes_created_since
              from (select (coalesce(e.occurred_at, e.created_at) at time zone 'UTC')::date as day,
                           e.created_at > mm.synthesized_at as after_run
                      from public.entries e
                      left join public.memory mm on mm.user_id = e.user_id
                     where e.user_id = ${userId} and e.status = 'enriched' and e.source = 'take'
                       and e.deleting_at is null) takes) t
     cross join (select (count(*) filter (where i.expires_at is null or i.expires_at > now()))::int as active_insights,
                        max(i.expires_at) filter (where i.expires_at <= now()) as last_expired_at
                   from public.insights i
                  where i.user_id = ${userId}) a
      left join public.memory m on m.user_id = ${userId}
  `;
  return toSynthesisStats(row);
}
