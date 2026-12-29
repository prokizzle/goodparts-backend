-- no client writes App B practice data to the server.
--
-- Since moving practice data on-device, App B keeps reflections and session history on the phone, and going anonymous-only made it
-- anonymous-only. The server tables stay for what already sits in them: the owner can still read
-- them (export, counts) and delete them ("Delete my data", claim, retention), but an App B token
-- can neither insert nor update a row, and neither table is published for Realtime any more.
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('5a138000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'meditation-listener@test.dev', now(), now());

-- Rows written before the revoke, by the server.
insert into public.meditation_reflections (id, user_id, lesson_id, body)
values ('5a138000-0000-0000-0000-0000000000b1', '5a138000-0000-0000-0000-0000000000a1', 'm1', 'kept'),
       ('5a138000-0000-0000-0000-0000000000b2', '5a138000-0000-0000-0000-0000000000a1', 'm1', 'to delete');
insert into public.meditation_meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('5a138000-0000-0000-0000-0000000000a1', 'm1', 600, 'cs-138-1'),
       ('5a138000-0000-0000-0000-0000000000a1', 'm1', 300, 'cs-138-2');

-- An App B token, as the app's anonymous session mints it.
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"5a138000-0000-0000-0000-0000000000a1","role":"authenticated","app":"meditation"}';

select throws_ok(
  $$ insert into public.meditation_reflections (lesson_id, body, moods) values ('m1', 'new', '{calm}') $$,
  '42501', null, 'an App B token cannot insert a reflection');
select throws_ok(
  $$ update public.meditation_reflections set body = 'edited' where lesson_id = 'm1' $$,
  '42501', null, 'an App B token cannot update a reflection');
select throws_ok(
  $$ insert into public.meditation_meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('m1', 60, 'cs-138-new') on conflict (user_id, client_session_id) do nothing $$,
  '42501', null, 'an App B token cannot insert a session, not even as an idempotent upsert');
select throws_ok(
  $$ update public.meditation_meditation_sessions set duration_seconds = 1 where client_session_id = 'cs-138-1' $$,
  '42501', null, 'an App B token cannot update a session');

select is((select count(*)::int from public.meditation_reflections), 2,
  'the owner still reads their reflections (export, counts)');
select is((select count(*)::int from public.meditation_meditation_sessions), 2,
  'the owner still reads their sessions');
select lives_ok(
  $$ delete from public.meditation_reflections where id = '5a138000-0000-0000-0000-0000000000b2' $$,
  'the owner still deletes a reflection');
select lives_ok(
  $$ delete from public.meditation_meditation_sessions where client_session_id = 'cs-138-2' $$,
  'the owner still deletes a session');
reset role;

select is(
  (select body from public.meditation_reflections where id = '5a138000-0000-0000-0000-0000000000b1'), 'kept',
  'no update landed');
select is(
  (select count(*)::int from public.meditation_reflections
    where user_id = '5a138000-0000-0000-0000-0000000000a1'), 1,
  'and only the delete took effect');

select ok(
  not exists (
    select 1 from information_schema.role_column_grants
     where table_schema = 'public'
       and table_name in ('meditation_reflections', 'meditation_meditation_sessions')
       and grantee in ('anon', 'authenticated', 'PUBLIC')
       and privilege_type in ('INSERT', 'UPDATE')),
  'no client role holds a column INSERT or UPDATE grant on either table');
select is(
  (select count(*)::int from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public'
      and tablename in ('meditation_reflections', 'meditation_meditation_sessions')),
  0, 'neither table is published for Realtime: nothing writes them, so no change can fire');

select * from finish();
rollback;
