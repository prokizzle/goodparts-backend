-- admin_operations_snapshot: the entire operations dashboard as one read-only jsonb document.
--
-- The Next.js admin page (goodparts-web, src/lib/admin.ts `operationsDashboard()`) made eight
-- full-table reads per page load through `readAllRows()` and applied every window in JavaScript
-- after the rows had crossed the wire — O(all rows) per page view. Deliberately ONE `language sql`
-- statement rather than a set of RPCs: a page assembled from a dozen calls shows a dozen different
-- moments, and a verdict banner disagreeing with the tile it derives from is what makes an operator
-- stop trusting a dashboard. `now()` is evaluated once and every window hangs off it.
--
-- == WHY SECURITY DEFINER ==
-- The anonymous/registered split and last_sign_in_at come from auth.users, and service_role CANNOT
-- READ IT: has_table_privilege('service_role','auth.users','select') is false in production, true
-- for 'postgres'. Without SECURITY DEFINER every user-shaped field raises 42501 and the whole
-- snapshot fails, not just the people section. Migrations here are applied as `postgres`, owner of
-- every other definer RPC in this repo (submit_entry, reconcile_stuck_transcriptions, …), which does
-- hold it. Recreated by another role the people section breaks loudly — the whole call errors.
--
-- == WHY service_role ONLY, AND WHY THE REVOKES NAME anon AND authenticated ==
-- This is a full operational X-ray of the business: spend, unit economics, subscriber counts,
-- funnels, provider names, failure modes. There is no per-user scoping in it and there cannot be.
-- A browser session must never reach it; the dashboard calls it with the service-role key from a
-- server component. `revoke ... from public` is NOT sufficient, and
-- 20260807000001_revoke_anon_token_rpcs.sql documents the trap: Supabase ships `alter default
-- privileges in schema public grant execute on functions to anon, authenticated`, so a new function
-- gets its OWN named grants at CREATE time and revoking from PUBLIC never touches them. Both are
-- revoked by name below. A local `supabase db reset` never applies those default privileges, so the
-- pgTAP assertions covering the NAMED revokes pass whether or not they are present and cannot speak
-- for production. That is why the ACL is asserted in a DO block at the bottom of this file: it runs
-- on whichever database this lands on, so a deploy leaving a client role with EXECUTE aborts.
--
-- search_path is pinned with pg_catalog FIRST. Every relation in the body is schema-qualified, which
-- is the real defence; the pin is the belt. Naming pg_catalog after `public` would move it out of
-- its implicit first position and let a public object shadow a builtin inside a definer function
-- owned by postgres. Nothing here needs `public` to win, so the strict order costs nothing.
--
-- == FOUR MEASUREMENT CORRECTIONS BAKED IN ==
-- 1. Pipeline latency derives from pipeline_jobs.updated_at, NEVER entries.updated_at, which the
--    `entries_updated_at` trigger bumps on any later write (reanalyze_entry, part merges, embedding
--    backfill) — it measures "last touched", not "pipeline finished". Measured both ways over ONE
--    cohort, the 18 enriched entries created in the trailing 30 days (production, 2026-08-12):
--    entries.updated_at gives p50 35s / p95 2,597s; pipeline_jobs.updated_at gives p50 29s / p95
--    194s — a 13x gap in the tail, almost all of it post-completion writes. `postCompletionWrites`
--    ships beside the tile as the integrity guard: if it grows, some metric is drifting back onto
--    the wrong column. pipeline_jobs.entry_id is UNIQUE, so the join is 1:1.
-- 2. The queue is defined over entries.status, not pipeline_jobs.status, which has only ever held
--    'done' and 'failed' in production despite the column comment listing four — every queue-depth
--    tile on the old page filtered on statuses that cannot occur and so could never fire. Depth is
--    replaced by AGE (`oldestInFlightAgeSec`), the sufficient statistic for saturation: if service
--    rate ever falls below arrival rate it rises without bound.
-- 3. Cost per call is spend divided by ALL calls in the window. cost_usd and total_tokens are
--    non-null and non-zero on all 433 production rows, so there is no smaller "priced" subset and
--    any figure implying one is not reproducible. It inverts a headline: over the last 7 days spend
--    rose 631.8% while cost per call FELL 3.4% and volume rose 657.1% (28 -> 212). Volume, not price.
-- 4. The stage and provider drill-downs use percentile_disc, not percentile_cont. They answer "which
--    provider actually served a slow call", and interpolation reports a number no call exhibited —
--    always BELOW the 95th observation, so it understates the tail it exists to expose. It was
--    suppressing a real alarm: on production today StreamLake reads a tail ratio of 4.8 interpolated
--    and 5.1 discrete over 51 calls, against a published providerTailWarn of 5.0.
--    `lat` deliberately keeps percentile_cont — it is an SLI over a continuous duration where
--    interpolation is the conventional reading, and the pgTAP fixture pins it.
--
-- == PRIVACY POSTURE ==
-- No user-authored content leaves this function. entries.title, transcript, cleaned_transcript,
-- summary, mood_primary and themes are never selected; nor are part names, person names or insight
-- bodies. The old failures table joined entries to render entries.title, which is journal text the
-- user wrote — removed at the QUERY level, not hidden at render time.
--
-- pipeline_jobs.error is machine-generated, but "machine-generated" is NOT "carries no journal
-- content", and first-line-plus-200-chars alone does not bound it. Two shapes put user-derived text
-- on line ONE: V8's JSON parse error quotes a window of the LLM output it choked on (`Unexpected
-- token 'N', ..."x":[No... is not valid JSON`), and an echoed upstream response body carries back
-- whatever the provider reflected. So the signature is cut at the first quote, backtick, brace or
-- bracket and the remainder replaced with `<redacted>`: everything after the first delimiter is
-- untrusted, and the closing delimiter cannot be relied on (the quoted window may itself contain
-- quotes), so a balanced match is not a bound. What survives is the part an operator reads — `AI
-- Gateway chat 400: <redacted>` still names the status — and against every distinct failure
-- signature in production today the cut removes nothing: 126 characters in, 126 out. That is the
-- belt; the braces are in the worker, which must never let a parser error carry its input. A
-- message embedding content with no delimiter still gets through, which is why the worker fix is
-- primary and this is not claimed as a complete guarantee. The rest of the normalisation is
-- grouping: whitespace collapsed, UUIDs and long digit runs masked, signatures grouped with an
-- occurrence count, capped at 200 characters — twenty identical retries become one row instead of
-- twenty chances to carry something unexpected. Identifiers appear only as 8-char UUID prefixes.
--
-- == THE NULL CONTRACT (read this before consuming the JSON) ==
-- Every key is always present. Counts and sums are never null — they are 0 on an empty database.
-- Percentiles, averages, ratios, period-over-period deltas and timestamps ARE null when their sample
-- is empty, and callers must render them as "no data", not as zero. Zero there is an active lie in
-- the reassuring direction: a null p95 coalesced to 0 reads as an instantaneous pipeline, a null
-- workerIdleHours coalesced to 0 reads as a worker that just ran, and both SUPPRESS the alarm that
-- exists to catch them. Each such field ships with a companion count (pipelineSampleN,
-- costPerEntryN7d, sloCohort, calls7d, …) so the caller can tell "no observations" from "genuinely
-- zero". Every denominator is wrapped in nullif, so a brand-new database returns a valid document.
--
-- `checksEvaluated` obeys the same rule and is the denominator the renderer prints. It counts
-- conditions whose `firing` expression actually RESOLVED, not all seven: a condition with no inputs
-- yet evaluates to NULL and does not fire, and counting it as a pass turns "we could not check"
-- into "we checked and it is fine" — the one claim a health banner must never make. On an empty
-- database the honest answer is 6 of 6; worker_idle needs an LLM call before it can be evaluated.
--
-- == WHAT BOUNDS THIS AT RUNTIME (and what does not) ==
-- There is deliberately NO `set statement_timeout` in the function's option list, because it would
-- not do anything: statement_timeout is armed once, when the command arrives, and no assign hook
-- re-arms it, so a SET applied on function entry happens mid-command and is inert for that command.
-- Reproduced read-only on production — inside a transaction, `select pg_sleep(1) from (select
-- set_config('statement_timeout','100',true)) x` returns after 1.001s rather than raising 57014.
-- The bound that IS in force comes from the caller: PostgREST logs in as `authenticator`, whose role
-- settings carry statement_timeout=8s (pg_roles.rolconfig) and service_role has no rolconfig to
-- override it, so every dashboard call is already capped at 8s and surfaces as 57014, which
-- src/lib/admin.ts renders as the failure card. If that ceiling needs changing it changes at the
-- role. `set local` below bounds this MIGRATION's transaction and nothing else.
--
-- == INDEXES THIS DEPENDS ON (20260812000005_admin_operations_snapshot_indexes.sql) ==
--   entries (created_at desc)                                — slo_rows, e_by_day
--   entries (created_at desc) where status = 'enriched'      — lat_rows
--   pipeline_jobs (updated_at desc) where status = 'failed'  — j_agg, fail_rows
--   llm_calls (entry_id) where entry_id is not null          — entry_cost, cost_life
-- llm_calls (created_at desc) and the UNIQUE on pipeline_jobs.entry_id already exist. The function
-- is correct without any of them; they keep the windowed CTEs from degenerating into full scans.
--
-- == VERIFIED AGAINST PRODUCTION (project leedktubqleobkmejral, 2026-08-12) ==
-- Executed as a plain SELECT and reconciled field by field: 49 entries / 48 enriched / 0 in flight;
-- SLO 18 of 19 within 10 min (budget 1); failures 0 in 24h, 1 in 14d (the self-clearing property
-- the old all-time banner could not reach); spend $0.213741 vs $0.029206 over 212 vs 28 calls;
-- 3 registered vs 25 anonymous users; verdict 'broken' on rc_webhook_never + llm_attribution_broken.
-- The empty-database path was verified separately by TEXTUALLY substituting `(select * from
-- public.X where false)` for each of the six base relations. Shadowing CTEs would NOT have worked
-- — every relation here is schema-qualified, so that route silently reads live data.
--
-- == OUT OF SCOPE, DELIBERATELY ==
-- No writes and no retry/reconcile hooks: the dashboard is read-only by decision, so this is STABLE
-- with no mutating sibling. No materialized view or caching layer — a page rendering a stale verdict
-- is worse than one that takes an extra 40ms. No p99 anywhere: at n=18 the p99 IS a single
-- observation, so max is reported with its sample size attached. One SLI, one 28-day window, budget
-- in whole entries; no burn-rate or multi-window alerting, unreadable at ~19 entries per window. No
-- RLS or grant changes to any table. Both drill-downs are windowed to 30 days: a lifetime spend
-- breakdown is monotonic and would sit incoherently beside a 30-day provider table, and
-- pipelineMaxSec is the max within the same 30-day cohort as p50/p95. Three *windowable* figures
-- are deliberately left lifetime and computed apart from the windowed CTEs so the windows stay
-- tight: postCompletionWrites (drift counter), instrumentedEntries (the denominator paired with
-- enrichedTotal) and maxEntryCost (a runaway-retry guard). A claim about these three only — the
-- inventory counts (entries, profiles, users, subscriptions, lifetime spend) are point-in-time by
-- nature and were never window candidates.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.admin_operations_snapshot()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
-- Every published threshold, written ONCE. `p` derives its windows from these and every warning
-- predicate reads the same column, so the number a panel prints and the comparison that coloured it
-- are one expression, not two literals that happen to agree today. Paired two per line for length.
with k as (
  select
    1800::int     as stalled_in_flight_sec,  600::int    as slo_goal_sec,
    95.0::numeric as slo_target_pct,         600::int    as pipeline_p95_warn_sec,
    72::int       as worker_idle_warn_hours, 0.05::numeric as cost_per_entry_warn_usd,
    5.00::numeric as llm_spend_warn_usd,     300::int    as llm_spend_warn_pct,
    50::int       as cost_per_call_warn_pct, 50::int     as cost_per_call_min_calls,
    5.0::numeric  as provider_tail_warn,     10::int     as provider_min_calls,
    60000::int    as stage_p95_warn_ms,      24::int     as failure_fresh_hours,
    20::int       as trial_pct_min_n
),
p as (
  select
    k.*,
    now()                                                                     as t_now,
    now() - make_interval(hours => k.failure_fresh_hours)                     as t_24h,
    now() - make_interval(hours => k.failure_fresh_hours * 2)                 as t_48h,
    now() - interval '7 days'                                                 as t_7d,
    now() - interval '14 days'                                                as t_14d,
    now() - interval '28 days'                                                as t_28d,
    now() - interval '30 days'                                                as t_30d,
    now() - interval '56 days'                                                as t_56d,
    now() - interval '60 days'                                                as t_60d,
    -- Settling window, and the same number as the stall threshold for the same reason: an entry
    -- younger than the threshold has not failed its SLO yet and is not stalled yet either.
    now() - make_interval(secs => k.stalled_in_flight_sec)                    as t_settle,
    (now() at time zone 'utc')::date                                          as d_today,
    ((((now() at time zone 'utc')::date - 29))::timestamp at time zone 'utc') as t_series_start
  from k
),

-- entries, scan 1 of 2: every rolling-window scalar off one pass via FILTER. Windows are on
-- created_at (arrivals), never updated_at, which a backfill bumps on arbitrarily old rows.
e_agg as (
  select
    count(*)                                                                    as entries_total,
    count(*) filter (where e.created_at >= p.t_7d)                              as entries_7d,
    count(*) filter (where e.created_at >= p.t_14d and e.created_at < p.t_7d)   as entries_prev_7d,
    count(distinct e.user_id) filter (where e.created_at >= p.t_7d)             as active_users_7d,
    count(distinct e.user_id) filter (where e.created_at >= p.t_14d and e.created_at < p.t_7d) as active_users_prev_7d,
    coalesce(sum(e.audio_duration) filter (where e.created_at >= p.t_7d), 0)    as audio_sec_7d,
    coalesce(sum(e.audio_duration) filter (where e.created_at >= p.t_14d and e.created_at < p.t_7d), 0) as audio_sec_prev_7d,
    count(*) filter (where e.status <> 'enriched' and e.status <> 'failed')      as in_flight_count,
    count(distinct e.status) filter (where e.status <> 'enriched' and e.status <> 'failed') as in_flight_stages,
    coalesce(max(extract(epoch from (p.t_now - e.created_at)))
      filter (where e.status <> 'enriched' and e.status <> 'failed'), 0)        as oldest_in_flight_sec,
    count(*) filter (where e.status <> 'enriched' and e.status <> 'failed'
                       and e.created_at < p.t_settle)                          as stalled_in_flight,
    count(*) filter (where e.status = 'enriched')                               as enriched_total
  from public.entries e cross join p
),

-- entries, scan 2 of 2: per-user grain. Serves activation and concentration from one group-by.
e_by_user as (
  select e.user_id, count(*) as c from public.entries e group by e.user_id
),
e_conc as (
  select
    count(*)                                     as activated_users,
    round(100.0 * max(c) / nullif(sum(c), 0), 1) as top_user_share_pct
  from e_by_user
),

-- 30-day sparkline axis on UTC calendar days, LEFT JOINed so gaps are zeros rather than missing
-- points: a sparse series plotted without gap-filling compresses idle stretches and invents a trend.
-- Both day CTEs are bounded to the window, so neither is a full scan.
day_axis as (
  select generate_series(p.d_today - 29, p.d_today, interval '1 day')::date as d from p
),
e_by_day as (
  select (e.created_at at time zone 'utc')::date as d,
         count(*)                                as n,
         count(distinct e.user_id)               as u
  from public.entries e cross join p
  where e.created_at >= p.t_series_start
  group by 1
),
llm_by_day as (
  select (l.created_at at time zone 'utc')::date as d,
         coalesce(sum(l.cost_usd), 0)            as spend
  from public.llm_calls l cross join p
  where l.created_at >= p.t_series_start
  group by 1
),
series as (
  select
    jsonb_agg(jsonb_build_object('date', to_char(a.d, 'YYYY-MM-DD'), 'value', coalesce(b.n, 0)) order by a.d)                  as entries_series,
    jsonb_agg(jsonb_build_object('date', to_char(a.d, 'YYYY-MM-DD'), 'value', coalesce(b.u, 0)) order by a.d)                  as active_users_series,
    jsonb_agg(jsonb_build_object('date', to_char(a.d, 'YYYY-MM-DD'), 'value', round(coalesce(c.spend, 0), 6)) order by a.d)    as spend_series
  from day_axis a
  left join e_by_day   b on b.d = a.d
  left join llm_by_day c on c.d = a.d
),

-- Delivered latency; see correction (1). Bounded to 60 days: the widest window any consumer asks for.
lat_rows as (
  select
    e.created_at,
    extract(epoch from (j.updated_at - e.created_at))::double precision as secs
  from public.entries e
  join public.pipeline_jobs j on j.entry_id = e.id
  cross join p
  where e.status = 'enriched' and j.status = 'done'
    and e.created_at >= p.t_60d
),
lat as (
  select
    percentile_cont(0.50) within group (order by r.secs)
      filter (where r.created_at >= p.t_30d)                                     as p50_cur,
    percentile_cont(0.95) within group (order by r.secs)
      filter (where r.created_at >= p.t_30d)                                     as p95_cur,
    percentile_cont(0.95) within group (order by r.secs)
      filter (where r.created_at >= p.t_60d and r.created_at < p.t_30d)          as p95_prev,
    max(r.secs) filter (where r.created_at >= p.t_30d)                           as max_cur,
    count(*)    filter (where r.created_at >= p.t_30d)                           as n_cur,
    count(*)    filter (where r.created_at >= p.t_60d and r.created_at < p.t_30d) as n_prev
  from lat_rows r cross join p
),
-- The drift guard is lifetime and monotonic, so it is counted apart from the windowed pass rather
-- than dragging it back to a full scan. A plain count, no sort. See OUT OF SCOPE.
post_writes as (
  select count(*) as post_completion_writes
  from public.entries e
  join public.pipeline_jobs j on j.entry_id = e.id
  where e.status = 'enriched' and j.status = 'done'
    and e.updated_at > j.updated_at + interval '60 seconds'
),

-- Delivery SLO: one SLI. Cohort is by created_at (so an entry that hangs forever counts against us,
-- which completion-rate arithmetic cannot express), LEFT JOINed so an entry with no job row is a
-- miss rather than a row that vanishes from the denominator.
slo_rows as (
  select e.created_at, e.status,
         extract(epoch from (j.updated_at - e.created_at)) as secs
  from public.entries e
  left join public.pipeline_jobs j on j.entry_id = e.id
  cross join p
  where e.created_at >= p.t_56d and e.created_at < p.t_settle
),
slo as (
  select
    count(*) filter (where r.created_at >= p.t_28d)                                as cohort,
    count(*) filter (where r.created_at >= p.t_28d
                       and r.status = 'enriched' and r.secs <= p.slo_goal_sec)     as met,
    count(*) filter (where r.created_at >= p.t_56d and r.created_at < p.t_28d)     as cohort_prev,
    count(*) filter (where r.created_at >= p.t_56d and r.created_at < p.t_28d
                       and r.status = 'enriched' and r.secs <= p.slo_goal_sec)     as met_prev
  from slo_rows r cross join p
),

-- pipeline_jobs failure counters, one pass. The 24h bound makes the panel self-clearing; the prior
-- window is the same width rather than a second literal.
j_agg as (
  select
    count(*) filter (where j.status = 'failed' and j.updated_at >= p.t_24h)        as failures_24h,
    count(*) filter (where j.status = 'failed' and j.updated_at >= p.t_48h
                       and j.updated_at < p.t_24h)                                 as failures_prev_24h,
    count(*) filter (where j.status = 'failed' and j.updated_at >= p.t_14d)        as failures_14d
  from public.pipeline_jobs j cross join p
),

-- Failure signatures: normalised, grouped, truncated, never raw and never joined to entries (see
-- PRIVACY POSTURE). Inside out — first line only, whitespace collapsed, UUIDs and long digit runs
-- masked, everything from the first quote/backtick/brace/bracket onward replaced, capped at 200.
fail_rows as (
  select
    j.stage,
    left(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(split_part(coalesce(j.error, ''), chr(10), 1), '\s+', ' ', 'g'),
            '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', '<id>', 'g'),
          '\d{4,}', '<n>', 'g'),
        '[''"`[{].*$', '<redacted>'),
      200)                     as err,
    j.updated_at,
    j.entry_id
  from public.pipeline_jobs j cross join p
  where j.status = 'failed' and j.updated_at >= p.t_14d
),
-- The sampled entry is the one whose age this row reports. min(entry_id) would pick the
-- lexicographically smallest UUID, unrelated to time: an operator reading "3 occurrences, 2h old"
-- would go looking up a prefix from thirteen days ago.
fail_grouped as (
  select
    f.stage,
    f.err,
    count(*)                                                            as occurrences,
    max(f.updated_at)                                                   as newest_at,
    min(f.updated_at)                                                   as oldest_at,
    left((array_agg(f.entry_id::text order by f.updated_at desc))[1], 8) as sample_prefix
  from fail_rows f
  group by f.stage, f.err
),

-- llm_calls: every cost and token scalar, current and prior window, off one pass.
l_agg as (
  select
    count(*)                                                                  as calls_total,
    count(*) filter (where l.created_at >= p.t_7d)                            as calls_7d,
    count(*) filter (where l.created_at >= p.t_14d and l.created_at < p.t_7d) as calls_prev_7d,
    coalesce(sum(l.cost_usd), 0)                                              as spend_lifetime,
    coalesce(sum(l.cost_usd) filter (where l.created_at >= p.t_7d), 0)        as spend_7d,
    coalesce(sum(l.cost_usd) filter (where l.created_at >= p.t_14d and l.created_at < p.t_7d), 0) as spend_prev_7d,
    avg(l.total_tokens)      filter (where l.created_at >= p.t_7d)            as tokens_7d,
    avg(l.total_tokens)      filter (where l.created_at >= p.t_14d and l.created_at < p.t_7d) as tokens_prev_7d,
    avg(l.completion_tokens) filter (where l.created_at >= p.t_7d)            as completion_7d,
    avg(l.completion_tokens) filter (where l.created_at >= p.t_14d and l.created_at < p.t_7d) as completion_prev_7d,
    max(l.created_at)                                                         as last_call_at,
    count(*) filter (where l.provider is null and l.created_at >= p.t_30d)    as null_provider_calls_30d
  from public.llm_calls l cross join p
),

-- Attribution health. `broke_at` is the first unattributed call AFTER the last attributed one, which
-- dates the onset rather than counting nulls that may be historical noise.
attribution as (
  select
    coalesce((select l.provider is null from public.llm_calls l
               order by l.created_at desc limit 1), false)                    as newest_is_null,
    (select min(l2.created_at) from public.llm_calls l2
      where l2.provider is null
        and l2.created_at > coalesce(
              (select max(l3.created_at) from public.llm_calls l3 where l3.provider is not null),
              '-infinity'::timestamptz))                                      as broke_at
),

-- Cost per enriched entry. The join to llm_calls is INNER on purpose: 14 of 48 enriched entries
-- predate instrumentation, and a LEFT join would average their absent cost in as zero, understating
-- the figure by roughly a third. Bounded to 14 days — the two averages are the only consumers — but
-- NOT by l.created_at: an entry finished inside the window may have been billed by earlier calls.
entry_cost as (
  select e.id, j.updated_at as done_at, sum(l.cost_usd) as cost
  from public.entries e
  join public.pipeline_jobs j on j.entry_id = e.id
  join public.llm_calls l on l.entry_id = e.id
  cross join p
  where e.status = 'enriched' and j.updated_at >= p.t_14d
  group by e.id, j.updated_at
),
-- Two lifetime figures that cannot be windowed without changing what they mean: see OUT OF SCOPE.
cost_life as (
  select count(*) as instrumented_entries, max(ec.cost) as max_entry_cost
  from (select e.id, sum(l.cost_usd) as cost
          from public.entries e
          join public.pipeline_jobs j on j.entry_id = e.id
          join public.llm_calls l on l.entry_id = e.id
         where e.status = 'enriched' group by e.id) ec
),
cost_agg as (
  select
    avg(ec.cost) filter (where ec.done_at >= p.t_7d)                          as cost_per_entry_7d,
    avg(ec.cost) filter (where ec.done_at >= p.t_14d and ec.done_at < p.t_7d) as cost_per_entry_prev_7d,
    count(*)     filter (where ec.done_at >= p.t_7d)                          as n_7d,
    count(*)     filter (where ec.done_at >= p.t_14d and ec.done_at < p.t_7d) as n_prev_7d
  from entry_cost ec cross join p
),

-- Drill-downs, both trailing 30 days, both percentile_disc (correction 4). Providers rank by tail
-- ratio, not median: medians converge across providers serving the same model slug while tails do
-- not. The volume guard is load bearing — without it a one-call provider tops the ranking on noise.
stage_rows as (
  select
    l.stage,
    count(*)                                                     as calls,
    coalesce(sum(l.cost_usd), 0)                                 as cost,
    percentile_disc(0.95) within group (order by l.latency_ms)   as p95_ms
  from public.llm_calls l cross join p
  where l.created_at >= p.t_30d
  group by l.stage
),
provider_rows as (
  select
    coalesce(l.provider, '(unattributed)')                       as provider,
    count(*)                                                     as calls,
    percentile_disc(0.50) within group (order by l.latency_ms)   as p50_ms,
    percentile_disc(0.95) within group (order by l.latency_ms)   as p95_ms
  from public.llm_calls l cross join p
  where l.created_at >= p.t_30d
  group by 1, p.provider_min_calls
  having count(*) >= p.provider_min_calls
),

-- auth.users — the relation service_role cannot reach, and the reason for SECURITY DEFINER. The two
-- populations are separated at the source: a single "total users" figure is 89% throwaway sessions
-- and every ratio derived from it is wrong by roughly 9x.
u_agg as (
  select
    count(*)                                                                  as total_users,
    count(*) filter (where not coalesce(u.is_anonymous, false))               as registered_users,
    count(*) filter (where coalesce(u.is_anonymous, false))                   as anonymous_users,
    count(*) filter (where not coalesce(u.is_anonymous, false) and u.created_at >= p.t_7d) as registered_new_7d,
    count(*) filter (where not coalesce(u.is_anonymous, false)
                       and u.created_at >= p.t_14d and u.created_at < p.t_7d) as registered_new_prev_7d,
    count(*) filter (where u.created_at >= p.t_7d)                            as signups_7d,
    count(*) filter (where u.created_at >= p.t_14d and u.created_at < p.t_7d) as signups_prev_7d,
    count(*) filter (where u.created_at >= p.t_7d and eu.user_id is not null)  as activated_of_new_7d,
    count(*) filter (where u.created_at >= p.t_14d and u.created_at < p.t_7d
                       and eu.user_id is not null)                            as activated_of_new_prev_7d,
    max(u.last_sign_in_at)                                                    as last_sign_in_at
  from auth.users u
  cross join p
  left join e_by_user eu on eu.user_id = u.id
),

-- profiles, one pass. expiring_7d and expiring_8_30d are DISJOINT so a reader can add them; a nested
-- 7d-inside-30d pair reads as two people when it is one. lapsed_active ('active' with an expiry in
-- the past) closes a hole where such a profile appeared in no tile at all — a dead webhook's output.
pr_agg as (
  select
    count(*)                                                                  as profiles_total,
    count(*) filter (where pr.trial_entries_used >= 5)                        as trial_cap_users,
    count(*) filter (where pr.trial_entries_used >= 5 and pr.subscription_status = 'active'
                       and (pr.subscription_expires_at is null or pr.subscription_expires_at > p.t_now)) as trial_converted,
    count(*) filter (where pr.subscription_status = 'active'
                       and (pr.subscription_expires_at is null or pr.subscription_expires_at > p.t_now)) as active_subscriptions,
    count(*) filter (where pr.subscription_status = 'inGracePeriod')           as grace_period,
    count(*) filter (where pr.subscription_status = 'active'
                       and pr.subscription_expires_at < p.t_now)               as lapsed_active,
    count(*) filter (where pr.subscription_status in ('active', 'inGracePeriod')
                       and pr.subscription_expires_at > p.t_now
                       and pr.subscription_expires_at <= p.t_now + interval '7 days')  as expiring_7d,
    count(*) filter (where pr.subscription_status in ('active', 'inGracePeriod')
                       and pr.subscription_expires_at > p.t_now + interval '7 days'
                       and pr.subscription_expires_at <= p.t_now + interval '30 days') as expiring_8_30d,
    max(pr.subscription_updated_at)                                           as subscription_updated_at
  from public.profiles pr cross join p
),
rc as (select count(*) as events from public.rc_webhook_events),

-- Derived scalars. Every denominator is wrapped in nullif; see THE NULL CONTRACT.
d as (
  select
    round(e_agg.oldest_in_flight_sec)                                         as oldest_in_flight_age_sec,
    -- greatest(1, …) floor: a 95% target on n=19 yields a budget of 0.95 entries, so without this
    -- the panel launches red on one historical miss and never recovers — the latching this removes.
    greatest(1, floor(slo.cohort * (100 - p.slo_target_pct) / 100))::bigint   as slo_allowed_misses,
    (slo.cohort - slo.met)                                                    as slo_misses,
    round(lat.p50_cur::numeric)                                               as p50_cur,
    round(lat.p95_cur::numeric)                                               as p95_cur,
    round(lat.p95_prev::numeric)                                              as p95_prev,
    round(lat.max_cur::numeric)                                               as max_cur,
    round(extract(epoch from (p.t_now - l_agg.last_call_at)) / 3600.0)        as worker_idle_hours,
    round(extract(epoch from (p.t_now - attribution.broke_at)) / 3600.0)      as attribution_broken_hours,
    round(100.0 * (e_agg.entries_7d - e_agg.entries_prev_7d)
            / nullif(e_agg.entries_prev_7d, 0), 1)                            as entries_delta_pct,
    round(100.0 * (l_agg.spend_7d - l_agg.spend_prev_7d)
            / nullif(l_agg.spend_prev_7d, 0), 1)                              as spend_delta_pct,
    round(l_agg.spend_7d / nullif(l_agg.calls_7d, 0), 6)                      as cost_per_call_7d,
    round(l_agg.spend_prev_7d / nullif(l_agg.calls_prev_7d, 0), 6)            as cost_per_call_prev_7d,
    round(100.0 * l_agg.spend_7d / nullif(l_agg.spend_lifetime, 0), 1)        as pct_of_lifetime_spend
  from p, e_agg, slo, lat, l_agg, attribution
),
d2 as (
  select d.*,
    round(100.0 * (d.cost_per_call_7d - d.cost_per_call_prev_7d)
            / nullif(d.cost_per_call_prev_7d, 0), 1)                          as cost_per_call_delta_pct
  from d
),

-- Seven verdict conditions, every one bounded and self-clearing: none reads an all-time counter, so
-- each can return to green without human intervention. The old banner was driven by an all-time
-- failed-job count against rows that are never superseded, on a page that cannot write — it latched
-- on the first failure ever. A NULL `firing` (no data yet) does not fire; `checksEvaluated` is what
-- keeps that honest.
cond as (
  select * from (values
    ('stalled_inflight',       'critical'),
    ('rc_webhook_never',       'critical'),
    ('failures_24h',           'warn'),
    ('slo_over_budget',        'warn'),
    ('llm_attribution_broken', 'warn'),
    ('worker_idle',            'warn'),
    ('lapsed_active',          'warn')
  ) as t(code, severity)
),
cond_eval as (
  select
    c.code,
    c.severity,
    case c.code
      when 'stalled_inflight'       then e_agg.stalled_in_flight > 0
      when 'rc_webhook_never'       then rc.events = 0 and pr_agg.subscription_updated_at is not null
      when 'failures_24h'           then j_agg.failures_24h > 0
      when 'slo_over_budget'        then d2.slo_misses > d2.slo_allowed_misses
      when 'llm_attribution_broken' then attribution.newest_is_null
      when 'worker_idle'            then d2.worker_idle_hours > p.worker_idle_warn_hours
      when 'lapsed_active'          then pr_agg.lapsed_active > 0
    end as firing,
    case c.code
      when 'stalled_inflight'       then 'Entries stalled in flight'
      when 'rc_webhook_never'       then 'RevenueCat webhook has never delivered'
      when 'failures_24h'           then 'Pipeline failures in the last 24h'
      when 'slo_over_budget'        then 'Delivery SLO over budget'
      when 'llm_attribution_broken' then 'LLM provider attribution broken'
      when 'worker_idle'            then 'No worker activity'
      when 'lapsed_active'          then 'Subscriptions active past expiry'
    end as label,
    case c.code
      when 'stalled_inflight'       then format('%s entry(s) non-terminal for over %s minutes; oldest %s min',
                                          e_agg.stalled_in_flight, round(p.stalled_in_flight_sec / 60.0),
                                          round(d2.oldest_in_flight_age_sec / 60.0))
      when 'rc_webhook_never'       then format('0 rows in rc_webhook_events, yet subscription state was last written %s',
                                          to_char(pr_agg.subscription_updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
      when 'failures_24h'           then format('%s failed job(s) in %sh; %s in the prior %sh',
                                          j_agg.failures_24h, p.failure_fresh_hours,
                                          j_agg.failures_prev_24h, p.failure_fresh_hours)
      when 'slo_over_budget'        then format('%s of %s entries missed the %s-minute goal; budget is %s',
                                          d2.slo_misses, slo.cohort, round(p.slo_goal_sec / 60.0),
                                          d2.slo_allowed_misses)
      when 'llm_attribution_broken' then format('newest llm_calls row has no provider; %s unattributed call(s) in 30d',
                                          l_agg.null_provider_calls_30d)
      when 'worker_idle'            then format('%s hours since the last LLM call', d2.worker_idle_hours)
      when 'lapsed_active'          then format('%s profile(s) marked active with an expiry in the past',
                                          pr_agg.lapsed_active)
    end as detail
  from cond c, p, e_agg, rc, pr_agg, j_agg, d2, attribution, l_agg, slo
),
verdict as (
  select
    count(*) filter (where firing)                                            as failing,
    -- The denominator the renderer prints, counting what was actually EVALUATED. `firing` is NULL,
    -- not false, when a condition's inputs do not exist yet. See THE NULL CONTRACT.
    count(*) filter (where firing is not null)                                as evaluated,
    case
      when count(*) filter (where firing and severity = 'critical') > 0 then 'broken'
      when count(*) filter (where firing) > 0                          then 'degraded'
      else 'healthy'
    end                                                                       as verdict,
    coalesce(jsonb_agg(jsonb_build_object(
      'code', code, 'severity', severity, 'label', label, 'detail', detail
    ) order by case severity when 'critical' then 0 else 1 end, code)
      filter (where firing), '[]'::jsonb)                                     as conditions
  from cond_eval
)

select jsonb_build_object(
  'generatedAt', to_char(p.t_now at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),

  'verdict', jsonb_build_object(
    'status',          verdict.verdict,
    'checksEvaluated', verdict.evaluated,
    'checksFailing',   verdict.failing,
    'conditions',      verdict.conditions
  ),

  'rightNow', jsonb_build_object(
    'oldestInFlightAgeSec', d2.oldest_in_flight_age_sec,
    'inFlightCount',        e_agg.in_flight_count,
    'inFlightStages',       e_agg.in_flight_stages,
    'stalledInFlight',      e_agg.stalled_in_flight,
    'failures24h',          j_agg.failures_24h,
    'failuresPrev24h',      j_agg.failures_prev_24h,
    'failures14d',          j_agg.failures_14d,
    'sloCohort',            slo.cohort,
    'sloMet',               slo.met,
    'sloMisses',            d2.slo_misses,
    'sloAllowedMisses',     d2.slo_allowed_misses,
    'sloMetPct',            round(100.0 * slo.met / nullif(slo.cohort, 0), 1),
    'sloCohortPrev',        slo.cohort_prev,
    'sloMetPrevPct',        round(100.0 * slo.met_prev / nullif(slo.cohort_prev, 0), 1),
    'pipelineP50Sec',       d2.p50_cur,
    'pipelineP95Sec',       d2.p95_cur,
    'pipelineP95PrevSec',   d2.p95_prev,
    'pipelineMaxSec',       d2.max_cur,
    'pipelineSampleN',      lat.n_cur,
    'pipelineSamplePrevN',  lat.n_prev,
    'postCompletionWrites', post_writes.post_completion_writes,
    'workerIdleHours',      d2.worker_idle_hours,
    'workerLastActivityAt', to_char(l_agg.last_call_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  ),

  'changed', jsonb_build_object(
    'entries7d',         e_agg.entries_7d,
    'entriesPrev7d',     e_agg.entries_prev_7d,
    'entriesDeltaPct',   d2.entries_delta_pct,
    'entriesTotal',      e_agg.entries_total,
    'audioMin7d',        round(e_agg.audio_sec_7d / 60.0, 1),
    'audioMinPrev7d',    round(e_agg.audio_sec_prev_7d / 60.0, 1),
    'activeUsers7d',     e_agg.active_users_7d,
    'activeUsersPrev7d', e_agg.active_users_prev_7d,
    'topUserSharePct',   e_conc.top_user_share_pct,
    'entriesSeries',     coalesce(series.entries_series, '[]'::jsonb),
    'activeUsersSeries', coalesce(series.active_users_series, '[]'::jsonb)
  ),

  'cost', jsonb_build_object(
    'costPerEntry7d',      round(cost_agg.cost_per_entry_7d, 6),
    'costPerEntryPrev7d',  round(cost_agg.cost_per_entry_prev_7d, 6),
    'costPerEntryN7d',     cost_agg.n_7d,
    'costPerEntryPrevN7d', cost_agg.n_prev_7d,
    'instrumentedEntries', cost_life.instrumented_entries,
    'enrichedTotal',       e_agg.enriched_total,
    'maxEntryCost',        round(cost_life.max_entry_cost, 6),
    'llmSpend7d',          round(l_agg.spend_7d, 6),
    'llmSpendPrev7d',      round(l_agg.spend_prev_7d, 6),
    'llmSpendDeltaPct',    d2.spend_delta_pct,
    'llmSpendLifetime',    round(l_agg.spend_lifetime, 6),
    'pctOfLifetimeSpend',  d2.pct_of_lifetime_spend,
    'calls7d',             l_agg.calls_7d,
    'callsPrev7d',         l_agg.calls_prev_7d,
    'costPerCall7d',       d2.cost_per_call_7d,
    'costPerCallPrev7d',   d2.cost_per_call_prev_7d,
    'costPerCallDeltaPct', d2.cost_per_call_delta_pct,
    'avgTokensPerCall',    round(l_agg.tokens_7d, 0),
    'avgTokensPrev',       round(l_agg.tokens_prev_7d, 0),
    'avgCompletionTokens', round(l_agg.completion_7d, 0),
    'avgCompletionPrev',   round(l_agg.completion_prev_7d, 0),
    'spendSeries',         coalesce(series.spend_series, '[]'::jsonb)
  ),

  'bottleneck', jsonb_build_object(
    'stageBreakdown', coalesce((
      select jsonb_agg(jsonb_build_object(
        'stage',    s.stage,
        'calls',    s.calls,
        'costUsd',  round(s.cost, 6),
        'pctSpend', round(100.0 * s.cost / nullif((select sum(s2.cost) from stage_rows s2), 0), 1),
        'p95Ms',    s.p95_ms
      ) order by s.cost desc, s.stage) from stage_rows s), '[]'::jsonb),
    -- Ratio taken in numeric, not the integer domain the discrete percentiles live in: 13248 / 2726
    -- is 4.9, and integer division would publish 4.
    'providerTails', coalesce((
      select jsonb_agg(jsonb_build_object(
        'provider',  v.provider,
        'calls',     v.calls,
        'p50Ms',     v.p50_ms,
        'p95Ms',     v.p95_ms,
        'tailRatio', round(v.p95_ms::numeric / nullif(v.p50_ms, 0), 1)
      ) order by (v.p95_ms::numeric / nullif(v.p50_ms, 0)) desc nulls last, v.provider) from provider_rows v), '[]'::jsonb),
    'nullProviderCalls30d',   l_agg.null_provider_calls_30d,
    'attributionBrokenHours', d2.attribution_broken_hours,
    'recentFailures', coalesce((
      select jsonb_agg(jsonb_build_object(
        'stage',             g.stage,
        'errorFirstLine',    g.err,
        'occurrences',       g.occurrences,
        'ageHours',          round(extract(epoch from (p.t_now - g.newest_at)) / 3600.0),
        'firstSeenHours',    round(extract(epoch from (p.t_now - g.oldest_at)) / 3600.0),
        'sampleEntryPrefix', g.sample_prefix
      ) order by g.newest_at desc)
      from (select * from fail_grouped order by newest_at desc limit 20) g), '[]'::jsonb)
  ),

  'people', jsonb_build_object(
    'registeredUsers',       u_agg.registered_users,
    'anonymousUsers',        u_agg.anonymous_users,
    'totalUsers',            u_agg.total_users,
    'anonPct',               round(100.0 * u_agg.anonymous_users / nullif(u_agg.total_users, 0), 1),
    'registeredNew7d',       u_agg.registered_new_7d,
    'registeredNewPrev7d',   u_agg.registered_new_prev_7d,
    'profilesTotal',         pr_agg.profiles_total,
    'lastSignInAt',          to_char(u_agg.last_sign_in_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'activatedUsers',        coalesce(e_conc.activated_users, 0),
    'signups7d',             u_agg.signups_7d,
    'signupsPrev7d',         u_agg.signups_prev_7d,
    'activatedOfNew7d',      u_agg.activated_of_new_7d,
    'activatedOfNewPrev7d',  u_agg.activated_of_new_prev_7d,
    'trialCapUsers',         pr_agg.trial_cap_users,
    'trialConverted',        pr_agg.trial_converted,
    'activeSubscriptions',   pr_agg.active_subscriptions,
    'gracePeriod',           pr_agg.grace_period,
    'lapsedActive',          pr_agg.lapsed_active,
    'expiring7d',            pr_agg.expiring_7d,
    'expiring8to30d',        pr_agg.expiring_8_30d,
    'rcWebhookEvents',       rc.events,
    'subscriptionUpdatedAt', to_char(pr_agg.subscription_updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  ),

  -- Panel-level amber states are resolved here, beside the values that drive them, so the tile and
  -- the banner can never disagree about the same fact. Each is coalesced to false: an unknown is not
  -- a warning. Every comparison reads its threshold from `p` — the column `thresholds` publishes.
  'warnings', jsonb_build_object(
    'oldestInFlight', d2.oldest_in_flight_age_sec > p.stalled_in_flight_sec,
    'failures24h',    j_agg.failures_24h > 0,
    'sloOverBudget',  d2.slo_misses > d2.slo_allowed_misses,
    'pipelineP95',    coalesce(d2.p95_cur > p.pipeline_p95_warn_sec, false),
    'workerIdle',     coalesce(d2.worker_idle_hours > p.worker_idle_warn_hours, false),
    'costPerEntry',   coalesce(cost_agg.cost_per_entry_7d > p.cost_per_entry_warn_usd, false),
    -- The dollar floor is load bearing: without it a +632% move on 21 cents lights this on day one.
    'llmSpend',       coalesce(l_agg.spend_7d > p.llm_spend_warn_usd
                                 and d2.spend_delta_pct > p.llm_spend_warn_pct, false),
    'costPerCall',    coalesce(d2.cost_per_call_delta_pct > p.cost_per_call_warn_pct
                                 and l_agg.calls_7d >= p.cost_per_call_min_calls, false),
    'activation',     (u_agg.signups_7d >= 3 and u_agg.activated_of_new_7d = 0),
    -- The `subscription_updated_at is not null` guard MUST match the rc_webhook_never condition
    -- exactly. Without it an empty database lights this panel amber while the banner reads healthy —
    -- no webhook events is evidence of a broken webhook only once something has written
    -- subscription state. Caught by the zero-row test, not by inspection.
    'subscriptions',  (pr_agg.lapsed_active > 0
                       or (rc.events = 0 and pr_agg.subscription_updated_at is not null))
  ),

  -- Published so the renderer can label a threshold without a second copy: same columns as above.
  'thresholds', jsonb_build_object(
    'stalledInFlightSec',  p.stalled_in_flight_sec,
    'sloGoalSec',          p.slo_goal_sec,
    'sloTargetPct',        p.slo_target_pct,
    'pipelineP95WarnSec',  p.pipeline_p95_warn_sec,
    'workerIdleWarnHours', p.worker_idle_warn_hours,
    'costPerEntryWarnUsd', p.cost_per_entry_warn_usd,
    'llmSpendWarnUsd',     p.llm_spend_warn_usd,
    'llmSpendWarnPct',     p.llm_spend_warn_pct,
    'costPerCallWarnPct',  p.cost_per_call_warn_pct,
    'costPerCallMinCalls', p.cost_per_call_min_calls,
    'providerTailWarn',    p.provider_tail_warn,
    'providerMinCalls',    p.provider_min_calls,
    'stageP95WarnMs',      p.stage_p95_warn_ms,
    'failureFreshHours',   p.failure_fresh_hours,
    'trialPctMinN',        p.trial_pct_min_n
  )
)
from p, e_agg, e_conc, series, lat, post_writes, slo, j_agg, l_agg, attribution,
     cost_agg, cost_life, u_agg, pr_agg, rc, d2, verdict
$$;

comment on function public.admin_operations_snapshot() is
  'Read-only operations dashboard as one jsonb document. SECURITY DEFINER because service_role '
  'cannot select auth.users. service_role only — never expose to a browser session. Returns no '
  'user-authored content. Counts are never null; percentiles, averages, ratios and timestamps '
  'are null when their sample is empty.';

-- Order matters: CREATE applied Supabase's default privileges, which grant execute to anon and
-- authenticated BY NAME. `revoke from public` alone would leave both in place — see the header.
revoke all on function public.admin_operations_snapshot() from public;
revoke all on function public.admin_operations_snapshot() from anon;
revoke all on function public.admin_operations_snapshot() from authenticated;
grant execute on function public.admin_operations_snapshot() to service_role;

-- The ACL asserted on the database this actually lands on. The pgTAP equivalents run against a local
-- stack that never applied Supabase's `alter default privileges`, so they cannot speak for
-- production. This can: a deploy leaving a browser role with EXECUTE aborts here instead of shipping.
do $acl$
begin
  if has_function_privilege('anon', 'public.admin_operations_snapshot()', 'execute')
     or has_function_privilege('authenticated', 'public.admin_operations_snapshot()', 'execute') then
    raise exception
      'admin_operations_snapshot() is executable by a client role — the revokes did not take';
  end if;
  if not has_function_privilege('service_role', 'public.admin_operations_snapshot()', 'execute') then
    raise exception
      'admin_operations_snapshot() is not executable by service_role — the dashboard would 42501';
  end if;
end
$acl$;
