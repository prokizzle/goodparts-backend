-- Worker host telemetry (GOO-995, GOO-948 part b).
--
-- The worker moved to one EC2 t4g.micro on 2026-10-07 (GOO-945) and nothing records how close that
-- box runs to saturation. worker_job_runs (GOO-971) says how long jobs waited and ran; this table
-- says what the host looked like meanwhile. The worker process samples itself once a minute
-- (worker/src/host-telemetry.ts): no agent, no CloudWatch custom metric, no paid service.
--
--   host_cpu_pct      busy share of every core since the previous sample, from os.cpus() times.
--   process_cpu_pct   the worker process's user + system CPU over the same window, as a share of
--                     ONE core (process.cpuUsage), so it can exceed 100 on a multi-core host.
--   load_1m..15m      os.loadavg().
--   rss_bytes, heap_used_bytes     process.memoryUsage().
--   mem_total_bytes, mem_available_bytes   os.totalmem() / os.freemem() (MemAvailable on Linux).
--   jobs_in_flight_max  the most messages the worker ran at once since the previous sample
--                     (timeJob's gauge), so a burst between two samples is not lost.
--
-- The worker's container has its own limits (host-release.sh: --cpus 0.5 --memory 512m), and the
-- host-wide numbers above cannot show them: a worker using its whole quota reads about 25% host
-- CPU on two cores, and it is OOM-killed at 512 MiB while the host still has memory free. So each
-- sample also records the cgroup v2 limits and the worker's use against them:
--   cpu_quota_cores          /sys/fs/cgroup/cpu.max quota / period; null when unlimited or absent.
--   memory_limit_bytes       /sys/fs/cgroup/memory.max, else process.constrainedMemory(); null when
--                            unlimited or absent.
--   worker_cpu_pct_of_quota  process CPU as a share of the quota: utilization, where 100 means the
--                            whole quota was used. NOT throttling: CFS enforces the quota per
--                            100 ms period, so bursts throttle a worker that averages well under it.
--   rss_pct_of_limit         the process's RSS as a share of the memory limit. Not what the OOM
--                            killer compares: see cgroup_mem_pct_of_limit.
-- Throttling itself comes from /sys/fs/cgroup/cpu.stat, whose nr_throttled and throttled_usec are
-- cumulative; each sample records the change since the previous one:
--   throttled_periods_delta  periods in which the cgroup was throttled.
--   throttled_usec_delta     microseconds its runqueues spent throttled, summed over CPUs.
--   throttled_pct            throttled_usec_delta as a share of the window; summed over CPUs, so it
--                            can pass 100 on a multi-core host. 0 = never throttled.
-- All three are null without cpu.stat or either key (cgroup v1, not Linux), for the first window,
-- and when a counter went down (a recreated cgroup restarts them).
-- memory.max limits the cgroup's whole charge, memory.current, which counts page cache, kernel
-- memory and every process in the container, not one process's RSS:
--   cgroup_mem_current_bytes  /sys/fs/cgroup/memory.current.
--   cgroup_mem_anon_bytes, cgroup_mem_file_bytes  memory.stat anon (not reclaimable without swap)
--                            and file (page cache, which the kernel reclaims before an OOM kill).
--   cgroup_mem_pct_of_limit  memory.current as a share of memory.max (100 = OOM kill).
-- All null without memory.current; anon and file null without memory.stat or the key; the share
-- null when memory.max is "max" or absent.
-- host_cpu_pct counts user, nice, sys and irq as busy. os.cpus() reports no iowait or steal, so
-- neither shows here.
--
-- Content-free: numbers about the host, never an account, entry, message or hostname. No deletion,
-- claim or export path needs to know the table exists.
--
-- Server-only, like worker_job_runs: RLS on with no policy, nothing for anon or authenticated on the
-- table or the view, and no API role on the identity sequence (as security_notices), so the row
-- count does not leak. The worker connects as postgres. Rows are written best-effort; a worker
-- deployed before this migration logs one warning and carries on.
--
-- Retention: 30 days. purge_worker_host_samples() runs hourly from pg_cron, so no row outlives
-- 30 days by more than an hour. At one row a minute that is about 43,000 rows.
--
-- Additive: one table, an index, a view, a function and a cron job. Every statement is safe to
-- re-run; the Supabase CLI applies migrations statement by statement, not in one transaction.
set lock_timeout = '5s';
set statement_timeout = '30s';

create table if not exists public.worker_host_samples (
  id bigint generated always as identity primary key,
  sampled_at timestamptz not null,
  window_ms integer not null
    constraint worker_host_samples_window_check check (window_ms > 0),
  cpu_count integer not null
    constraint worker_host_samples_cpu_count_check check (cpu_count > 0),
  host_cpu_pct numeric(5, 2) not null
    constraint worker_host_samples_host_cpu_check check (host_cpu_pct between 0 and 100),
  process_cpu_pct numeric(7, 2) not null
    constraint worker_host_samples_process_cpu_check check (process_cpu_pct >= 0),
  load_1m numeric(7, 2) not null,
  load_5m numeric(7, 2) not null,
  load_15m numeric(7, 2) not null,
  rss_bytes bigint not null,
  heap_used_bytes bigint not null,
  mem_total_bytes bigint not null,
  mem_available_bytes bigint not null,
  jobs_in_flight_max integer not null,
  cpu_quota_cores numeric(6, 2)
    constraint worker_host_samples_cpu_quota_check check (cpu_quota_cores is null or cpu_quota_cores > 0),
  memory_limit_bytes bigint
    constraint worker_host_samples_memory_limit_check check (memory_limit_bytes is null or memory_limit_bytes > 0),
  worker_cpu_pct_of_quota numeric(7, 2)
    constraint worker_host_samples_cpu_of_quota_check
      check (worker_cpu_pct_of_quota is null or worker_cpu_pct_of_quota >= 0),
  rss_pct_of_limit numeric(7, 2)
    constraint worker_host_samples_rss_of_limit_check check (rss_pct_of_limit is null or rss_pct_of_limit >= 0),
  throttled_periods_delta integer
    constraint worker_host_samples_throttled_periods_check
      check (throttled_periods_delta is null or throttled_periods_delta >= 0),
  throttled_usec_delta bigint
    constraint worker_host_samples_throttled_usec_check
      check (throttled_usec_delta is null or throttled_usec_delta >= 0),
  throttled_pct numeric(7, 2)
    constraint worker_host_samples_throttled_pct_check check (throttled_pct is null or throttled_pct >= 0),
  cgroup_mem_current_bytes bigint,
  cgroup_mem_anon_bytes bigint,
  cgroup_mem_file_bytes bigint,
  cgroup_mem_pct_of_limit numeric(7, 2)
    constraint worker_host_samples_cgroup_mem_of_limit_check
      check (cgroup_mem_pct_of_limit is null or cgroup_mem_pct_of_limit >= 0),
  recorded_at timestamptz not null default now(),
  constraint worker_host_samples_load_check
    check (load_1m >= 0 and load_5m >= 0 and load_15m >= 0),
  constraint worker_host_samples_memory_check
    check (rss_bytes >= 0 and heap_used_bytes >= 0 and mem_total_bytes > 0
           and mem_available_bytes between 0 and mem_total_bytes),
  constraint worker_host_samples_jobs_check check (jobs_in_flight_max >= 0),
  constraint worker_host_samples_cgroup_memory_check
    check ((cgroup_mem_current_bytes is null or cgroup_mem_current_bytes >= 0)
           and (cgroup_mem_anon_bytes is null or cgroup_mem_anon_bytes >= 0)
           and (cgroup_mem_file_bytes is null or cgroup_mem_file_bytes >= 0))
);

alter table public.worker_host_samples enable row level security;
revoke all on public.worker_host_samples from anon, authenticated;
revoke all on sequence public.worker_host_samples_id_seq from public, anon, authenticated, service_role;

comment on table public.worker_host_samples is
  'One row per minute from the worker process: host and process CPU, load average, memory, '
  'peak jobs in flight, cgroup CPU throttling and cgroup memory (GOO-995). Written best-effort by worker/src/host-telemetry.ts. No account '
  'identifier. Purged after 30 days by purge_worker_host_samples().';

-- Every read is by time, newest first; the purge deletes by time.
create index if not exists worker_host_samples_sampled_at_idx
  on public.worker_host_samples (sampled_at desc);

-- Per UTC day, whatever the session's TimeZone (the house convention, as 20260812000004): peaks
-- and p95s of the samples. security_invoker, so it never reads with more than the caller's rights.
create or replace view public.worker_host_daily
with (security_invoker = true) as
select (s.sampled_at at time zone 'utc')::date                                          as day,
       count(*)::integer                                                                as samples,
       max(s.host_cpu_pct)                                                              as host_cpu_max_pct,
       (percentile_cont(0.95) within group (order by s.host_cpu_pct))::numeric(5, 2)    as host_cpu_p95_pct,
       max(s.process_cpu_pct)                                                           as process_cpu_max_pct,
       max(s.load_1m)                                                                   as load_1m_max,
       max(s.rss_bytes)                                                                 as rss_max_bytes,
       max(s.heap_used_bytes)                                                           as heap_used_max_bytes,
       max(round(100 * (1 - s.mem_available_bytes::numeric / s.mem_total_bytes), 2))   as mem_used_max_pct,
       min(s.mem_available_bytes)                                                       as mem_available_min_bytes,
       max(s.jobs_in_flight_max)                                                        as jobs_in_flight_max,
       max(s.worker_cpu_pct_of_quota)                                                   as worker_cpu_quota_max_pct,
       (percentile_cont(0.95) within group (order by s.worker_cpu_pct_of_quota))::numeric(7, 2)
                                                                                        as worker_cpu_quota_p95_pct,
       max(s.rss_pct_of_limit)                                                          as rss_limit_max_pct,
       max(s.cpu_quota_cores)                                                           as cpu_quota_cores,
       max(s.memory_limit_bytes)                                                        as memory_limit_bytes,
       max(s.throttled_pct)                                                             as throttled_max_pct,
       (percentile_cont(0.95) within group (order by s.throttled_pct))::numeric(7, 2)   as throttled_p95_pct,
       (count(*) filter (where s.throttled_usec_delta > 0))::integer                    as throttled_samples,
       max(s.cgroup_mem_pct_of_limit)                                                   as cgroup_mem_limit_max_pct,
       max(s.cgroup_mem_current_bytes)                                                  as cgroup_mem_max_bytes
  from public.worker_host_samples s
 group by (s.sampled_at at time zone 'utc')::date;

revoke all on public.worker_host_daily from anon, authenticated;

comment on view public.worker_host_daily is
  'Per-UTC-day peaks of worker_host_samples (GOO-995): host CPU max and p95, process CPU, load, '
  'RSS, host memory used, peak jobs in flight, the worker''s CPU and RSS against its container '
  'limits, its CPU throttling (max, p95, windows throttled), and the cgroup''s memory charge '
  'against memory.max. Server-only.';

-- Retention ---------------------------------------------------------------------------------------

create or replace function public.purge_worker_host_samples()
returns integer
language sql
security definer
set search_path = ''
as $$
  with gone as (
    delete from public.worker_host_samples
     where sampled_at < now() - interval '30 days'
    returning 1
  )
  select count(*)::integer from gone
$$;

revoke all on function public.purge_worker_host_samples() from public, anon, authenticated, service_role;

comment on function public.purge_worker_host_samples() is
  'GOO-995: deletes worker_host_samples older than 30 days and returns how many. pg_cron runs it '
  'hourly (purge-worker-host-samples).';

do $$
begin
  if exists (select 1 from cron.job where jobname = 'purge-worker-host-samples') then
    perform cron.unschedule('purge-worker-host-samples');
  end if;
end;
$$;

select cron.schedule(
  'purge-worker-host-samples',
  '47 * * * *',
  $$ select public.purge_worker_host_samples() $$
);

reset statement_timeout;
reset lock_timeout;
