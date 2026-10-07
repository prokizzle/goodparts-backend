-- Worker host telemetry (GOO-995, GOO-948 part b).
--
-- One row per minute from the worker process: host and process CPU, load, memory and peak jobs in
-- flight. worker_host_daily summarises it per day. This file guarantees:
--   * the table holds no account identifier, so no deletion or claim path has to know it;
--   * it is server-only: no client privilege on the table, its identity sequence or the view, and
--     no policy;
--   * its checks refuse impossible readings;
--   * the daily view's peaks;
--   * the container-limit columns are optional, and the view reports the worker against them;
--   * CPU throttling (cpu.stat) is its own optional figure, apart from quota utilization;
--   * the cgroup's memory charge (memory.current) is its own optional figure, apart from RSS;
--   * days are UTC whatever the session's TimeZone;
--   * retention: purge_worker_host_samples() deletes rows older than 30 days, only postgres may
--     call it, and pg_cron runs it hourly, so no row outlives 30 days by more than an hour.
begin;
select plan(28);

-- Counts below assume only this file's rows; the transaction rolls this back.
delete from public.worker_host_samples;

-- ---------------------------------------------------------------------------
-- 1. Shape: no account identifier.
-- ---------------------------------------------------------------------------
select has_table('public', 'worker_host_samples', 'worker_host_samples exists');
select columns_are('public', 'worker_host_samples',
  array['id', 'sampled_at', 'window_ms', 'cpu_count', 'host_cpu_pct', 'process_cpu_pct',
        'load_1m', 'load_5m', 'load_15m', 'rss_bytes', 'heap_used_bytes', 'mem_total_bytes',
        'mem_available_bytes', 'jobs_in_flight_max', 'cpu_quota_cores', 'memory_limit_bytes',
        'worker_cpu_pct_of_quota', 'rss_pct_of_limit', 'throttled_periods_delta',
        'throttled_usec_delta', 'throttled_pct', 'cgroup_mem_current_bytes', 'cgroup_mem_anon_bytes',
        'cgroup_mem_file_bytes', 'cgroup_mem_pct_of_limit', 'recorded_at'],
  'worker_host_samples carries host numbers only, no user, entry or host name');
select is(
  (select count(*)::integer from pg_constraint
    where confrelid = 'auth.users'::regclass and conrelid = 'public.worker_host_samples'::regclass),
  0,
  'no foreign key to auth.users: nothing here is per-account data');

-- ---------------------------------------------------------------------------
-- 2. Server-only.
-- ---------------------------------------------------------------------------
select ok(
  (select relrowsecurity from pg_class where oid = 'public.worker_host_samples'::regclass),
  'RLS is on');
select is_empty(
  $$ select policyname::text from pg_policies
      where schemaname = 'public' and tablename = 'worker_host_samples' $$,
  'no policy a client could match');
select is_empty(
  $$ select c.relname::text, a.privilege_type::text
       from pg_class c
      cross join lateral aclexplode(c.relacl) a
      where c.oid in ('public.worker_host_samples'::regclass, 'public.worker_host_daily'::regclass)
        and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated')) $$,
  'anon and authenticated hold nothing on the table or the view');
select is_empty(
  $$ select r.rolname::text
       from pg_roles r
      where r.rolname in ('anon', 'authenticated', 'service_role')
        and has_sequence_privilege(r.oid, 'public.worker_host_samples_id_seq', 'select, usage, update') $$,
  'no API role can read or advance the identity sequence, so the sample count does not leak');
select ok(
  (select 'security_invoker=true' = any(reloptions) from pg_class
    where oid = 'public.worker_host_daily'::regclass),
  'the view runs with the caller''s rights');

-- ---------------------------------------------------------------------------
-- 3. Checks.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.worker_host_samples
       (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
        rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max)
     values (now(), 60000, 2, 100.5, 10, 0.1, 0.1, 0.1, 1, 1, 100, 50, 0) $$,
  '23514', null, 'host CPU over 100% is refused');
select throws_ok(
  $$ insert into public.worker_host_samples
       (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
        rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max)
     values (now(), 60000, 2, 10, 10, 0.1, 0.1, 0.1, 1, 1, 100, 150, 0) $$,
  '23514', null, 'more memory available than installed is refused');
select throws_ok(
  $$ insert into public.worker_host_samples
       (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
        rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max)
     values (now(), 0, 2, 10, 10, 0.1, 0.1, 0.1, 1, 1, 100, 50, 0) $$,
  '23514', null, 'an empty sampling window is refused');
select throws_ok(
  $$ insert into public.worker_host_samples
       (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
        rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max)
     values (now(), 60000, 2, 10, 10, 0.1, 0.1, 0.1, 1, 1, 100, 50, -1) $$,
  '23514', null, 'a negative job count is refused');
select throws_ok(
  $$ insert into public.worker_host_samples
       (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
        rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max,
        cpu_quota_cores, memory_limit_bytes)
     values (now(), 60000, 2, 10, 10, 0.1, 0.1, 0.1, 1, 1, 100, 50, 0, 0, 0) $$,
  '23514', null, 'a zero CPU quota or memory limit is refused (unlimited is null)');
select throws_ok(
  $$ insert into public.worker_host_samples
       (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
        rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max,
        throttled_periods_delta, throttled_usec_delta, throttled_pct)
     values (now(), 60000, 2, 10, 10, 0.1, 0.1, 0.1, 1, 1, 100, 50, 0, 1, -1, 0) $$,
  '23514', null, 'negative throttling is refused (a counter reset is null)');
select throws_ok(
  $$ insert into public.worker_host_samples
       (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
        rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max,
        cgroup_mem_current_bytes, cgroup_mem_pct_of_limit)
     values (now(), 60000, 2, 10, 10, 0.1, 0.1, 0.1, 1, 1, 100, 50, 0, 10, -1) $$,
  '23514', null, 'a negative cgroup memory share is refused');

-- ---------------------------------------------------------------------------
-- 4. The daily summary. Three samples on 2000-01-01, one on 2000-01-02. Memory total 1000.
-- ---------------------------------------------------------------------------
insert into public.worker_host_samples
  (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
   rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max,
   cpu_quota_cores, memory_limit_bytes, worker_cpu_pct_of_quota, rss_pct_of_limit,
   throttled_periods_delta, throttled_usec_delta, throttled_pct,
   cgroup_mem_current_bytes, cgroup_mem_anon_bytes, cgroup_mem_file_bytes, cgroup_mem_pct_of_limit)
values
  ('2000-01-01 10:00:00+00', 60000, 2, 10, 5,   0.20, 0.10, 0.05, 100, 40, 1000, 800, 0, 0.5, 500, 10,  20,
   0,   0,        0,  150, 110, 30,  30),
  ('2000-01-01 10:01:00+00', 60000, 2, 90, 150, 1.50, 0.50, 0.20, 300, 90, 1000, 250, 2, 0.5, 500, 100, 60,
   120, 30000000, 50, 460, 320, 120, 92),
  ('2000-01-01 10:02:00+00', 60000, 2, 40, 20,  0.80, 0.60, 0.30, 200, 60, 1000, 600, 1, 0.5, 500, 40,  40,
   12,  6000000,  10, 300, 220, 60,  60),
  -- 23:30 UTC on the 1st is the 2nd in Auckland: it must count on the 1st whatever TimeZone says.
  ('2000-01-01 23:30:00+00', 60000, 2, 1,  1,   0.01, 0.01, 0.01, 100, 40, 1000, 900, 0, null, null, null, null,
   null, null, null, null, null, null, null),
  ('2000-01-02 10:00:00+00', 60000, 2, 5,  1,   0.05, 0.05, 0.05, 110, 45, 1000, 900, 0, null, null, null, null,
   null, null, null, null, null, null, null);

set local timezone = 'Pacific/Auckland';

select results_eq(
  $$ select samples, host_cpu_max_pct, process_cpu_max_pct, load_1m_max, jobs_in_flight_max
       from public.worker_host_daily where day = '2000-01-01'::date $$,
  $$ values (4, 90.00::numeric, 150.00::numeric, 1.50::numeric, 2) $$,
  'per-UTC-day peaks of CPU, load and jobs in flight, under a non-UTC session TimeZone');
select results_eq(
  $$ select host_cpu_p95_pct from public.worker_host_daily where day = '2000-01-01'::date $$,
  $$ values (82.50::numeric(5, 2)) $$,
  'host CPU p95 is continuous over the day''s samples');
select results_eq(
  $$ select rss_max_bytes, heap_used_max_bytes, mem_used_max_pct, mem_available_min_bytes
       from public.worker_host_daily where day = '2000-01-01'::date $$,
  $$ values (300::bigint, 90::bigint, 75.00::numeric, 250::bigint) $$,
  'per-day memory peaks: RSS, heap, host memory used and the least available');
select is(
  (select samples from public.worker_host_daily where day = '2000-01-02'::date),
  1,
  'each day is its own row');
select results_eq(
  $$ select worker_cpu_quota_max_pct, worker_cpu_quota_p95_pct, rss_limit_max_pct,
            cpu_quota_cores, memory_limit_bytes
       from public.worker_host_daily where day = '2000-01-01'::date $$,
  $$ values (100.00::numeric, 94.00::numeric(7, 2), 60.00::numeric, 0.50::numeric, 500::bigint) $$,
  'the worker against its container limits: CPU quota max and p95, RSS against the limit');
select results_eq(
  $$ select worker_cpu_quota_max_pct, rss_limit_max_pct
       from public.worker_host_daily where day = '2000-01-02'::date $$,
  $$ values (null::numeric, null::numeric) $$,
  'a day with no known limits reports none');
select results_eq(
  $$ select throttled_max_pct, throttled_p95_pct, throttled_samples
       from public.worker_host_daily where day = '2000-01-01'::date $$,
  $$ values (50.00::numeric, 46.00::numeric(7, 2), 2) $$,
  'throttling per day: the worst window, the p95, and how many windows saw any');
select results_eq(
  $$ select cgroup_mem_limit_max_pct, cgroup_mem_max_bytes, rss_limit_max_pct
       from public.worker_host_daily where day = '2000-01-01'::date $$,
  $$ values (92.00::numeric, 460::bigint, 60.00::numeric) $$,
  'the cgroup memory charge against memory.max per day, beside RSS against the limit');
reset timezone;

-- ---------------------------------------------------------------------------
-- 5. Retention.
-- ---------------------------------------------------------------------------
insert into public.worker_host_samples
  (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
   rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max)
values
  (now() - interval '29 days',              60000, 2, 10, 5, 0.1, 0.1, 0.1, 100, 40, 1000, 800, 0),
  (now() - interval '29 days 23 hours',     60000, 2, 10, 5, 0.1, 0.1, 0.1, 100, 40, 1000, 800, 0),
  (now() - interval '30 days 30 minutes',   60000, 2, 10, 5, 0.1, 0.1, 0.1, 100, 40, 1000, 800, 0),
  (now() - interval '31 days',              60000, 2, 10, 5, 0.1, 0.1, 0.1, 100, 40, 1000, 800, 0);

select is(
  public.purge_worker_host_samples(),
  -- The 2000 days' five rows, and the rows 30 days 30 minutes and 31 days old.
  7,
  'the purge deletes every sample older than 30 days and says how many');
select results_eq(
  $$ select count(*)::integer from public.worker_host_samples where sampled_at > now() - interval '30 days' $$,
  $$ values (2) $$,
  'samples just inside 30 days stay');
select is_empty(
  $$ select 1 from public.worker_host_samples where sampled_at < now() - interval '30 days' $$,
  'nothing past 30 days survives a purge: hourly runs keep any row within 30 days and an hour');
select is_empty(
  $$ select r.rolname::text
       from pg_roles r
      where r.rolname in ('anon', 'authenticated', 'service_role')
        and has_function_privilege(r.oid, 'public.purge_worker_host_samples()', 'execute') $$,
  'no API role may run the purge');
select results_eq(
  $$ select schedule, command from cron.job where jobname = 'purge-worker-host-samples' $$,
  $$ values ('47 * * * *'::text, ' select public.purge_worker_host_samples() '::text) $$,
  'pg_cron runs the purge hourly');

select * from finish();
rollback;
