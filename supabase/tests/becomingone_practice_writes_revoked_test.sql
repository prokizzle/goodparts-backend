-- goodparts-eg0: no client writes BecomingOne practice data to the server (the twin of App B's practice-writes revoke).
--
-- Since the anonymous-only change BecomingOne keeps reflections and session history on the phone and is
-- anonymous-only. The server tables stay for anything a build could have written: the owner can
-- still read them (export, counts) and delete them ("Delete my data", claim, retention), but a
-- BecomingOne token can neither insert nor update a row, and neither table is published for
-- Realtime any more. Synthetic names and ids only (GOO-943).
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('b0e90000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit-eg0-listener@test.dev', now(), now());

-- Rows written before the revoke, by the server.
insert into public.reflections (id, user_id, lesson_id, body)
values ('b0e90000-0000-0000-0000-0000000000b1', 'b0e90000-0000-0000-0000-0000000000a1', 'm1', 'kept'),
       ('b0e90000-0000-0000-0000-0000000000b2', 'b0e90000-0000-0000-0000-0000000000a1', 'm1', 'to delete');
insert into public.meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('b0e90000-0000-0000-0000-0000000000a1', 'm1', 600, 'cs-eg0-1'),
       ('b0e90000-0000-0000-0000-0000000000a1', 'm1', 300, 'cs-eg0-2');

-- A BecomingOne token, as the app's anonymous session mints it.
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"b0e90000-0000-0000-0000-0000000000a1","role":"authenticated","app":"becomingone"}';

select throws_ok(
  $$ insert into public.reflections (lesson_id, body, moods) values ('m1', 'new', '{calm}') $$,
  '42501', null, 'a BecomingOne token cannot insert a reflection');
select throws_ok(
  $$ update public.reflections set body = 'edited' where lesson_id = 'm1' $$,
  '42501', null, 'a BecomingOne token cannot update a reflection');
select throws_ok(
  $$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('m1', 60, 'cs-eg0-new') on conflict (user_id, client_session_id) do nothing $$,
  '42501', null, 'a BecomingOne token cannot insert a session, not even as an idempotent upsert');
select throws_ok(
  $$ update public.meditation_sessions set duration_seconds = 1 where client_session_id = 'cs-eg0-1' $$,
  '42501', null, 'a BecomingOne token cannot update a session');

select is((select count(*)::int from public.reflections), 2,
  'the owner still reads their reflections (export, counts)');
select is((select count(*)::int from public.meditation_sessions), 2,
  'the owner still reads their sessions');
select lives_ok(
  $$ delete from public.reflections where id = 'b0e90000-0000-0000-0000-0000000000b2' $$,
  'the owner still deletes a reflection');
select lives_ok(
  $$ delete from public.meditation_sessions where client_session_id = 'cs-eg0-2' $$,
  'the owner still deletes a session');
reset role;

select is(
  (select body from public.reflections where id = 'b0e90000-0000-0000-0000-0000000000b1'), 'kept',
  'no update landed');
select is(
  (select count(*)::int from public.reflections
    where user_id = 'b0e90000-0000-0000-0000-0000000000a1'), 1,
  'and only the delete took effect');

select ok(
  not exists (
    select 1 from information_schema.role_column_grants
     where table_schema = 'public'
       and table_name in ('reflections', 'meditation_sessions')
       and grantee in ('anon', 'authenticated', 'PUBLIC')
       and privilege_type in ('INSERT', 'UPDATE')),
  'no client role holds a column INSERT or UPDATE grant on either table');
select is(
  (select count(*)::int from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public'
      and tablename in ('reflections', 'meditation_sessions')),
  0, 'neither table is published for Realtime: nothing writes them, so no change can fire');

select * from finish();
rollback;
