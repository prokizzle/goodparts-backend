begin;
select no_plan();

-- recover_unsubmitted_transcriptions retries an audio take whose worker died before it
-- reached AssemblyAI (GOO-659). It is what makes the generation-checked transcription claim
-- safe: once a stale message can no longer re-claim, redelivery stops being the recovery
-- path for a run that crashed between claiming and submitting.

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('67000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'unsubmitted@test.dev', now(), now());

-- Claimed, never submitted: no provider id, and the upload is still addressable.
insert into public.entries (id, user_id, status, audio_path, transcript_provider_id)
values ('67000000-0000-0000-0000-000000000002', '67000000-0000-0000-0000-000000000001',
        'transcribing', '67000000-0000-0000-0000-000000000001/take.wav', null);
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('67000000-0000-0000-0000-000000000002', '67000000-0000-0000-0000-000000000001',
        'transcribing', 'running', 2);

-- 60 minutes, not 30: the age has to exceed the sweep's OWN default, which is 45 minutes
-- because this path has no heartbeat during the upload (see the migration header). Ageing
-- by less than the default makes every assertion below read "nothing was recovered", which
-- is indistinguishable from the sweep being broken -- and is exactly how this test came to
-- fail on main: the default was raised from 15 to 45 without the ageing following it.
--
-- set_updated_at() assigns now() on every UPDATE, so the heartbeat cannot be aged by an
-- ordinary write. Reach past the trigger rather than pretending a writer could forge it.
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
  where entry_id = '67000000-0000-0000-0000-000000000002';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;

select is(public.recover_unsubmitted_transcriptions(), 1, 'the unsubmitted take is retried');
select is(
  (select status from public.pipeline_jobs where entry_id = '67000000-0000-0000-0000-000000000002'),
  'pending',
  'the job is claimable again');
select is(
  (select attempt from public.pipeline_jobs where entry_id = '67000000-0000-0000-0000-000000000002'),
  3,
  'and the generation advanced, so the dead run cannot claim or complete');
select is(
  (select (message->>'generation')::int from pgmq.q_transcription
    where message->>'entry_id' = '67000000-0000-0000-0000-000000000002'),
  3,
  'the replacement message carries the new generation');
-- The entry is untouched: the recording is what is being rescued.
select is(
  (select status::text from public.entries where id = '67000000-0000-0000-0000-000000000002'),
  'transcribing',
  'the entry stays transcribing rather than being failed');
select isnt(
  (select audio_path from public.entries where id = '67000000-0000-0000-0000-000000000002'),
  null,
  'and its upload is still addressable');

-- A take that DID reach AssemblyAI belongs to the other sweep, which fails it. Retrying it
-- here would submit the same audio twice -- the exact bill this whole change prevents.
update public.entries set transcript_provider_id = 'tid-1'
  where id = '67000000-0000-0000-0000-000000000002';
update public.pipeline_jobs set status = 'running'
  where entry_id = '67000000-0000-0000-0000-000000000002';
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
  where entry_id = '67000000-0000-0000-0000-000000000002';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.recover_unsubmitted_transcriptions(), 0,
  'a submitted take is left to reconcile_stuck_transcriptions');

-- No upload left to retry with: resetting would loop on an object that is not there.
update public.entries set transcript_provider_id = null, audio_path = null
  where id = '67000000-0000-0000-0000-000000000002';
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
  where entry_id = '67000000-0000-0000-0000-000000000002';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.recover_unsubmitted_transcriptions(), 0,
  'a take with no addressable upload is left alone');

-- A live run refreshes updated_at at every write.
update public.entries set audio_path = '67000000-0000-0000-0000-000000000001/take.wav'
  where id = '67000000-0000-0000-0000-000000000002';
update public.pipeline_jobs set status = 'running'
  where entry_id = '67000000-0000-0000-0000-000000000002';
select is(public.recover_unsubmitted_transcriptions(), 0, 'a fresh heartbeat is left alone');

-- GOO-685: a parked withdrawn take must not be resubmitted by this sweep.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('67000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'withdrawn-take@test.dev', now(), now());
insert into public.entries (id, user_id, status, audio_path, transcript_provider_id)
values ('67000000-0000-0000-0000-000000000012', '67000000-0000-0000-0000-000000000011',
        'transcribing', '67000000-0000-0000-0000-000000000011/take.wav', null);
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('67000000-0000-0000-0000-000000000012', '67000000-0000-0000-0000-000000000011',
        'transcribing', 'running', 1);
insert into public.processing_withdrawals (user_id, scope, requested_by)
values ('67000000-0000-0000-0000-000000000011', 'collection', 'operator');
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
  where entry_id = '67000000-0000-0000-0000-000000000012';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.recover_unsubmitted_transcriptions(), 0,
  'a withdrawn account''s parked take is not resubmitted');

select throws_ok(
  $$select public.recover_unsubmitted_transcriptions()$$,
  '42501', null, 'the sweep is not callable by a client role')
  from (select set_config('role', 'authenticated', true)) _;
reset role;

select * from finish();
rollback;
