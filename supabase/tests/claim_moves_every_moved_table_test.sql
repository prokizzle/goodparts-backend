-- The claim re-owns the moved tables that no other claim test exercises (GOO-827 review).
--
-- claim_covers_every_account_fk_test.sql checks the re-own statements textually, so it cannot
-- tell a live statement from one in a branch that never runs. Most moved tables also have a
-- behavioural claim test (claim_carries_*_test.sql). These did not: insights, insight_entries,
-- meditation_sessions, reflections, prompts, rc_webhook_events and parts_knowledge_base. This file
-- puts one anonymous row in each, runs a real claim, and checks each row survived the anonymous
-- user's deletion under the destination uid.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8271000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon827m@test.dev', now(), now(), true),
  ('a8271000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest827m@test.dev', now(), now(), false);

insert into public.entries (id, user_id)
values ('e8271000-0000-0000-0000-000000000001', 'a8271000-0000-0000-0000-0000000000a1');

insert into public.insights (id, user_id, type, title, body)
values ('f8271000-0000-0000-0000-000000000001', 'a8271000-0000-0000-0000-0000000000a1',
        'pattern', 'a title', 'a body');

insert into public.insight_entries (insight_id, entry_id, user_id)
values ('f8271000-0000-0000-0000-000000000001', 'e8271000-0000-0000-0000-000000000001',
        'a8271000-0000-0000-0000-0000000000a1');

insert into public.meditation_sessions (id, user_id, lesson_id, duration_seconds, client_session_id)
values ('c8271000-0000-0000-0000-000000000001', 'a8271000-0000-0000-0000-0000000000a1',
        'lesson-1', 300, 'bo-sess-1');

insert into public.reflections (id, user_id, lesson_id)
values ('b8271000-0000-0000-0000-000000000001', 'a8271000-0000-0000-0000-0000000000a1', 'lesson-1');

insert into public.prompts (id, user_id, type, text)
values ('d8271000-0000-0000-0000-000000000001', 'a8271000-0000-0000-0000-0000000000a1',
        'reflect', 'what did you notice?');

insert into public.rc_webhook_events (id, user_id, type)
values ('evt-goo827', 'a8271000-0000-0000-0000-0000000000a1', 'INITIAL_PURCHASE');

insert into public.parts_knowledge_base (id, user_id, name)
values ('98271000-0000-0000-0000-000000000001', 'a8271000-0000-0000-0000-0000000000a1', 'the critic');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8271000-0000-0000-0000-0000000000a1","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;

set local "request.jwt.claims" = '{"sub":"a8271000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'the claim succeeds');

reset role;

select is(
  (select count(*)::int from auth.users where id = 'a8271000-0000-0000-0000-0000000000a1'),
  0, 'the anonymous account is deleted');

select is(
  (select user_id from public.insights where id = 'f8271000-0000-0000-0000-000000000001'),
  'a8271000-0000-0000-0000-0000000000d1'::uuid, 'an insight moves to the destination');

select is(
  (select user_id from public.insight_entries
    where insight_id = 'f8271000-0000-0000-0000-000000000001'
      and entry_id = 'e8271000-0000-0000-0000-000000000001'),
  'a8271000-0000-0000-0000-0000000000d1'::uuid, 'an insight''s entry link moves to the destination');

select is(
  (select user_id from public.meditation_sessions where id = 'c8271000-0000-0000-0000-000000000001'),
  'a8271000-0000-0000-0000-0000000000d1'::uuid, 'a BecomingOne session moves to the destination');

select is(
  (select user_id from public.reflections where id = 'b8271000-0000-0000-0000-000000000001'),
  'a8271000-0000-0000-0000-0000000000d1'::uuid, 'a BecomingOne reflection moves to the destination');

select is(
  (select user_id from public.prompts where id = 'd8271000-0000-0000-0000-000000000001'),
  'a8271000-0000-0000-0000-0000000000d1'::uuid, 'a prompt moves to the destination');

select is(
  (select user_id from public.rc_webhook_events where id = 'evt-goo827'),
  'a8271000-0000-0000-0000-0000000000d1'::uuid, 'a RevenueCat webhook event moves to the destination');

select is(
  (select user_id from public.parts_knowledge_base where id = '98271000-0000-0000-0000-000000000001'),
  'a8271000-0000-0000-0000-0000000000d1'::uuid, 'a knowledge-base part moves to the destination');

select * from finish();
rollback;
