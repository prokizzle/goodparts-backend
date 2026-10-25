-- GOO-596 PR1: the stored facts behind an entry's provenance line, and public.entry_provenance.
--
-- The upload route and the hand-off time are the server's own facts, set by a trigger on entries.
-- The analysis region rides on llm_calls. entry_provenance re-reads them for the caller's own entry,
-- with whether entry-audio holds an object for it now; any other entry reads as not found, never as
-- removed. Synthetic names and ids only.
begin;
select plan(23);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a596000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'prov-a@test.dev', now(), now(), false),
       ('0a596000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'prov-b@test.dev', now(), now(), false);

create function pg_temp.as_user(uid text) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated', 'app', 'goodparts')::text, true)
$$;
create function pg_temp.prov(entry text, field text) returns jsonb language sql as $$
  select public.entry_provenance(entry::uuid) #> string_to_array(field, '.')
$$;

-- A typed entry, an uploaded take, and a take the phone transcribed itself.
insert into public.entries (id, user_id, transcript, status, source)
values ('0e596000-0000-0000-0000-0000000000a1', '0a596000-0000-0000-0000-0000000000a1',
        'a synthetic typed entry', 'enriched', 'take');
insert into public.entries (id, user_id, status, audio_path, audio_object_key)
values ('0e596000-0000-0000-0000-0000000000a2', '0a596000-0000-0000-0000-0000000000a1', 'transcribing',
        '0a596000-0000-0000-0000-0000000000a1/take-1.wav', '0a596000-0000-0000-0000-0000000000a1/take-1.wav');
insert into public.entries (id, user_id, transcript, status, transcription_route)
values ('0e596000-0000-0000-0000-0000000000a3', '0a596000-0000-0000-0000-0000000000a1',
        'a synthetic spoken entry', 'enriched', 'device_whisper');
-- Two legacy takes, admitted before audio_object_key existed: one that never finished, still at its
-- audio_path, and one the worker handed off, which cleared the path and left no key at all.
insert into public.entries (id, user_id, status, audio_path)
values ('0e596000-0000-0000-0000-0000000000a4', '0a596000-0000-0000-0000-0000000000a1', 'transcribing',
        '0a596000-0000-0000-0000-0000000000a1/legacy-1.wav');
insert into public.entries (id, user_id, transcript, status, transcript_provider_id)
values ('0e596000-0000-0000-0000-0000000000a5', '0a596000-0000-0000-0000-0000000000a1',
        'a synthetic legacy entry', 'enriched', 't-596-legacy');
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a596000-0000-0000-0000-0000000000a1/take-1.wav', '0a596000-0000-0000-0000-0000000000a1'),
       ('entry-audio', '0a596000-0000-0000-0000-0000000000a1/legacy-1.wav', '0a596000-0000-0000-0000-0000000000a1');

-- ---- The stored facts ----------------------------------------------------------------------------
select is((select transcription_route from public.entries where id = '0e596000-0000-0000-0000-0000000000a2'),
  'assemblyai_eu_upload', 'an entry admitted against an upload records the upload route');
select is((select transcription_route from public.entries where id = '0e596000-0000-0000-0000-0000000000a3'),
  'device_whisper', 'a route the phone reported is kept');
select is((select transcription_route from public.entries where id = '0e596000-0000-0000-0000-0000000000a1'),
  null, 'an entry with no audio records no route');
select throws_ok(
  $$ update public.entries set transcription_route = 'somewhere' where id = '0e596000-0000-0000-0000-0000000000a1' $$,
  '23514', null, 'an unknown route is refused');

-- The worker's hand-off write (recordTranscriptionSubmission).
update public.entries set audio_path = null, transcript_provider_id = 't-596'
 where id = '0e596000-0000-0000-0000-0000000000a2';
select ok((select audio_handed_off_at is not null from public.entries where id = '0e596000-0000-0000-0000-0000000000a2'),
  'the hand-off is timed when the worker records it');
update public.entries set status = 'enriched' where id = '0e596000-0000-0000-0000-0000000000a3';
select is((select audio_handed_off_at from public.entries where id = '0e596000-0000-0000-0000-0000000000a3'),
  null, 'no other write times a hand-off');

-- The analysis calls: Bedrock with its region, an older route without one.
insert into public.llm_calls (stage, model, provider, region, entry_id, user_id, latency_ms)
values ('analyze', 'deepseek.v3.2', 'bedrock', 'us-east-1', '0e596000-0000-0000-0000-0000000000a2', '0a596000-0000-0000-0000-0000000000a1', 10),
       ('cleanup', 'qwen.qwen3-next-80b-a3b', 'bedrock', 'us-east-1', '0e596000-0000-0000-0000-0000000000a2', '0a596000-0000-0000-0000-0000000000a1', 10),
       ('analyze', 'an-older-model', 'openrouter', null, '0e596000-0000-0000-0000-0000000000a3', '0a596000-0000-0000-0000-0000000000a1', 10);

-- ---- The read ------------------------------------------------------------------------------------
select pg_temp.as_user('0a596000-0000-0000-0000-0000000000a1');
select ok(
  (select pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'found') = 'true'
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'audio.route') = '"assemblyai_eu_upload"'
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'audio.uploaded') = 'true'
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'audio.in_flight') = 'false'
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'audio.handed_off_at') <> 'null'),
  'an uploaded take reads its route, its upload and its hand-off');
select is(pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'audio.in_bucket'), 'true'::jsonb,
  'and that entry-audio still holds its object, re-read now');
select is(pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'analysis'),
  '[{"provider": "bedrock", "region": "us-east-1"}]'::jsonb,
  'two calls to one provider and region read as one');
select is(pg_temp.prov('0e596000-0000-0000-0000-0000000000a3', 'analysis'),
  '[{"provider": "openrouter", "region": null}]'::jsonb,
  'an older route reads with no region: unknown, not guessed');
select ok(
  (select pg_temp.prov('0e596000-0000-0000-0000-0000000000a1', 'transcript') = '{"stored": true, "sealed": false}'::jsonb
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a1', 'audio.route') = 'null'
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a1', 'audio.uploaded') = 'false'
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a1', 'analysis') = '[]'::jsonb),
  'a typed entry: its transcript is stored, and nothing else is claimed');
select ok(
  (select pg_temp.prov('0e596000-0000-0000-0000-0000000000a4', 'audio.uploaded') = 'true'
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a4', 'audio.in_bucket') = 'true'),
  'a legacy take with only audio_path reads as uploaded, and is looked up by that path');
select ok(
  (select pg_temp.prov('0e596000-0000-0000-0000-0000000000a5', 'audio.in_bucket') = 'null'::jsonb
          and pg_temp.prov('0e596000-0000-0000-0000-0000000000a5', 'audio.handed_off_at') = 'null'::jsonb),
  'a legacy upload with no key left reads in_bucket as unknown, never as gone');
reset role;

-- The worker deletes the object: the re-read sees it gone.
set local storage.allow_delete_query = 'true';
delete from storage.objects where bucket_id = 'entry-audio' and name = '0a596000-0000-0000-0000-0000000000a1/take-1.wav';
select pg_temp.as_user('0a596000-0000-0000-0000-0000000000a1');
select is(pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'audio.in_bucket'), 'false'::jsonb,
  'once the object is gone, the re-read says so');
select is(pg_temp.prov('0e596000-0000-0000-0000-0000000000a2', 'audio.deleted_at'), 'null'::jsonb,
  'and the delete time stays unknown until the worker records it');
reset role;

-- A failed take a late webhook recovers, as completeTranscription writes it (failed to received,
-- same upload, provider id cleared): no re-admit, so its real times stay.
update public.entries set status = 'failed', audio_deleted_at = now()
 where id = '0e596000-0000-0000-0000-0000000000a2';
update public.entries
   set transcript = 'a synthetic late transcript', status = 'received', transcript_provider_id = null
 where id = '0e596000-0000-0000-0000-0000000000a2';
select ok((select audio_handed_off_at is not null and audio_deleted_at is not null
             from public.entries where id = '0e596000-0000-0000-0000-0000000000a2'),
  'a late recovery of the same upload keeps the hand-off and delete times');
update public.entries set transcript = null, transcript_provider_id = 't-596'
 where id = '0e596000-0000-0000-0000-0000000000a2';

-- A failed take re-admitted with a new upload: its old hand-off and delete times are cleared.
update public.entries set status = 'failed', audio_deleted_at = now()
 where id = '0e596000-0000-0000-0000-0000000000a2';
select ok((select audio_handed_off_at is not null and audio_deleted_at is not null
             from public.entries where id = '0e596000-0000-0000-0000-0000000000a2'),
  'a failed take keeps the times of the attempt that failed');
update public.entries
   set status = 'transcribing', audio_path = '0a596000-0000-0000-0000-0000000000a1/take-1b.wav',
       transcript_provider_id = null
 where id = '0e596000-0000-0000-0000-0000000000a2';
select ok((select audio_handed_off_at is null and audio_deleted_at is null
             from public.entries where id = '0e596000-0000-0000-0000-0000000000a2'),
  'a re-admit clears them, so no stale hand-off sits beside an in-flight take');
update public.entries set audio_deleted_at = now() where id = '0e596000-0000-0000-0000-0000000000a3';
update public.entries set status = 'transcribing' where id = '0e596000-0000-0000-0000-0000000000a3';
select ok((select audio_deleted_at is not null from public.entries where id = '0e596000-0000-0000-0000-0000000000a3'),
  'a status change that is not a re-admit leaves the times alone');

-- Another account's entry, and one that is not there, are not found: never "removed".
select pg_temp.as_user('0a596000-0000-0000-0000-0000000000b1');
select is(public.entry_provenance('0e596000-0000-0000-0000-0000000000a2') - 'checked_at',
  '{"entry_id": "0e596000-0000-0000-0000-0000000000a2", "found": false}'::jsonb,
  'another account''s entry reads as not found, with nothing about it');
select is(pg_temp.prov('0e596000-0000-0000-0000-0000000000ff', 'found'), 'false'::jsonb,
  'a missing entry reads as not found');
reset role;

-- ---- Who may call it -----------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.entry_provenance(uuid)', 'execute')
          and not has_function_privilege('service_role', 'public.entry_provenance(uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.entry_provenance(uuid)', 'execute'),
  'only authenticated may call entry_provenance');
select ok(not has_function_privilege('authenticated', 'private.entries_audio_provenance()', 'execute'),
  'no API role may call the trigger function');

select * from finish();
rollback;
