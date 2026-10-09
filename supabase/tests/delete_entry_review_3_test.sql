-- GOO-1040 third review: a worker claim cannot slip a job into 'running' under a begun delete, and
-- a job left 'running' under one is released by the recovery sweeps rather than wedging the delete.
--
--   1. begin_entry_delete locks the entry's job row before it reads entry_delete_blocker, so a
--      claim racing it either commits first (and the blocker sees the running job) or waits for the
--      stamp (and pipeline_jobs_refuse_claim_while_deleting sees it);
--   2. reconcile_abandoned_pipeline_jobs and recover_unsubmitted_transcriptions requeue a stale
--      running job under a begun delete to 'pending', past the recovery cap, but never fail its
--      frozen entry; delete_entry then deletes the take.
-- All names and text are synthetic.
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104300-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r3-alice@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104300-0000-0000-0000-0000000000a1', 'active', 5);

-- S1 (e01) received, its run abandoned at the recovery cap; S2 (e02) received, under the cap;
-- S3 (e03) an unsubmitted audio take, its submit abandoned at the cap; C1 (e04) a control take at
-- the cap with no delete begun, which the cap still fails.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, audio_path,
                            transcript_provider_id, created_at)
values
  ('0a104300-0000-0000-0000-000000000e01', '0a104300-0000-0000-0000-0000000000a1',
   'synthetic take s1', 'received', 'take', null, null, null, now()),
  ('0a104300-0000-0000-0000-000000000e02', '0a104300-0000-0000-0000-0000000000a1',
   'synthetic take s2', 'received', 'take', null, null, null, now()),
  ('0a104300-0000-0000-0000-000000000e03', '0a104300-0000-0000-0000-0000000000a1',
   null, 'transcribing', 'take', null, '0a104300-0000-0000-0000-0000000000a1/take-s3.wav', null, now()),
  ('0a104300-0000-0000-0000-000000000e04', '0a104300-0000-0000-0000-0000000000a1',
   'synthetic take c1', 'received', 'take', null, null, null, now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, recoveries)
values ('0a104300-0000-0000-0000-000000000e01', '0a104300-0000-0000-0000-0000000000a1', 'analyzing', 'running', 3),
       ('0a104300-0000-0000-0000-000000000e02', '0a104300-0000-0000-0000-0000000000a1', 'received', 'running', 0),
       ('0a104300-0000-0000-0000-000000000e03', '0a104300-0000-0000-0000-0000000000a1', 'transcribing', 'running', 3),
       ('0a104300-0000-0000-0000-000000000e04', '0a104300-0000-0000-0000-0000000000a1', 'analyzing', 'running', 3);
-- Stamped directly: the state a claim that raced begin_entry_delete reached before finding 1.
update public.entries set deleting_at = now()
 where id in ('0a104300-0000-0000-0000-000000000e01', '0a104300-0000-0000-0000-000000000e02',
              '0a104300-0000-0000-0000-000000000e03');

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.state(p_entry uuid) returns text language sql stable as $$
  select e.status::text || ':' || j.status
    from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
   where e.id = p_entry
$$;

-- 1. begin_entry_delete locks the job row, after the entry row and before the blocker read.
create function pg_temp.job_lock_before_blocker(p_fn regprocedure) returns boolean language sql stable as $$
  select d ~ 'from public\.entries e[^;]*for update;'
     and d ~ 'from public\.pipeline_jobs[^;]*for update;'
     and strpos(d, 'from public.entries e') < strpos(d, 'from public.pipeline_jobs')
     and position('for update;' in substr(d, strpos(d, 'from public.pipeline_jobs')))
         + strpos(d, 'from public.pipeline_jobs')
         < strpos(d, 'private.entry_delete_blocker(')
    from pg_get_functiondef(p_fn) d
$$;
select ok(pg_temp.job_lock_before_blocker('public.begin_entry_delete(uuid)'),
  'finding 1: begin_entry_delete locks the job row (entries, then jobs) before reading the blocker');

-- 2. The sweeps.
select lives_ok($$ select public.reconcile_abandoned_pipeline_jobs(interval '-1 hour') $$,
  'finding 2: reconcile_abandoned_pipeline_jobs runs over takes under a begun delete');
select lives_ok($$ select public.recover_unsubmitted_transcriptions(interval '-1 hour') $$,
  'finding 2: recover_unsubmitted_transcriptions runs over takes under a begun delete');
select is(pg_temp.state('0a104300-0000-0000-0000-000000000e01'), 'received:pending',
  'finding 2: a run abandoned at the cap under a begun delete is released to pending, its entry unfailed');
select is(pg_temp.state('0a104300-0000-0000-0000-000000000e02'), 'received:pending',
  'finding 2: a run abandoned under the cap under a begun delete is released to pending');
select is(pg_temp.state('0a104300-0000-0000-0000-000000000e03'), 'transcribing:pending',
  'finding 2: an unsubmitted take abandoned at the cap under a begun delete is released to pending');
select is(pg_temp.state('0a104300-0000-0000-0000-000000000e04'), 'failed:failed',
  'finding 2: with no delete begun, a run at the cap is still failed');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104300-0000-0000-0000-0000000000a1","role":"authenticated"}';
insert into _ans values ('s1', public.delete_entry('0a104300-0000-0000-0000-000000000e01'));
insert into _ans values ('s2', public.delete_entry('0a104300-0000-0000-0000-000000000e02'));
insert into _ans values ('s3', public.delete_entry('0a104300-0000-0000-0000-000000000e03'));
reset role;
select is(pg_temp.ans('s1') ->> 'outcome', 'deleted', 'finding 2: S1, released, deletes');
select is(pg_temp.ans('s2') ->> 'outcome', 'deleted', 'finding 2: S2, released, deletes');
select is(pg_temp.ans('s3') ->> 'outcome', 'deleted', 'finding 2: S3, released, deletes');
select is((select count(*)::int from pgmq.q_entry_pipeline q
            where q.message ->> 'entry_id' in ('0a104300-0000-0000-0000-000000000e01',
                                               '0a104300-0000-0000-0000-000000000e02'))
          + (select count(*)::int from pgmq.q_transcription q
              where q.message ->> 'entry_id' = '0a104300-0000-0000-0000-000000000e03'), 0,
  'finding 2: the requeued messages go with the deleted takes');

select * from finish();
rollback;
