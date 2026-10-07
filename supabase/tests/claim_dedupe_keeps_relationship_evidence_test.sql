-- claim_anonymous_data: when two of the anonymous account's own relationships fold onto the
-- same pair, the claim keeps the oldest and deletes the rest (GOO-661). The deleted edge's
-- evidence must move onto the kept one, not cascade away with it (GOO-981).
--
-- The dedupe runs before the re-own and before the endpoint repoint, so at the moment of the
-- delete the kept duplicate is still owned by the anonymous account and still points at the
-- unfolded anonymous part. A survivor lookup that searches only the destination account's
-- rows, by folded endpoints, cannot find it.
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a5555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon-evidence@test.dev', now(), now(), true),
  ('b6666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'target-evidence@test.dev', now(), now(), false);

-- Alpha and Beta both carry 'Critic' as an alias, so both fold onto the target's Critic.
insert into public.parts
  (id, user_id, name, canonical_name, role_category, frequency, name_aliases, created_at)
values
  ('c5000000-0000-0000-0000-00000000000a', 'a5555555-5555-5555-5555-555555555555',
   'Alpha', 'alpha', 'MANAGER', 1, array['Critic'], now() - interval '2 min'),
  ('c5000000-0000-0000-0000-00000000000b', 'a5555555-5555-5555-5555-555555555555',
   'Beta', 'beta', 'MANAGER', 1, array['Critic'], now() - interval '1 min'),
  ('c5000000-0000-0000-0000-00000000000c', 'a5555555-5555-5555-5555-555555555555',
   'Quiet One', 'quiet one', 'EXILE', 1, '{}', now()),
  ('c5000000-0000-0000-0000-0000000000b1', 'b6666666-6666-6666-6666-666666666666',
   'Critic', 'critic', 'MANAGER', 4, '{}', now());

-- Alpha -> Quiet One (older, kept) and Beta -> Quiet One (newer, deleted by the dedupe).
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength, created_at)
values
  ('e5000000-0000-0000-0000-00000000000a', 'a5555555-5555-5555-5555-555555555555',
   'c5000000-0000-0000-0000-00000000000a', 'c5000000-0000-0000-0000-00000000000c',
   'protective', 0.5, now() - interval '2 min'),
  ('e5000000-0000-0000-0000-00000000000b', 'a5555555-5555-5555-5555-555555555555',
   'c5000000-0000-0000-0000-00000000000b', 'c5000000-0000-0000-0000-00000000000c',
   'protective', 0.9, now());

insert into public.entries (id, user_id, transcript)
values
  ('f5000000-0000-0000-0000-000000000001', 'a5555555-5555-5555-5555-555555555555', 'entry one'),
  ('f5000000-0000-0000-0000-000000000002', 'a5555555-5555-5555-5555-555555555555', 'entry two');

-- The kept edge has entry one with no recorded type. The deleted edge has entry one too, typed,
-- so the overlap merges and the known type fills the unknown one (GOO-975), and entry two, which
-- exists only on the deleted edge.
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values
  ('e5000000-0000-0000-0000-00000000000a', 'f5000000-0000-0000-0000-000000000001',
   'a5555555-5555-5555-5555-555555555555', 'lived_take', null),
  ('e5000000-0000-0000-0000-00000000000b', 'f5000000-0000-0000-0000-000000000001',
   'a5555555-5555-5555-5555-555555555555', 'lived_take', 'protective'),
  ('e5000000-0000-0000-0000-00000000000b', 'f5000000-0000-0000-0000-000000000002',
   'a5555555-5555-5555-5555-555555555555', 'other_seed', 'protective');

set local role authenticated;
set local request.jwt.claims = '{"sub":"a5555555-5555-5555-5555-555555555555","role":"authenticated"}';
create temporary table _claim_evidence on commit drop as select public.create_merge_claim() as token;

set local request.jwt.claims = '{"sub":"b6666666-6666-6666-6666-666666666666","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim_evidence)) $$,
  'the claim with colliding incoming relationships completes');

reset role;

select is(
  (select array_agg(id order by id) from public.part_relationships
    where user_id = 'b6666666-6666-6666-6666-666666666666'),
  array['e5000000-0000-0000-0000-00000000000a'::uuid],
  'the oldest colliding relationship is the one kept');

select is(
  (select array_agg(entry_id order by entry_id) from public.part_relationship_evidence
    where relationship_id = 'e5000000-0000-0000-0000-00000000000a'),
  array['f5000000-0000-0000-0000-000000000001'::uuid, 'f5000000-0000-0000-0000-000000000002'::uuid],
  'evidence only the deleted duplicate held moves onto the kept relationship');

select is(
  (select source_kind from public.part_relationship_evidence
    where relationship_id = 'e5000000-0000-0000-0000-00000000000a'
      and entry_id = 'f5000000-0000-0000-0000-000000000002'),
  'other_seed', 'the moved evidence keeps its source kind');

select is(
  (select type from public.part_relationship_evidence
    where relationship_id = 'e5000000-0000-0000-0000-00000000000a'
      and entry_id = 'f5000000-0000-0000-0000-000000000002'),
  'protective', 'the moved evidence keeps its type');

select is(
  (select type from public.part_relationship_evidence
    where relationship_id = 'e5000000-0000-0000-0000-00000000000a'
      and entry_id = 'f5000000-0000-0000-0000-000000000001'),
  'protective', 'the deleted duplicate''s known type fills the kept row''s unknown one');

select is(
  (select count(*)::int from public.part_relationship_evidence
    where user_id <> 'b6666666-6666-6666-6666-666666666666'
      and entry_id in ('f5000000-0000-0000-0000-000000000001', 'f5000000-0000-0000-0000-000000000002')),
  0, 'all carried evidence belongs to the destination account');

select * from finish();
rollback;
