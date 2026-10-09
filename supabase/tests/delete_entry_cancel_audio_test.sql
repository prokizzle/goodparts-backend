-- GOO-1040: cancel_entry_delete re-drives a parked transcription take only while its recording
-- is still in Storage.
--
-- begin_entry_delete hands the app the take's audio key, and the app removes the object before it
-- calls delete_entry. Nothing in SQL records that removal, so a cancel after it would send a
-- transcription the worker can never run: openAudioStream throws on the missing object, and the
-- take goes round recover_unsubmitted_transcriptions for about 3 h 20 min, holding a free-trial
-- in-flight place, before it fails. Here:
--   1. a parked take whose recording is still there is re-driven by the cancel, under
--      audio_object_key or, for a take older than that column, audio_path;
--   2. a parked take whose recording is gone is failed by the cancel instead, entry and job, with
--      the audio_missing code and its manifest copy, and nothing is sent;
--   3. the same when the withdrawal still stands at the cancel, so the later reinstatement finds
--      nothing to re-drive;
--   4. a parked take with no recording key at all (audio_object_key and audio_path both null) is
--      failed the same way rather than left transcribing;
--   5. the failed take's audio_path is cleared, as a take the worker fails for a missing upload
--      has none, so a Retry (reanalyze_entry) cannot send it back to transcription: it starts at
--      entry_pipeline, which fails a take with no transcript at once. audio_object_key stays: it is
--      the key the take was admitted under, which the replay guard and the tombstone match.
-- All names and text are synthetic.
begin;
select plan(20);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104200-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040c-alice@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104200-0000-0000-0000-0000000000a1', 'active', 0);

-- KP (e01): recording present under audio_object_key. LP (e02): legacy, audio_path only, present.
-- GP (e03): recording removed by the app. WP (e04): removed, cancelled under a standing withdrawal.
-- NK (e05): no recording key at all.
insert into public.entries (id, user_id, transcript, status, source, audio_object_key, audio_path, created_at)
values
  ('0a104200-0000-0000-0000-000000000e01', '0a104200-0000-0000-0000-0000000000a1', null, 'transcribing', 'take',
   '0a104200-0000-0000-0000-0000000000a1/take-kp.wav', '0a104200-0000-0000-0000-0000000000a1/take-kp.wav', now()),
  ('0a104200-0000-0000-0000-000000000e02', '0a104200-0000-0000-0000-0000000000a1', null, 'transcribing', 'take',
   null, '0a104200-0000-0000-0000-0000000000a1/take-lp.wav', now()),
  ('0a104200-0000-0000-0000-000000000e03', '0a104200-0000-0000-0000-0000000000a1', null, 'transcribing', 'take',
   '0a104200-0000-0000-0000-0000000000a1/take-gp.wav', '0a104200-0000-0000-0000-0000000000a1/take-gp.wav', now()),
  ('0a104200-0000-0000-0000-000000000e04', '0a104200-0000-0000-0000-0000000000a1', null, 'transcribing', 'take',
   '0a104200-0000-0000-0000-0000000000a1/take-wp.wav', '0a104200-0000-0000-0000-0000000000a1/take-wp.wav', now()),
  ('0a104200-0000-0000-0000-000000000e05', '0a104200-0000-0000-0000-0000000000a1', null, 'transcribing', 'take',
   null, null, now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status)
select id, user_id, 'transcribing', 'pending' from public.entries
 where user_id = '0a104200-0000-0000-0000-0000000000a1';
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a104200-0000-0000-0000-0000000000a1/take-kp.wav', '0a104200-0000-0000-0000-0000000000a1'),
       ('entry-audio', '0a104200-0000-0000-0000-0000000000a1/take-lp.wav', '0a104200-0000-0000-0000-0000000000a1'),
       ('entry-audio', '0a104200-0000-0000-0000-0000000000a1/take-gp.wav', '0a104200-0000-0000-0000-0000000000a1'),
       ('entry-audio', '0a104200-0000-0000-0000-0000000000a1/take-wp.wav', '0a104200-0000-0000-0000-0000000000a1');
insert into public.processing_withdrawals (user_id, app, scope, requested_by)
values ('0a104200-0000-0000-0000-0000000000a1', 'goodparts', 'collection', 'account_holder');

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.sent(p_entry uuid) returns integer language sql stable as $$
  select count(*)::int from pgmq.q_transcription where message ->> 'entry_id' = p_entry::text
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104200-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104200-0000-0000-0000-0000000000a1"}';

insert into _ans
select 'begin_' || right(id::text, 2), public.begin_entry_delete(id)
  from public.entries where user_id = '0a104200-0000-0000-0000-0000000000a1';
select is((select count(*)::int from _ans where step like 'begin_%' and r ->> 'outcome' = 'begun'), 5,
  'setup: all five parked takes begin a delete');
select is(pg_temp.ans('begin_02') ->> 'audio_object_key', '0a104200-0000-0000-0000-0000000000a1/take-lp.wav',
  'setup: a legacy take hands the app its audio_path');
reset role;

-- The app removes GP's and WP's recordings (the Storage API; the setting stands in for it here).
set local storage.allow_delete_query = 'true';
delete from storage.objects
 where bucket_id = 'entry-audio'
   and name in ('0a104200-0000-0000-0000-0000000000a1/take-gp.wav', '0a104200-0000-0000-0000-0000000000a1/take-wp.wav');

-- 3. WP is cancelled while the withdrawal still stands.
set local role authenticated;
insert into _ans values ('wp_cancel', public.cancel_entry_delete('0a104200-0000-0000-0000-000000000e04'));
select is(pg_temp.ans('wp_cancel') ->> 'outcome', 'cancelled', '3: the cancel answers cancelled');
select lives_ok($$ select public.reinstate_account_processing('collection') $$, '3 (setup): the withdrawal is reinstated');
reset role;
select is((select status::text || '/' || analysis_error_code from public.entries
            where id = '0a104200-0000-0000-0000-000000000e04'), 'failed/audio_missing',
  '3: a take whose recording is gone is failed by the cancel, though the withdrawal stood');
select is(pg_temp.sent('0a104200-0000-0000-0000-000000000e04'), 0,
  '3: and the reinstatement finds nothing to re-drive');

-- 1 and 2: cancels after the reinstatement.
set local role authenticated;
insert into _ans values ('kp_cancel', public.cancel_entry_delete('0a104200-0000-0000-0000-000000000e01'));
insert into _ans values ('lp_cancel', public.cancel_entry_delete('0a104200-0000-0000-0000-000000000e02'));
insert into _ans values ('gp_cancel', public.cancel_entry_delete('0a104200-0000-0000-0000-000000000e03'));
insert into _ans values ('nk_cancel', public.cancel_entry_delete('0a104200-0000-0000-0000-000000000e05'));
reset role;
select is(pg_temp.sent('0a104200-0000-0000-0000-000000000e01'), 1,
  '1: a parked take whose recording is still there is re-driven');
select is(pg_temp.sent('0a104200-0000-0000-0000-000000000e02'), 1,
  '1: so is a legacy take whose recording is at audio_path');
select is(pg_temp.ans('gp_cancel') ->> 'outcome', 'cancelled', '2: the cancel answers cancelled');
select is(pg_temp.sent('0a104200-0000-0000-0000-000000000e03'), 0,
  '2: a take whose recording is gone is not re-driven');
select is((select status::text || '|' || analysis_error_code || '|' || analysis_error || '|' || (deleting_at is null)::text
             from public.entries where id = '0a104200-0000-0000-0000-000000000e03'),
  'failed|audio_missing|We couldn''t find the recording for this entry, so it couldn''t be analysed.|true',
  '2: it is failed with audio_missing and the manifest copy, its stamp cleared');
select is((select status::text from public.pipeline_jobs where entry_id = '0a104200-0000-0000-0000-000000000e03'),
  'failed', '2: and its job with it');
select is((select string_agg(status::text, ',' order by id) from public.entries
            where id in ('0a104200-0000-0000-0000-000000000e01', '0a104200-0000-0000-0000-000000000e02')),
  'transcribing,transcribing', '1: the takes with a recording stay transcribing');

-- 4.
select is((select status::text || '/' || analysis_error_code from public.entries
            where id = '0a104200-0000-0000-0000-000000000e05'), 'failed/audio_missing',
  '4: a parked take with no recording key is failed by the cancel');
select is((select status::text from public.pipeline_jobs where entry_id = '0a104200-0000-0000-0000-000000000e05'),
  'failed', '4: and its job with it');
select is(pg_temp.sent('0a104200-0000-0000-0000-000000000e05'), 0, '4: and nothing is sent');

-- 5.
select is((select coalesce(audio_path, 'null') || '|' || coalesce(audio_object_key, 'null') from public.entries
            where id = '0a104200-0000-0000-0000-000000000e03'),
  'null|0a104200-0000-0000-0000-0000000000a1/take-gp.wav',
  '5: the take failed for its missing recording has no audio_path; it keeps the key it was admitted under');
set local role authenticated;
select lives_ok($$ select public.reanalyze_entry('0a104200-0000-0000-0000-000000000e03') $$,
  '5: Retry is allowed');
reset role;
select is(pg_temp.sent('0a104200-0000-0000-0000-000000000e03'), 0,
  '5: and does not send the take back to transcription');
select is((select status::text from public.entries where id = '0a104200-0000-0000-0000-000000000e03')
          || '/' || (select count(*)::text from pgmq.q_entry_pipeline
                      where message ->> 'entry_id' = '0a104200-0000-0000-0000-000000000e03'),
  'received/1', '5: it starts at entry_pipeline, as a take the worker failed for a missing upload does');

select * from finish();
rollback;
