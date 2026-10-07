-- Worker job telemetry (GOO-971, GOO-948 part a).
--
-- One row per queue message the worker ran: which queue, when it was enqueued, when the worker
-- started and finished it, what became of the message, and how deep the queue was when its batch
-- was read. worker_job_stats summarises it per queue and hour. This file guarantees:
--   * the table holds no account identifier, so no deletion or claim path has to know it;
--   * it is server-only: no client privilege on the table or the view, and no policy;
--   * its checks refuse an unknown queue, an unknown outcome and a run that ends before it starts;
--   * the view's percentiles: queue wait counts first deliveries only (a redelivery's enqueued_at
--     is the original send, so its wait would include every earlier attempt), run time counts
--     every delivery.
begin;
select plan(17);

-- ---------------------------------------------------------------------------
-- 1. Shape: no account identifier.
-- ---------------------------------------------------------------------------
select has_table('public', 'worker_job_runs', 'worker_job_runs exists');
select columns_are('public', 'worker_job_runs',
  array['id', 'queue', 'msg_id', 'read_ct', 'enqueued_at', 'started_at', 'finished_at',
        'outcome', 'queue_length', 'recorded_at'],
  'worker_job_runs carries timings and the message id, and no user or entry id');
select is(
  (select count(*)::integer from pg_constraint
    where confrelid = 'auth.users'::regclass and conrelid = 'public.worker_job_runs'::regclass),
  0,
  'no foreign key to auth.users: nothing here is per-account data');

-- ---------------------------------------------------------------------------
-- 2. Server-only.
-- ---------------------------------------------------------------------------
select ok(
  (select relrowsecurity from pg_class where oid = 'public.worker_job_runs'::regclass),
  'RLS is on');
select is_empty(
  $$ select policyname::text from pg_policies
      where schemaname = 'public' and tablename = 'worker_job_runs' $$,
  'no policy a client could match');
select is_empty(
  $$ select c.relname::text, a.privilege_type::text
       from pg_class c
      cross join lateral aclexplode(c.relacl) a
      where c.oid in ('public.worker_job_runs'::regclass, 'public.worker_job_stats'::regclass)
        and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated')) $$,
  'anon and authenticated hold nothing on the table or the view');
select ok(
  (select 'security_invoker=true' = any(reloptions) from pg_class
    where oid = 'public.worker_job_stats'::regclass),
  'the view runs with the caller''s rights');

-- ---------------------------------------------------------------------------
-- 3. Checks.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.worker_job_runs (queue, msg_id, read_ct, started_at, finished_at, outcome)
     values ('pipeline_jobs', 1, 1, now(), now(), 'retired') $$,
  '23514', null, 'an unknown queue is refused');
select throws_ok(
  $$ insert into public.worker_job_runs (queue, msg_id, read_ct, started_at, finished_at, outcome)
     values ('entry_pipeline', 1, 1, now(), now(), 'done') $$,
  '23514', null, 'an unknown outcome is refused');
select throws_ok(
  $$ insert into public.worker_job_runs (queue, msg_id, read_ct, started_at, finished_at, outcome)
     values ('entry_pipeline', 1, 1, now(), now() - interval '1 second', 'retired') $$,
  '23514', null, 'a run that finishes before it starts is refused');

-- ---------------------------------------------------------------------------
-- 4. The hourly summary.
--    entry_pipeline, 2000-01-01 10:00 hour: four first deliveries waiting 1-4 s and running
--    10-40 s, plus one redelivery that waited 100 s (its original send) and ran 50 s and was
--    left for redelivery again. One seed_prompts row in the same hour, kept apart.
-- ---------------------------------------------------------------------------
insert into public.worker_job_runs
  (queue, msg_id, read_ct, enqueued_at, started_at, finished_at, outcome, queue_length)
values
  ('entry_pipeline', 101, 1, '2000-01-01 10:00:00+00', '2000-01-01 10:00:01+00', '2000-01-01 10:00:11+00', 'retired', 3),
  ('entry_pipeline', 102, 1, '2000-01-01 10:05:00+00', '2000-01-01 10:05:02+00', '2000-01-01 10:05:22+00', 'retired', 5),
  ('entry_pipeline', 103, 1, '2000-01-01 10:10:00+00', '2000-01-01 10:10:03+00', '2000-01-01 10:10:33+00', 'retired', 2),
  ('entry_pipeline', 104, 1, '2000-01-01 10:15:00+00', '2000-01-01 10:15:04+00', '2000-01-01 10:15:44+00', 'retired', 1),
  ('entry_pipeline', 105, 2, '2000-01-01 10:20:00+00', '2000-01-01 10:21:40+00', '2000-01-01 10:22:30+00', 'left',    4),
  ('seed_prompts',   201, 1, '2000-01-01 10:30:00+00', '2000-01-01 10:30:01+00', '2000-01-01 10:30:02+00', 'retired', 1);

select results_eq(
  $$ select jobs, first_deliveries, retired, left_for_redelivery, errors
       from public.worker_job_stats
      where queue = 'entry_pipeline' and hour = '2000-01-01 10:00:00+00' $$,
  $$ values (5, 4, 4, 1, 0) $$,
  'counts every run, first deliveries apart, by outcome');
select results_eq(
  $$ select wait_p50_ms, wait_p95_ms
       from public.worker_job_stats
      where queue = 'entry_pipeline' and hour = '2000-01-01 10:00:00+00' $$,
  $$ values (2500::numeric, 3850::numeric) $$,
  'queue wait percentiles leave the redelivery out');
select results_eq(
  $$ select run_p50_ms, run_p95_ms
       from public.worker_job_stats
      where queue = 'entry_pipeline' and hour = '2000-01-01 10:00:00+00' $$,
  $$ values (30000::numeric, 48000::numeric) $$,
  'run time percentiles count every delivery');
select results_eq(
  $$ select queue_length_p50, queue_length_max
       from public.worker_job_stats
      where queue = 'entry_pipeline' and hour = '2000-01-01 10:00:00+00' $$,
  $$ values (3::numeric, 5) $$,
  'queue depth at read: median and peak');
select is(
  (select jobs from public.worker_job_stats
    where queue = 'seed_prompts' and hour = '2000-01-01 10:00:00+00'),
  1,
  'each queue is its own row');

-- A run with no enqueued_at (a message read before the worker selected it) still counts, with
-- no wait.
insert into public.worker_job_runs (queue, msg_id, read_ct, started_at, finished_at, outcome)
values ('transcription', 301, 1, '2000-01-01 11:00:00+00', '2000-01-01 11:00:05+00', 'unknown');
select results_eq(
  $$ select jobs, wait_p50_ms, run_p50_ms
       from public.worker_job_stats
      where queue = 'transcription' and hour = '2000-01-01 11:00:00+00' $$,
  $$ values (1, null::numeric, 5000::numeric) $$,
  'a run without an enqueue time has no wait but still has a run time');
select is(
  (select count(*)::integer from public.worker_job_stats where hour < '2000-01-01 00:00:00+00'),
  0,
  'no bucket appears without a run in it');

select * from finish();
rollback;
