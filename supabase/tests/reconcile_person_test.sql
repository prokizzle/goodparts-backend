-- reconcile_person RPC (GOO-329): confidence-gated retyping of persons.kind /
-- relationship on re-detection, the guarded pet/place -> person demotion, the
-- unchanged frequency/valence/entry_persons behavior, the no-op path, and the
-- service-role-only execute grant.
begin;
select plan(22);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000ee', 'a1111111-1111-1111-1111-111111111111', 'entry', 'enriched');

-- ---- 1-2: new subject inserts as detected (confidence only gates RE-typing) ----
select lives_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'friend', 0.5,
      0.3, 0.9, 'e0000000-0000-0000-0000-0000000000ee', 'walked with Charlie', '{}')$$,
  'a new subject reconciles in');

select is(
  (select kind::text || '|' || coalesce(relationship, '') || '|' || valence::text || '|' || frequency::text
     from public.persons
    where user_id = 'a1111111-1111-1111-1111-111111111111' and canonical_name = 'charlie'),
  'person|friend|0.5|1',
  'first detection stores kind/relationship/valence as-is, frequency 1');

-- ---- 3: person -> pet BELOW threshold keeps person ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'pet', null, null,
  0.5, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'person', 'person -> pet below 0.7 does not retype');

-- ---- 4-5: person -> pet AT threshold retypes, and reports it ----
select is(
  (select r.retyped from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', 'Charlie', 'pet', null, null,
     0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}') r),
  true, 'confident person -> pet reports retyped = true');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'pet', 'person -> pet at 0.9 retypes');

-- ---- 6: frequency kept counting across all of the above (create + 2 re-detections) ----
select is(
  (select frequency from public.persons where canonical_name = 'charlie'),
  3, 're-detections bump frequency every time');

-- ---- 7: pet -> place at threshold retypes (specialized correction) ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'place', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'place', 'pet -> place at 0.9 retypes');

-- ---- 8: GUARDED demotion — bare re-mention cannot demote place -> person ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'place', 'place -> person is blocked without a positive relationship signal');

-- ---- 9: demotion allowed WITH a confident positive relationship ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'coworker', null,
  0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'person', 'place -> person retypes when kind AND relationship are confident');

-- ---- 10: relationship was overwritten by that confident different value ----
select is(
  (select relationship from public.persons where canonical_name = 'charlie'),
  'coworker', 'a confident different relationship overwrites the stored one');

-- ---- 11: a low-confidence different relationship is ignored ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'boss', null,
  0.3, 0.3, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select relationship from public.persons where canonical_name = 'charlie'),
  'coworker', 'a below-threshold relationship challenger is kept out');

-- ---- 12: relationship FILL when stored is null needs no confidence (today's rule) ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', 'sister', null,
  0.3, 0.2, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select relationship from public.persons where canonical_name = 'dana'),
  'sister', 'a null relationship fills at any confidence');

-- ---- 13: valence last-write-wins when present, kept when absent ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, -0.6,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, null,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select valence::numeric from public.persons where canonical_name = 'dana'),
  -0.6::numeric, 'valence keeps last non-null write');

-- ---- Rover: pin every confidence gate with negatives + the exact-0.7 boundary ----
-- create Rover directly as a pet (INSERT stores the detected kind unconditionally)
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'pet', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');

-- specialized correction below threshold is kept out
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'place', null, null,
  0.5, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'rover'),
  'pet', 'pet -> place below 0.7 does not retype');

-- demotion with LOW kind confidence is blocked even with a confident relationship
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'person', 'friend', null,
  0.3, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'rover'),
  'pet', 'pet -> person with low kind confidence is blocked');

-- demotion with LOW relationship confidence is blocked even with confident kind
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'person', 'friend', null,
  0.9, 0.3, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'rover'),
  'pet', 'pet -> person with low relationship confidence is blocked');

-- the gate is >= : exactly 0.7 clears it
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'place', null, null,
  0.7, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'rover'),
  'place', 'pet -> place at exactly 0.7 retypes (gate is >=)');

-- out-of-range valence is clamped by the RPC (sole write path defends the [-1,1] invariant)
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'place', null, 5,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select valence::numeric from public.persons where canonical_name = 'rover'),
  1::numeric, 'an out-of-range valence is clamped into [-1, 1]');

-- ---- every reconcile writes one entry_persons mention row (scoped to Dana: 4 calls) ----
select is(
  (select count(*)::int from public.entry_persons ep
     join public.persons p on p.id = ep.person_id
    where p.canonical_name = 'dana'),
  4, 'each reconcile writes one entry_persons row');

-- ---- 15: a non-canonicalizable name no-ops (returns no row, writes nothing) ----
select is(
  (select count(*)::int from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', '$$$', 'person', null, null,
     0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}')),
  0, 'a non-canonicalizable name is a no-op');

-- ---- cross-tenant guard: the entry must belong to the supplied user ----
select throws_ok(
  $$select * from public.reconcile_person(
      'b2222222-2222-2222-2222-222222222222', 'Intruder', 'person', null, null,
      0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}')$$,
  'P0002', 'entry_not_found',
  'a user/entry mismatch raises instead of minting a cross-tenant mention');

-- ---- and: clients cannot execute it ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'X', 'person', null, null,
      0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}')$$,
  '42501', 'permission denied for function reconcile_person',
  'authenticated cannot execute reconcile_person');

select * from finish();
rollback;
