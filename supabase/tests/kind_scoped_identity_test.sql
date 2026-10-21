-- Kind-scoped identity (GOO-460): the widened UNIQUE(user_id, canonical_name,
-- kind), same-name coexistence across kinds, the kind-scoped alias redirect
-- (confident detections resolve within their own kind; bare mentions keep the
-- kind-agnostic GOO-346 redirect), same-kind-only rename collisions, and the
-- cross-kind merge rejection.
begin;
select plan(31);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000ee', 'a1111111-1111-1111-1111-111111111111', 'entry', 'enriched');

-- ---- the constraint itself: same name may exist once PER KIND ----
insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
values ('a1111111-1111-1111-1111-111111111111', 'Twin', 'twin', 'person', 1, '{}');

select throws_ok(
  $$insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
    values ('a1111111-1111-1111-1111-111111111111', 'Twin', 'twin', 'person', 1, '{}')$$,
  '23505', null, 'a duplicate (user, canonical, kind) still violates');

select lives_ok(
  $$insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
    values ('a1111111-1111-1111-1111-111111111111', 'Twin', 'twin', 'pet', 1, '{}')$$,
  'the same canonical lives on under a different kind');

-- ---- alias redirect: bare mentions stay kind-agnostic (GOO-346) ----
-- A pet the user renamed Sara -> Sarah; 'Sara' survives only as its alias.
insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
values ('a1111111-1111-1111-1111-111111111111', 'Sarah', 'sarah', 'pet', 5, '{Sara}');

-- Bare mentions arrive as kind 'person' with modest confidence; the redirect
-- must still land them on the renamed pet.
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Sara', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where canonical_name = 'sarah'),
  6, 'a bare mention of the old spelling still redirects to the renamed pet');
select is(
  (select kind::text from public.persons where canonical_name = 'sarah'),
  'pet', 'and does not demote it');
select is(
  (select count(*)::int from public.persons where canonical_name = 'sara'),
  0, 'and mints nothing at the old spelling');

-- A confident SAME-kind (pet) detection of the old spelling redirects too:
-- the kind-scoped alias probe matches specialized kinds, not just 'person'.
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Sara', 'pet', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where canonical_name = 'sarah'),
  7, 'a confident pet mention of the old spelling redirects to the renamed pet');
select is(
  (select count(*)::int from public.persons where canonical_name = 'sara'),
  0, 'without minting');

-- ---- alias redirect: a CONFIDENT person detection cannot be captured by ----
-- ---- a renamed pet's alias — it is a new subject at its own canonical    ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Sara', 'person', 'coworker', null,
  0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select count(*)::int from public.persons where canonical_name = 'sara' and kind = 'person'),
  1, 'a confident person detection of the old spelling mints its own person row');
select is(
  (select frequency from public.persons where canonical_name = 'sarah'),
  7, 'the renamed pet is untouched by it');
select is(
  (select kind::text from public.persons where canonical_name = 'sarah'),
  'pet', 'and keeps its kind');

-- The documented trade (migration header): the minted person row now holds
-- 'sara' outright, so LATER bare mentions of that spelling land on it, not on
-- the pet — exact-canonical-wins shadows the alias from here on.
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Sara', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where canonical_name = 'sara' and kind = 'person'),
  2, 'after the mint, a bare mention of the old spelling lands on the minted person');
select is(
  (select frequency from public.persons where canonical_name = 'sarah'),
  7, 'and no longer reaches the pet');

-- ---- alias redirect: the outright-holder gate is kind-scoped too — a pet ----
-- ---- holding the name outright cannot block a confident person detection ----
-- ---- from reaching a renamed PERSON's alias                              ----
insert into public.persons (id, user_id, name, canonical_name, kind, frequency, name_aliases)
values
  ('d0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'Charlie', 'charlie', 'pet', 1, '{}'),
  ('d0000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111',
   'Chuck', 'chuck', 'person', 3, '{Charlie}');

select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'friend', null,
  0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where id = 'd0000000-0000-0000-0000-000000000003'),
  4, 'the confident person mention redirected through the renamed person''s alias');
select is(
  (select count(*)::int from public.persons where canonical_name = 'charlie' and kind = 'person'),
  0, 'no person row was minted at the pet''s canonical');
select is(
  (select frequency from public.persons where id = 'd0000000-0000-0000-0000-000000000002'),
  1, 'the pet holding the name outright was not touched');

-- ---- alias redirect: confident SAME-kind detections keep GOO-346 intact ----
insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
values ('a1111111-1111-1111-1111-111111111111', 'Beatrice', 'beatrice', 'person', 2, '{Bea}');

select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Bea', 'person', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where canonical_name = 'beatrice'),
  3, 'a confident same-kind mention of the old spelling redirects as before');
select is(
  (select count(*)::int from public.persons where canonical_name = 'bea'),
  0, 'without minting at the old spelling');

-- ---- alias redirect: the redirect resolves to the alias HOLDER, not to a ----
-- ---- canonical string — a same-name row of another kind coexisting at the ----
-- ---- redirected canonical must not outrank the row whose alias fired      ----
insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
values
  ('a1111111-1111-1111-1111-111111111111', 'Willow', 'willow', 'pet', 5, '{Billie}'),
  ('a1111111-1111-1111-1111-111111111111', 'Willow', 'willow', 'person', 9, '{}');

select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Billie', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where canonical_name = 'willow' and kind = 'pet'),
  6, 'a bare mention of the pet''s old name lands on the pet whose alias fired');
select is(
  (select frequency from public.persons where canonical_name = 'willow' and kind = 'person'),
  9, 'not on the same-name person coexisting at the redirected canonical');

-- ---- row 3c with the old demotion's exact trigger input: a confident     ----
-- ---- person detection CARRYING a confident relationship mints, it never  ----
-- ---- demotes the pet (the arm the guarded demotion used to take)         ----
insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
values ('a1111111-1111-1111-1111-111111111111', 'Milo', 'milo', 'pet', 2, '{}');

select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Milo', 'person', 'coworker', null,
  0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select count(*)::int from public.persons where canonical_name = 'milo'),
  2, 'the old demotion input (confident kind AND confident relationship) now mints');
select is(
  (select kind::text || '|' || frequency::text
     from public.persons where canonical_name = 'milo' and kind = 'pet'),
  'pet|2', 'the pet is not demoted and not bumped');
select is(
  (select relationship from public.persons where canonical_name = 'milo' and kind = 'person'),
  'coworker', 'the minted person row carries the detected relationship');

-- ---- rename_person: collisions are same-kind only ----
insert into public.persons (id, user_id, name, canonical_name, kind, frequency, name_aliases)
values
  ('d0000000-0000-0000-0000-000000000005', 'a1111111-1111-1111-1111-111111111111',
   'Dad', 'dad', 'person', 7, '{}'),
  ('d0000000-0000-0000-0000-000000000006', 'a1111111-1111-1111-1111-111111111111',
   'Buddy', 'buddy', 'pet', 2, '{}'),
  ('d0000000-0000-0000-0000-000000000007', 'a1111111-1111-1111-1111-111111111111',
   'Rex', 'rex', 'pet', 1, '{}');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- Renaming the pet Buddy to the person's name is exactly what GOO-460 legalizes.
select is(
  (select r.collision from public.rename_person('d0000000-0000-0000-0000-000000000006', 'Dad') r),
  false, 'renaming a pet onto a person''s name is no longer a collision');
select is(
  (select p.canonical_name from public.persons p where p.id = 'd0000000-0000-0000-0000-000000000006'),
  'dad', 'the cross-kind rename landed');

-- A SAME-kind namesake still collides, and the collider reported is the
-- same-kind row — never the person Dad.
select is(
  (select r.collision from public.rename_person('d0000000-0000-0000-0000-000000000007', 'Dad') r),
  true, 'a same-kind namesake still collides');
select is(
  (select r.collision_person_id from public.rename_person('d0000000-0000-0000-0000-000000000007', 'Dad') r),
  'd0000000-0000-0000-0000-000000000006'::uuid,
  'and the reported collider is the same-kind row, not the person');

-- ---- merge_persons: cross-kind merge is rejected before any mutation ----
select throws_ok(
  $$select public.merge_persons('d0000000-0000-0000-0000-000000000005','d0000000-0000-0000-0000-000000000006')$$,
  'P0001', 'cross_kind_merge', 'merging a pet into a person raises');

set local role postgres;
select is(
  (select count(*)::int from public.persons where id = 'd0000000-0000-0000-0000-000000000006'),
  1, 'the rejected merge deleted nothing');
select is(
  (select frequency from public.persons where id = 'd0000000-0000-0000-0000-000000000005'),
  7, 'and folded nothing into the primary');

-- Same-kind merges still work: fold pet Rex into pet Dad.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$select public.merge_persons('d0000000-0000-0000-0000-000000000006','d0000000-0000-0000-0000-000000000007')$$,
  'a same-kind merge still succeeds');

set local role postgres;
select is(
  (select count(*)::int from public.persons where id = 'd0000000-0000-0000-0000-000000000007'),
  0, 'and absorbed the secondary');

select * from finish();
rollback;
