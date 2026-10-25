-- BecomingOne RLS + column-lock guarantees (pgTAP).
-- Run with: supabase test db
--
-- goodparts-eg0 (…_becomingone_practice_writes_revoked.sql): clients no longer write reflections or
-- meditation_sessions, so every client write here is refused; the session row is seeded by the
-- server. becomingone_practice_writes_revoked_test.sql holds the revoke itself.
begin;
select plan(14);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@bo.dev', now(), now()),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@bo.dev', now(), now());

insert into public.meditations (id, title) values ('m1', 'Meditation One');
insert into public.reflections (user_id, lesson_id, body) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'm1', 'alice reflection'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'm1', 'bob reflection');
insert into public.meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'm1', 600, 'cs-1');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';

select is(
  (select count(*)::int from public.reflections),
  1, 'alice sees only her own reflection (RLS isolation)');

select is(
  (select count(*)::int from public.reflections where body = 'bob reflection'),
  0, 'alice cannot see bob''s reflection');

select is(
  (select count(*)::int from public.meditations),
  1, 'alice can read shared content (meditations)');

set local role anon;
select throws_ok(
  $$ select count(*) from public.meditations $$,
  '42501', null,
  'anon cannot read BecomingOne content');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';

select throws_ok(
  $$ insert into public.reflections (lesson_id, body, moods) values ('m1', 'new', '{calm}') $$,
  '42501', null,
  'alice cannot insert a reflection: practice data stays on the phone (goodparts-eg0)');

select throws_ok(
  $$ insert into public.reflections (lesson_id, body, created_at)
     values ('m1', 'backdated', '2000-01-01T00:00:00Z') $$,
  '42501', null,
  'alice CANNOT override reflection created_at on insert');

select throws_ok(
  $$ insert into public.reflections (user_id, lesson_id, body) values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'm1', 'forged') $$,
  '42501', null,
  'alice CANNOT insert a reflection owned by bob (RLS WITH CHECK)');

select throws_ok(
  $$ insert into public.meditations (id, title) values ('m2', 'forged content') $$,
  '42501', null,
  'alice CANNOT write shared content (no INSERT grant)');

select throws_ok(
  $$ update public.reflections set created_at = now() where lesson_id = 'm1' $$,
  '42501', null,
  'alice CANNOT mutate created_at (column locked)');

select throws_ok(
  $$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id, created_at)
     values ('m1', 600, 'cs-backdated', '2000-01-01T00:00:00Z') $$,
  '42501', null,
  'alice CANNOT override meditation session created_at on insert');

select throws_ok(
  $$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('m1', 600, 'cs-2') $$,
  '42501', null,
  'alice cannot insert a session (goodparts-eg0)');
select throws_ok(
  $$ update public.meditation_sessions set client_session_id = 'cs-renamed'
     where client_session_id = 'cs-1' $$,
  '42501', null,
  'alice CANNOT mutate client_session_id (idempotency key locked)');
select throws_ok(
  $$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('m1', 600, 'cs-1') on conflict (user_id, client_session_id) do nothing $$,
  '42501', null,
  'an old build''s idempotent finish-callback upsert is refused too');
select is(
  (select count(*)::int from public.meditation_sessions where client_session_id = 'cs-1'),
  1, 'alice still reads the session the server holds for her');

select * from finish();
rollback;
