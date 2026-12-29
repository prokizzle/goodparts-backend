-- The account claim carries App B history across (GOO-827).
--
-- meditation_reflections and meditation_meditation_sessions (20260913000002) both cascade from
-- auth.users. Before GOO-827 claim_anonymous_data re-owned the BecomingOne tables they copy
-- (reflections, meditation_sessions) but not these two, so the delete of the anonymous user at
-- the end of a claim erased that user's App B journal and practice log. This file guarantees:
--   * both tables' rows move to the destination and survive the anonymous user's deletion;
--   * a session both accounts logged under the same client_session_id (the client's idempotency
--     key: it upserts on (user_id, client_session_id) with ignoreDuplicates, so the same
--     persisted session can land under both uids) does not abort the claim on the unique key.
--     The destination's row stands, as the client's first-write-wins upsert would have it, and
--     the anonymous copy is dropped;
--   * the destination's own rows are untouched.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8270000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon827@test.dev', now(), now(), true),
  ('a8270000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest827@test.dev', now(), now(), false);

insert into public.meditation_reflections (id, user_id, lesson_id, body, moods)
values
  ('b8270000-0000-0000-0000-0000000aa001', 'a8270000-0000-0000-0000-0000000000a1',
   'lesson-1', 'noticed the breath', array['calm']),
  ('b8270000-0000-0000-0000-0000000aa002', 'a8270000-0000-0000-0000-0000000000a1',
   'lesson-2', 'restless today', '{}'),
  ('b8270000-0000-0000-0000-0000000dd001', 'a8270000-0000-0000-0000-0000000000d1',
   'lesson-1', 'destination''s own', '{}');

insert into public.meditation_meditation_sessions
  (id, user_id, lesson_id, duration_seconds, completed, client_session_id)
values
  -- Only the anonymous account has this one: it moves.
  ('c8270000-0000-0000-0000-0000000aa001', 'a8270000-0000-0000-0000-0000000000a1',
   'lesson-1', 600, true, 'sess-anon-only'),
  -- Both accounts logged the same session: the destination's row stands.
  ('c8270000-0000-0000-0000-0000000aa002', 'a8270000-0000-0000-0000-0000000000a1',
   'lesson-2', 300, false, 'sess-shared'),
  ('c8270000-0000-0000-0000-0000000dd002', 'a8270000-0000-0000-0000-0000000000d1',
   'lesson-2', 420, true, 'sess-shared');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8270000-0000-0000-0000-0000000000a1","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;

set local "request.jwt.claims" = '{"sub":"a8270000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'a claim succeeds when both accounts logged the same App B session');

reset role;

select is(
  (select count(*)::int from auth.users where id = 'a8270000-0000-0000-0000-0000000000a1'),
  0, 'the anonymous account is deleted');

select set_eq(
  $$ select id from public.meditation_reflections where user_id = 'a8270000-0000-0000-0000-0000000000d1' $$,
  $$ values ('b8270000-0000-0000-0000-0000000aa001'::uuid),
            ('b8270000-0000-0000-0000-0000000aa002'::uuid),
            ('b8270000-0000-0000-0000-0000000dd001'::uuid) $$,
  'every App B reflection now belongs to the destination and survived the deletion');

select is(
  (select body from public.meditation_reflections where id = 'b8270000-0000-0000-0000-0000000aa001'),
  'noticed the breath', 'a moved reflection keeps its body');

select is(
  (select count(*)::int from public.meditation_reflections where user_id = 'a8270000-0000-0000-0000-0000000000a1'),
  0, 'no App B reflection is left on the anonymous uid');

select set_eq(
  $$ select id from public.meditation_meditation_sessions where user_id = 'a8270000-0000-0000-0000-0000000000d1' $$,
  $$ values ('c8270000-0000-0000-0000-0000000aa001'::uuid),
            ('c8270000-0000-0000-0000-0000000dd002'::uuid) $$,
  'the anonymous-only session moved; the shared session is one row, the destination''s');

select is(
  (select duration_seconds from public.meditation_meditation_sessions
    where user_id = 'a8270000-0000-0000-0000-0000000000d1' and client_session_id = 'sess-shared'),
  420, 'the destination''s copy of a shared session wins');

select is(
  (select duration_seconds from public.meditation_meditation_sessions where id = 'c8270000-0000-0000-0000-0000000aa001'),
  600, 'a moved session keeps its duration');

select is(
  (select count(*)::int from public.meditation_meditation_sessions where user_id = 'a8270000-0000-0000-0000-0000000000a1'),
  0, 'no App B session is left on the anonymous uid');

select * from finish();
rollback;
