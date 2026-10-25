-- GOO-596 PR2: public.record_entry_audio_route, the phone's report of how a take was transcribed.
--
-- Only the two app routes, only the caller's own entry, only while no route is recorded: the same
-- value again is a no-op, a different one is refused, and the upload route stays the server's.
-- Synthetic names and ids only.
begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a596000-0000-0000-0000-0000000002a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'route-a@test.dev', now(), now(), false),
       ('0a596000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'route-b@test.dev', now(), now(), false);

create function pg_temp.as_user(uid text) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated', 'app', 'goodparts')::text, true)
$$;
create function pg_temp.route(entry text) returns text language sql as $$
  select transcription_route from public.entries where id = entry::uuid
$$;

-- A spoken take, an uploaded take, and one being deleted.
insert into public.entries (id, user_id, transcript, status)
values ('0e596000-0000-0000-0000-0000000002a1', '0a596000-0000-0000-0000-0000000002a1',
        'a synthetic spoken entry', 'enriched');
insert into public.entries (id, user_id, status, audio_path, audio_object_key)
values ('0e596000-0000-0000-0000-0000000002a2', '0a596000-0000-0000-0000-0000000002a1', 'transcribing',
        '0a596000-0000-0000-0000-0000000002a1/take-2.wav', '0a596000-0000-0000-0000-0000000002a1/take-2.wav');
insert into public.entries (id, user_id, transcript, status, deleting_at)
values ('0e596000-0000-0000-0000-0000000002a3', '0a596000-0000-0000-0000-0000000002a1',
        'a synthetic entry being deleted', 'enriched', now());
-- An older upload, admitted before the route was recorded.
insert into public.entries (id, user_id, transcript, status, audio_object_key)
values ('0e596000-0000-0000-0000-0000000002a4', '0a596000-0000-0000-0000-0000000002a1',
        'a synthetic older upload', 'enriched', '0a596000-0000-0000-0000-0000000002a1/take-4.wav');
update public.entries set transcription_route = null where id = '0e596000-0000-0000-0000-0000000002a4';
-- A legacy upload, admitted before audio_object_key existed: only audio_path, and no route.
insert into public.entries (id, user_id, status, audio_path)
values ('0e596000-0000-0000-0000-0000000002af', '0a596000-0000-0000-0000-0000000002a1', 'transcribing',
        '0a596000-0000-0000-0000-0000000002a1/legacy-5.wav');

select pg_temp.as_user('0a596000-0000-0000-0000-0000000002a1');

-- ---- Recording ---------------------------------------------------------------------------------
select is(public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a1', 'device_whisper'),
  'recorded', 'the phone records the route of its own spoken take');
reset role;
select is(pg_temp.route('0e596000-0000-0000-0000-0000000002a1'), 'device_whisper', 'and the entry carries it');
select pg_temp.as_user('0a596000-0000-0000-0000-0000000002a1');
select is(public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a1', 'device_whisper'),
  'unchanged', 'the same route again is a no-op');

-- ---- Refusals ----------------------------------------------------------------------------------
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a1', 'assemblyai_eu_direct') $$,
  '22023', 'audio_route_conflict', 'a different route is refused once one is recorded');
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a2', 'device_whisper') $$,
  '22023', 'audio_route_conflict', 'an uploaded take keeps the route the server set');
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a4', 'assemblyai_eu_direct') $$,
  '22023', 'audio_route_conflict', 'an older upload with no route recorded is refused too');
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002af', 'device_whisper') $$,
  '22023', 'audio_route_conflict', 'a legacy upload with only audio_path is refused a phone route');
reset role;
select is(pg_temp.route('0e596000-0000-0000-0000-0000000002af'), null,
  'and it keeps no route, so entry_provenance still reads its upload');
select pg_temp.as_user('0a596000-0000-0000-0000-0000000002a1');
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a1', 'assemblyai_eu_upload') $$,
  '22023', 'invalid_audio_route', 'the upload route is not the phone''s to report');
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a1', null) $$,
  '22023', 'invalid_audio_route', 'a null route is refused');
select is(public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a3', 'device_whisper'),
  'deleting', 'an entry being deleted is left alone');
reset role;
select is(pg_temp.route('0e596000-0000-0000-0000-0000000002a3'), null, 'and nothing is written to it');

-- Another account's entry, and one that is not there, are not found.
select pg_temp.as_user('0a596000-0000-0000-0000-0000000002b1');
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002a2', 'device_whisper') $$,
  'P0002', 'entry_not_found', 'another account''s entry is not found');
select throws_ok(
  $$ select public.record_entry_audio_route('0e596000-0000-0000-0000-0000000002ff', 'device_whisper') $$,
  'P0002', 'entry_not_found', 'a missing entry is not found');
reset role;

-- ---- entry_provenance tells a spoken take from a typed one ------------------------------------
insert into public.entries (id, user_id, transcript, status, audio_duration)
values ('0e596000-0000-0000-0000-0000000002a5', '0a596000-0000-0000-0000-0000000002a1',
        'a synthetic spoken entry with no route', 'enriched', 12.5);
select pg_temp.as_user('0a596000-0000-0000-0000-0000000002a1');
select is(public.entry_provenance('0e596000-0000-0000-0000-0000000002a5') #> '{audio,spoken}', 'true'::jsonb,
  'a take with an audio duration reads as spoken');
select is(public.entry_provenance('0e596000-0000-0000-0000-0000000002a1') #> '{audio,spoken}', 'false'::jsonb,
  'an entry with no audio duration does not');
reset role;

-- ---- Who may call it ---------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.record_entry_audio_route(uuid,text)', 'execute')
          and not has_function_privilege('service_role', 'public.record_entry_audio_route(uuid,text)', 'execute')
          and has_function_privilege('authenticated', 'public.record_entry_audio_route(uuid,text)', 'execute'),
  'only authenticated may call record_entry_audio_route');

select * from finish();
rollback;
