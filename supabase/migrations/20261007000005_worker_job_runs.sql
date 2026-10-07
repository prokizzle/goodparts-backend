-- Worker job telemetry (GOO-971, GOO-948 part a).
--
-- Scaling decisions need triggers ("p95 queue wait over two minutes for a day"), and today's only
-- numbers are one user's 28 jobs. pipeline_jobs cannot carry them: it is one row per ENTRY, reset
-- in place by every retry and reanalysis, and seed_prompts has no entry at all. So the worker
-- writes one row per queue MESSAGE it runs (worker/src/job-telemetry.ts), and worker_job_stats
-- summarises them per queue and hour.
--
--   queue_wait = started_at - enqueued_at. enqueued_at is pgmq's own, so a redelivered message's
--                wait includes every earlier attempt; the view counts first deliveries only
--                (read_ct = 1). An import's entry_pipeline messages are sent with a stagger
--                delay (decision 017), so their wait includes that delay.
--   run time   = finished_at - started_at, every delivery.
--   outcome    = what became of the message, read from the queue after the run: retired (gone),
--                left (still there, so redelivered), error (the run threw), unknown (the queue
--                could not be asked).
--   queue_length = pgmq.metrics' queue_length when the batch was read, leased messages included.
--
-- No account or entry identifier, on purpose: only the pgmq message id. Nothing here is
-- per-account data, so delete_account, delete_app_data, claims and exports need not know the
-- table exists, and no deletion test lists it.
--
-- Server-only, like llm_calls: RLS on with no policy, and nothing for anon or authenticated. The
-- worker connects as postgres. Rows are written best-effort; the running worker revision writes
-- none, and a worker deployed before this migration logs one warning and carries on.
--
-- Additive: one new table, its indexes and one view. Every statement is safe to re-run. The
-- Supabase CLI applies migrations statement by statement, not in one transaction.
set lock_timeout = '5s';
set statement_timeout = '30s';

create table if not exists public.worker_job_runs (
  id bigint generated always as identity primary key,
  queue text not null
    constraint worker_job_runs_queue_check
      check (queue in ('transcription', 'entry_pipeline', 'post_enrichment', 'seed_prompts')),
  msg_id bigint not null,
  read_ct integer not null
    constraint worker_job_runs_read_ct_check check (read_ct >= 0),
  enqueued_at timestamptz,
  started_at timestamptz not null,
  finished_at timestamptz not null,
  outcome text not null
    constraint worker_job_runs_outcome_check
      check (outcome in ('retired', 'left', 'error', 'unknown')),
  queue_length integer
    constraint worker_job_runs_queue_length_check check (queue_length is null or queue_length >= 0),
  recorded_at timestamptz not null default now(),
  constraint worker_job_runs_finished_after_started check (finished_at >= started_at)
);

alter table public.worker_job_runs enable row level security;
revoke all on public.worker_job_runs from anon, authenticated;

comment on table public.worker_job_runs is
  'One row per pgmq message the worker ran: queue wait, run time, outcome and queue depth '
  '(GOO-971). Written best-effort by worker/src/job-telemetry.ts. No account identifier.';

-- The view and any ad-hoc read filter by time, newest first, usually per queue.
create index if not exists worker_job_runs_queue_started_idx
  on public.worker_job_runs (queue, started_at desc);

-- Per queue and hour. Percentiles are continuous (percentile_cont) in milliseconds; a bucket
-- exists only where a run started. security_invoker, so it never reads with more than the
-- caller's rights.
create or replace view public.worker_job_stats
with (security_invoker = true) as
select r.queue,
       date_trunc('hour', r.started_at)                                             as hour,
       count(*)::integer                                                            as jobs,
       count(*) filter (where r.read_ct = 1)::integer                               as first_deliveries,
       count(*) filter (where r.outcome = 'retired')::integer                       as retired,
       count(*) filter (where r.outcome = 'left')::integer                          as left_for_redelivery,
       count(*) filter (where r.outcome = 'error')::integer                         as errors,
       (percentile_cont(0.5) within group (order by extract(epoch from r.started_at - r.enqueued_at) * 1000)
          filter (where r.read_ct = 1 and r.enqueued_at is not null))::numeric      as wait_p50_ms,
       (percentile_cont(0.95) within group (order by extract(epoch from r.started_at - r.enqueued_at) * 1000)
          filter (where r.read_ct = 1 and r.enqueued_at is not null))::numeric      as wait_p95_ms,
       (percentile_cont(0.5) within group (order by extract(epoch from r.finished_at - r.started_at) * 1000))::numeric
                                                                                    as run_p50_ms,
       (percentile_cont(0.95) within group (order by extract(epoch from r.finished_at - r.started_at) * 1000))::numeric
                                                                                    as run_p95_ms,
       (percentile_cont(0.5) within group (order by r.queue_length))::numeric        as queue_length_p50,
       max(r.queue_length)                                                          as queue_length_max
  from public.worker_job_runs r
 group by r.queue, date_trunc('hour', r.started_at);

revoke all on public.worker_job_stats from anon, authenticated;

comment on view public.worker_job_stats is
  'Hourly per-queue summary of worker_job_runs (GOO-971): p50/p95 queue wait (first deliveries), '
  'p50/p95 run time, outcomes and queue depth at read. Server-only.';

reset statement_timeout;
reset lock_timeout;
