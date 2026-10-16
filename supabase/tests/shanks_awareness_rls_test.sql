-- Shanks Awareness Training RLS + column-lock guarantees (pgTAP).
-- Run with: supabase test db
--
-- SAT-138 (…_shanks_practice_writes_revoked.sql): clients no longer write shanks_reflections or
-- shanks_meditation_sessions, so every client write here is refused; the session rows are seeded
-- by the server. shanks_practice_writes_revoked_test.sql holds the revoke itself.
begin;
select plan(18);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@bo.dev', now(), now()),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@bo.dev', now(), now());

-- Published: since SAT-126 a row written without a status is a draft, which listeners do not read.
insert into public.shanks_meditations (id, title, status) values ('m1', 'Meditation One', 'published');
insert into public.shanks_reflections (user_id, lesson_id, body) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'm1', 'alice reflection'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'm1', 'bob reflection');
insert into public.shanks_meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'm1', 600, 'cs-1');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';

select is(
  (select count(*)::int from public.shanks_reflections),
  1, 'alice sees only her own reflection (RLS isolation)');

select is(
  (select count(*)::int from public.shanks_reflections where body = 'bob reflection'),
  0, 'alice cannot see bob''s reflection');

select is(
  (select count(*)::int from public.shanks_meditations),
  1, 'alice can read published shared content (shanks_meditations)');

set local role anon;
select throws_ok(
  $$ select count(*) from public.shanks_meditations $$,
  '42501', null,
  'anon cannot read Shanks Awareness Training content');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';

select throws_ok(
  $$ insert into public.shanks_reflections (lesson_id, body, moods) values ('m1', 'new', '{calm}') $$,
  '42501', null,
  'alice cannot insert a reflection: practice data stays on the phone (SAT-138)');

select throws_ok(
  $$ insert into public.shanks_reflections (lesson_id, body, created_at)
     values ('m1', 'backdated', '2000-01-01T00:00:00Z') $$,
  '42501', null,
  'alice CANNOT override reflection created_at on insert');

select throws_ok(
  $$ insert into public.shanks_reflections (user_id, lesson_id, body) values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'm1', 'forged') $$,
  '42501', null,
  'alice CANNOT insert a reflection owned by bob (RLS WITH CHECK)');

select throws_ok(
  $$ insert into public.shanks_meditations (id, title) values ('m2', 'forged content') $$,
  '42501', null,
  'alice CANNOT write shared content (no INSERT grant)');

select throws_ok(
  $$ update public.shanks_reflections set created_at = now() where lesson_id = 'm1' $$,
  '42501', null,
  'alice CANNOT mutate created_at (column locked)');

select throws_ok(
  $$ insert into public.shanks_meditation_sessions (lesson_id, duration_seconds, client_session_id, created_at)
     values ('m1', 600, 'cs-backdated', '2000-01-01T00:00:00Z') $$,
  '42501', null,
  'alice CANNOT override meditation session created_at on insert');

select throws_ok(
  $$ insert into public.shanks_meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('m1', 600, 'cs-2') $$,
  '42501', null,
  'alice cannot insert a session (SAT-138)');
select throws_ok(
  $$ update public.shanks_meditation_sessions set client_session_id = 'cs-renamed'
     where client_session_id = 'cs-1' $$,
  '42501', null,
  'alice CANNOT mutate client_session_id (idempotency key locked)');
select throws_ok(
  $$ insert into public.shanks_meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('m1', 600, 'cs-1') on conflict (user_id, client_session_id) do nothing $$,
  '42501', null,
  'an old build''s idempotent finish-callback upsert is refused too');
select is(
  (select count(*)::int from public.shanks_meditation_sessions where client_session_id = 'cs-1'),
  1, 'alice still reads the session the server holds for her');

select is((select count(*)::int from public.meditations where id = 'm1'), 0,
  'a Shanks content insert never populates the legacy catalog');
select is((select count(*)::int from public.reflections where lesson_id = 'm1'), 0,
  'a Shanks reflection never populates the legacy history');
select throws_ok($$ update public.shanks_meditation_sessions set user_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' $$,
  '42501', null, 'session owner cannot be changed');
select is((select count(*)::int from pg_publication_tables where pubname = 'supabase_realtime'
  and tablename in ('shanks_reflections', 'shanks_meditation_sessions')), 0,
  'neither Shanks history table is published for Realtime since SAT-138');
select * from finish();
rollback;
