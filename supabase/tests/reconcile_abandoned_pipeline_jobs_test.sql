begin;
select no_plan();

-- reconcile_abandoned_pipeline_jobs recovers an entry_pipeline run whose worker died
-- (GOO-659). Until it existed the only recovery was pgmq redelivery, which is why a stale
-- message could not be archived on a generation mismatch -- see the migration header.

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('66000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'abandoned@test.dev', now(), now());

-- An entry mid-pipeline whose job was claimed and then never touched again.
insert into public.entries (id, user_id, status, transcript)
values ('66000000-0000-0000-0000-000000000002', '66000000-0000-0000-0000-000000000001',
        'analyzing', 'A run whose worker died.');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('66000000-0000-0000-0000-000000000002', '66000000-0000-0000-0000-000000000001',
        'analyze', 'running', 4);
-- Ageing the heartbeat needs the trigger off. set_updated_at() is a BEFORE UPDATE
-- trigger that assigns updated_at := now() unconditionally, so a plain UPDATE setting an
-- older value is silently overwritten and the row stays fresh. That is exactly the
-- property the sweep relies on -- no writer can forge an old heartbeat -- which is why
-- the test has to reach past it rather than simulate age with a normal write.
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '30 minutes'
  where entry_id = '66000000-0000-0000-0000-000000000002';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;

select is(public.reconcile_abandoned_pipeline_jobs(), 1, 'the abandoned run is recovered');

select is(
  (select status from public.pipeline_jobs where entry_id = '66000000-0000-0000-0000-000000000002'),
  'pending',
  'the job is claimable again');
select is(
  (select stage from public.pipeline_jobs where entry_id = '66000000-0000-0000-0000-000000000002'),
  'received',
  'and starts from the top rather than mid-stage');
-- The reset transitions INTO 'pending', so the 20260920000014 trigger advances the
-- generation. That is what makes the dead run's terminal writes unable to match.
select is(
  (select attempt from public.pipeline_jobs where entry_id = '66000000-0000-0000-0000-000000000002'),
  5,
  'the generation the dead run held is invalidated');

-- The replacement message must actually exist. `requeued` is a plain SELECT CTE, so if
-- the function counted `abandoned` instead the sends would never be evaluated and every
-- abandoned job would be reset with nothing enqueued to drive it -- silent, and worse
-- than the state it was recovering from.
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = '66000000-0000-0000-0000-000000000002'),
  1,
  'exactly one replacement message is enqueued');
select is(
  (select (message->>'generation')::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = '66000000-0000-0000-0000-000000000002'),
  5,
  'and it carries the generation the reset produced, not the dead one');
select is(
  (select message->>'user_id' from pgmq.q_entry_pipeline
    where message->>'entry_id' = '66000000-0000-0000-0000-000000000002'),
  '66000000-0000-0000-0000-000000000001',
  'and the owner, so the drain can group it');

-- A live run refreshes updated_at at every stage boundary. Nothing may reclaim it.
update public.pipeline_jobs set status = 'running', stage = 'analyze'
  where entry_id = '66000000-0000-0000-0000-000000000002';
select is(public.reconcile_abandoned_pipeline_jobs(), 0, 'a fresh heartbeat is left alone');

-- Terminal entries stay terminal: the user has already been shown the outcome.
insert into public.entries (id, user_id, status, transcript)
values ('66000000-0000-0000-0000-000000000003', '66000000-0000-0000-0000-000000000001',
        'enriched', 'Already finished.');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('66000000-0000-0000-0000-000000000003', '66000000-0000-0000-0000-000000000001',
        'analyze', 'running', 1);
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '30 minutes'
  where entry_id = '66000000-0000-0000-0000-000000000003';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.reconcile_abandoned_pipeline_jobs(), 0, 'an enriched entry is not resurrected');

update public.entries set status = 'failed'
  where id = '66000000-0000-0000-0000-000000000003';
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '30 minutes'
  where entry_id = '66000000-0000-0000-0000-000000000003';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.reconcile_abandoned_pipeline_jobs(), 0, 'nor is a failed one');

-- 'transcribing' belongs to reconcile_stuck_transcriptions. Two sweeps competing over the
-- same row would each read the other's reset as an abandoned run.
update public.entries set status = 'transcribing'
  where id = '66000000-0000-0000-0000-000000000003';
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '30 minutes'
  where entry_id = '66000000-0000-0000-0000-000000000003';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.reconcile_abandoned_pipeline_jobs(), 0,
  'and a transcribing entry is left to its own reconciler');

-- Client roles must not be able to drive recovery by hand.
select throws_ok(
  $$select public.reconcile_abandoned_pipeline_jobs()$$,
  '42501', null, 'the sweep is not callable by a client role')
  from (select set_config('role', 'authenticated', true)) _;
reset role;

select * from finish();
rollback;
