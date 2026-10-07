-- GOO-861 (review fix): keep the transcribe edge function's egress rows out of the operations
-- snapshot's model-call figures.
--
-- admin_operations_snapshot reads every llm_calls row. Since 20261007000031 the transcribe edge
-- function writes one row per call that sent audio to AssemblyAI (origin 'edge:transcribe',
-- provider 'assemblyai', no cost). Counted as model calls they would keep last_call_at fresh while
-- the worker is stalled, add $0 calls to the cost-per-call windows, and add a zero-cost stage row.
--
-- The filter is on provider, not origin: it names what these rows are (speech-to-text egress, not
-- a language model), it would also cover an AssemblyAI row from the worker's queue path if that is
-- ever recorded, and it leaves the other edge functions' Bedrock rows, which are real model spend,
-- counted exactly as before.
--
-- The body is 20260814000002's, unchanged except for the model_calls CTE and its ten reads
-- (20261002000018 changed only grants). create or replace keeps the service_role-only grants.
set lock_timeout = '5s';
set statement_timeout = '30s';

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
--
-- GOO-861: every llm_calls read below goes through model_calls, which leaves out the transcribe
-- edge function's egress rows (provider 'assemblyai'). Those record audio sent for transcription,
-- not a model call: they carry no cost, and they arrive while users transcribe even if the worker
-- is stalled, so counting them would keep last_call_at fresh (workerIdle never fires), dilute
-- cost per call with $0 rows, mask a broken-attribution newest row, and add a 'transcribe' stage.
-- `is distinct from` keeps provider-null rows, which llm_attribution_broken exists to see.
-- NOT MATERIALIZED so each read keeps its own predicates and the llm_calls indexes.
with model_calls as not materialized (
  select * from public.llm_calls where provider is distinct from 'assemblyai'
),
k as (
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
  from model_calls l cross join p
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
  from model_calls l cross join p
),

-- Attribution health. `broke_at` is the first unattributed call AFTER the last attributed one, which
-- dates the onset rather than counting nulls that may be historical noise.
attribution as (
  select
    coalesce((select l.provider is null from model_calls l
               order by l.created_at desc limit 1), false)                    as newest_is_null,
    (select min(l2.created_at) from model_calls l2
      where l2.provider is null
        and l2.created_at > coalesce(
              (select max(l3.created_at) from model_calls l3 where l3.provider is not null),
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
  join model_calls l on l.entry_id = e.id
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
          join model_calls l on l.entry_id = e.id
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
  from model_calls l cross join p
  where l.created_at >= p.t_30d
  group by l.stage
),
provider_rows as (
  select
    coalesce(l.provider, '(unattributed)')                       as provider,
    count(*)                                                     as calls,
    percentile_disc(0.50) within group (order by l.latency_ms)   as p50_ms,
    percentile_disc(0.95) within group (order by l.latency_ms)   as p95_ms
  from model_calls l cross join p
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

-- GOO-453: calls where the provider ignored reasoning suppression. Every worker
-- call requests effort:"none", so reasoning_tokens > 0 means the serving
-- provider burned budget reasoning anyway — the 2026-08-14 incident signal.
-- count(*) over an empty/24h-quiet table is 0, so `firing` is never NULL and
-- the condition is always evaluated (THE NULL CONTRACT holds trivially here).
reasoning_agg as (
  select
    count(*) filter (where c.reasoning_tokens > 0)                            as ignored_calls,
    -- coalesce INSIDE the aggregate: with mixed attributed + unattributed
    -- ignoring calls, string_agg would skip the nulls and the outer fallback
    -- would never trigger — hiding that unattributed calls also fired.
    string_agg(distinct coalesce(c.provider, '(unattributed)'), ', ')
      filter (where c.reasoning_tokens > 0)                                   as ignoring_providers
  from model_calls c cross join p
  -- p.t_24h, not a literal interval: the shared window is derived from
  -- failure_fresh_hours, and this condition should drift WITH it, not from it.
  where c.created_at >= p.t_24h
),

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
    ('lapsed_active',          'warn'),
    ('reasoning_suppressed_ignored', 'warn')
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
      when 'reasoning_suppressed_ignored' then reasoning_agg.ignored_calls > 0
    end as firing,
    case c.code
      when 'stalled_inflight'       then 'Entries stalled in flight'
      when 'rc_webhook_never'       then 'RevenueCat webhook has never delivered'
      when 'failures_24h'           then 'Pipeline failures in the last 24h'
      when 'slo_over_budget'        then 'Delivery SLO over budget'
      when 'llm_attribution_broken' then 'LLM provider attribution broken'
      when 'worker_idle'            then 'No worker activity'
      when 'lapsed_active'          then 'Subscriptions active past expiry'
      when 'reasoning_suppressed_ignored' then 'Provider ignored reasoning suppression'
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
      when 'reasoning_suppressed_ignored' then format('%s call(s) in 24h burned reasoning tokens despite effort:none; provider(s): %s',
                                          reasoning_agg.ignored_calls,
                                          coalesce(reasoning_agg.ignoring_providers, '(unattributed)'))
    end as detail
  from cond c, p, e_agg, rc, reasoning_agg, pr_agg, j_agg, d2, attribution, l_agg, slo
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

reset lock_timeout;
reset statement_timeout;
