-- claim_anonymous_data keeps a merge snapshot's Visits, so an undo after sign-in gives the
-- secondary part its Visits back (GOO-1135).
--
-- merge_parts records the secondary's Visit ids under the snapshot's 'visits' key, and
-- undo_merge points exactly those Visits back at the recreated secondary. The claim rebuilt
-- each snapshot it re-owned from four named keys and dropped every other one, so a merge made
-- before signing in, undone after, left the secondary's Visits on the survivor.
--
-- The hard case is the fold: the merge's primary shares a canonical name with a part the
-- account already has, so the claim folds it into that part and moves its Visits there. The
-- undo then has to find them on the account's part. Synthetic names throughout.
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1135000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon1135@test.dev', now(), now(), true),
  ('b1135000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'owner1135@test.dev', now(), now(), false);

-- The anonymous Critic folds into the account's Critic at claim; the Judge is merged into it.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
values
  ('c1135000-0000-0000-0000-00000000000a', 'a1135000-0000-0000-0000-000000000001',
   'Critic', 'critic', 'MANAGER', 2),
  ('c1135000-0000-0000-0000-00000000000b', 'a1135000-0000-0000-0000-000000000001',
   'Judge', 'judge', 'MANAGER', 1),
  ('c1135000-0000-0000-0000-0000000000b1', 'b1135000-0000-0000-0000-000000000002',
   'Critic', 'critic', 'MANAGER', 7);

-- Two Visits with the Judge, one with the anonymous Critic.
insert into public.part_visits (id, user_id, kind, part_id, prompt_id, started_at, completed_at)
values
  ('d1135000-0000-0000-0000-0000000000b1', 'a1135000-0000-0000-0000-000000000001', 'part',
   'c1135000-0000-0000-0000-00000000000b', 'unblend-manager-feel', now() - interval '2 hours', now() - interval '119 minutes'),
  ('d1135000-0000-0000-0000-0000000000b2', 'a1135000-0000-0000-0000-000000000001', 'part',
   'c1135000-0000-0000-0000-00000000000b', 'unblend-manager-feel', now() - interval '1 hour', now() - interval '59 minutes'),
  ('d1135000-0000-0000-0000-0000000000a1', 'a1135000-0000-0000-0000-000000000001', 'part',
   'c1135000-0000-0000-0000-00000000000a', 'unblend-manager-feel', now() - interval '3 hours', now() - interval '179 minutes');

set local role authenticated;
set local request.jwt.claims = '{"sub":"a1135000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_parts('c1135000-0000-0000-0000-00000000000a',
                               'c1135000-0000-0000-0000-00000000000b') $$,
  'the anonymous session merges the Judge into the Critic');

create temporary table _claim on commit drop as select public.create_merge_claim() as token;

set local request.jwt.claims = '{"sub":"b1135000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'the account claims the anonymous data, folding the Critic into its own');

reset role;
select is(
  (select jsonb_array_length(snapshot->'visits') from public.part_merge_history
    where user_id = 'b1135000-0000-0000-0000-000000000002'),
  2, 'the re-owned snapshot still lists the Judge''s two Visits');

select is(
  (select count(*)::int from public.part_visits
    where part_id = 'c1135000-0000-0000-0000-0000000000b1'),
  3, 'before the undo, all three Visits sit on the account''s Critic');

create temporary table _merge on commit drop as
  select id from public.part_merge_history
   where user_id = 'b1135000-0000-0000-0000-000000000002' limit 1;
grant select on _merge to authenticated;

set local role authenticated;
set local request.jwt.claims = '{"sub":"b1135000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.undo_merge((select id from _merge)) $$,
  'the merge made before signing in is undone after');

reset role;
select set_eq(
  $$ select id from public.part_visits where part_id = 'c1135000-0000-0000-0000-00000000000b' $$,
  $$ values ('d1135000-0000-0000-0000-0000000000b1'::uuid), ('d1135000-0000-0000-0000-0000000000b2'::uuid) $$,
  'the undo gives the recreated Judge its two Visits back');

select set_eq(
  $$ select id from public.part_visits where part_id = 'c1135000-0000-0000-0000-0000000000b1' $$,
  $$ values ('d1135000-0000-0000-0000-0000000000a1'::uuid) $$,
  'the Critic''s own Visit stays on the account''s Critic');

select * from finish();
rollback;
