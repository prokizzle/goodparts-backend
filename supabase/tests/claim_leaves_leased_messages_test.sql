-- The account claim leaves a queue message a worker has already leased to that worker (GOO-748,
-- 20260925000002).
--
-- claim_anonymous_data moves the anonymous account's queued work by deleting and re-sending each
-- message. A DELETE ignores the visibility timeout, so it used to take messages pgmq.read had
-- already handed out. The worker holding one hands it over itself (handOffMessage archives its
-- msg_id and sends the replacement in one transaction), and with the claim acting on the same
-- message the handoff found nothing to archive while the claim's replacement, at the old
-- generation, was refused. Now the entry queues move only unleased messages. seed_prompts still
-- takes a leased message, because the seed drain has no handoff.
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a7480000-0000-0000-0000-000000007480', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon748@test.dev', now(), now(), true),
  ('d7480000-0000-0000-0000-000000007489', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest748@test.dev', now(), now(), false);

insert into public.entries (id, user_id, status, transcript)
values
  ('a748000e-0000-0000-0000-000000000001', 'a7480000-0000-0000-0000-000000007480', 'analyzing', 'A take being processed.'),
  ('a748000e-0000-0000-0000-000000000002', 'a7480000-0000-0000-0000-000000007480', 'received', 'A take still queued.');

-- Only this test's messages matter; other tests leave nothing behind (each rolls back).
create temp table leased_entry on commit drop as
  select pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', 'a748000e-0000-0000-0000-000000000001',
                       'user_id', 'a7480000-0000-0000-0000-000000007480', 'generation', 1)) as msg_id;
-- A worker takes it: pgmq.read leases it for 30 seconds.
create temp table read_entry on commit drop as
  select msg_id from pgmq.read('entry_pipeline', 30, 1);
select is((select msg_id from read_entry), (select msg_id from leased_entry),
  'a worker has leased the first entry message');

create temp table queued_entry on commit drop as
  select pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', 'a748000e-0000-0000-0000-000000000002',
                       'user_id', 'a7480000-0000-0000-0000-000000007480', 'generation', 0)) as msg_id;

-- The same rule on the other two entry queues: one leased message and one queued message each.
create temp table leased_post on commit drop as
  select pgmq.send('post_enrichment',
    jsonb_build_object('entry_id', 'a748000e-0000-0000-0000-000000000001',
                       'user_id', 'a7480000-0000-0000-0000-000000007480', 'generation', 1)) as msg_id;
create temp table read_post on commit drop as
  select msg_id from pgmq.read('post_enrichment', 30, 1);
create temp table queued_post on commit drop as
  select pgmq.send('post_enrichment',
    jsonb_build_object('entry_id', 'a748000e-0000-0000-0000-000000000002',
                       'user_id', 'a7480000-0000-0000-0000-000000007480', 'generation', 0)) as msg_id;

create temp table leased_audio on commit drop as
  select pgmq.send('transcription',
    jsonb_build_object('entry_id', 'a748000e-0000-0000-0000-000000000001',
                       'user_id', 'a7480000-0000-0000-0000-000000007480', 'generation', 1)) as msg_id;
create temp table read_audio on commit drop as
  select msg_id from pgmq.read('transcription', 30, 1);
create temp table queued_audio on commit drop as
  select pgmq.send('transcription',
    jsonb_build_object('entry_id', 'a748000e-0000-0000-0000-000000000002',
                       'user_id', 'a7480000-0000-0000-0000-000000007480', 'generation', 0)) as msg_id;

create temp table leased_seed on commit drop as
  select pgmq.send('seed_prompts',
    jsonb_build_object('user_id', 'a7480000-0000-0000-0000-000000007480', 'focus', 'rest')) as msg_id;
create temp table read_seed on commit drop as
  select msg_id from pgmq.read('seed_prompts', 30, 1);

insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c7480000-0000-0000-0000-00000000c748', 'a7480000-0000-0000-0000-000000007480', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7480000-0000-0000-0000-000000007489","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('c7480000-0000-0000-0000-00000000c748') $$,
  'the destination redeems the claim');
set local role postgres;

-- ---- The leased entry message is left to the worker's own handoff ----
select is(
  (select public.pgmq_payload(message)->>'user_id' from pgmq.q_entry_pipeline
    where msg_id = (select msg_id from leased_entry)),
  'a7480000-0000-0000-0000-000000007480',
  'the leased message is untouched, so the worker holding it can still archive it and hand it over');
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where public.pgmq_payload(message)->>'entry_id' = 'a748000e-0000-0000-0000-000000000001'),
  1,
  'and the claim sent no second copy of it for the worker''s generation check to refuse');

-- ---- An unleased entry message still moves to the destination ----
select ok(
  not exists (select 1 from pgmq.q_entry_pipeline where msg_id = (select msg_id from queued_entry)),
  'the queued, unleased message is taken');
select is(
  (select public.pgmq_payload(message)->>'user_id' from pgmq.q_entry_pipeline
    where public.pgmq_payload(message)->>'entry_id' = 'a748000e-0000-0000-0000-000000000002'),
  'd7480000-0000-0000-0000-000000007489',
  'and re-sent under the destination');

-- ---- post_enrichment and transcription follow the same rule ----
select is(
  (select public.pgmq_payload(message)->>'user_id' from pgmq.q_post_enrichment
    where msg_id = (select msg_id from leased_post)),
  'a7480000-0000-0000-0000-000000007480',
  'a leased post-enrichment message is left to its worker');
select is(
  (select public.pgmq_payload(message)->>'user_id' from pgmq.q_post_enrichment
    where public.pgmq_payload(message)->>'entry_id' = 'a748000e-0000-0000-0000-000000000002'),
  'd7480000-0000-0000-0000-000000007489',
  'a queued post-enrichment message moves to the destination');
select is(
  (select public.pgmq_payload(message)->>'user_id' from pgmq.q_transcription
    where msg_id = (select msg_id from leased_audio)),
  'a7480000-0000-0000-0000-000000007480',
  'a leased transcription message is left to its worker, so the take is not submitted twice');
select is(
  (select public.pgmq_payload(message)->>'user_id' from pgmq.q_transcription
    where public.pgmq_payload(message)->>'entry_id' = 'a748000e-0000-0000-0000-000000000002'),
  'd7480000-0000-0000-0000-000000007489',
  'a queued transcription message moves to the destination');

-- ---- A leased seed is still replaced: the seed drain has no handoff ----
select is(
  (select array_agg(public.pgmq_payload(message)->>'user_id') from pgmq.q_seed_prompts),
  array['d7480000-0000-0000-0000-000000007489'],
  'the leased seed is replaced by one for the destination, so the destination is still seeded');

select * from finish();
rollback;
