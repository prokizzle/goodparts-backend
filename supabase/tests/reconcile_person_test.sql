-- reconcile_person RPC (GOO-329, decision table since GOO-460): confidence-gated
-- retyping of persons.kind / relationship on re-detection, the row-3c coexistence
-- mint that replaced the guarded pet/place -> person demotion, the unchanged
-- frequency/valence/entry_persons behavior, the no-op path, the raised
-- situation retype bar (GOO-461), and the service-role-only execute grant.
begin;
select plan(39);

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
      0.3, 0.9, 'e0000000-0000-0000-0000-0000000000ee', 'walked with Charlie', '{}', null, null)$$,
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
  0.5, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'person', 'person -> pet below 0.7 does not retype');

-- ---- 4-5: person -> pet AT threshold retypes, and reports it ----
select is(
  (select r.retyped from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', 'Charlie', 'pet', null, null,
     0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null) r),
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
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'place', 'pet -> place at 0.9 retypes');

-- ---- 8-10: row 3c — a confident person detection against a specialized ----
-- ---- candidate MINTS a separate person row instead of demoting (GOO-460).  ----
-- ---- (Was: the guarded demotion, which existed only because one row had    ----
-- ---- to serve both Charlies.)                                              ----
select is(
  (select r.retyped from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', null, null,
     0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null) r),
  false, 'a confident person detection of a place name mints, it does not retype');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie' and kind = 'place'),
  'place', 'the place row survives the person mention untouched');
select is(
  (select frequency from public.persons where canonical_name = 'charlie' and kind = 'person'),
  1, 'the person mention minted its own row at frequency 1');

-- ---- 11-13: once both rows exist, mentions route by kind (no thrash) ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'coworker', null,
  0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select count(*)::int from public.persons where canonical_name = 'charlie'),
  2, 'a second confident person mention does not mint a third row');
select is(
  (select frequency from public.persons where canonical_name = 'charlie' and kind = 'person'),
  2, 'it updated the person row (exact-kind candidate wins)');
select is(
  (select relationship from public.persons where canonical_name = 'charlie' and kind = 'person'),
  'coworker', 'a null relationship fills on the routed row');

-- ---- 14: a low-confidence different relationship is ignored ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'boss', null,
  0.3, 0.3, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select relationship from public.persons where canonical_name = 'charlie' and kind = 'person'),
  'coworker', 'a below-threshold relationship challenger is kept out');

-- ---- 15-18: the anti-thrash loop, both directions. With both rows present, ----
-- ---- a confident specialized mention routes to the specialized row and a   ----
-- ---- bare mention routes to the person row — neither touches the other.    ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'place', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where canonical_name = 'charlie' and kind = 'place'),
  5, 'a confident place mention routes to the place row');
select is(
  (select frequency from public.persons where canonical_name = 'charlie' and kind = 'person'),
  3, 'without touching the person row');

select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select frequency from public.persons where canonical_name = 'charlie' and kind = 'person'),
  4, 'a bare mention routes to the person row');
select is(
  (select frequency from public.persons where canonical_name = 'charlie' and kind = 'place'),
  5, 'without touching the place row');

-- ---- relationship FILL when stored is null needs no confidence (today's rule) ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', 'sister', null,
  0.3, 0.2, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select relationship from public.persons where canonical_name = 'dana'),
  'sister', 'a null relationship fills at any confidence');

-- ---- 16: valence last-write-wins when present, kept when absent ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, -0.6,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, null,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select valence::numeric from public.persons where canonical_name = 'dana'),
  -0.6::numeric, 'valence keeps last non-null write');

-- ---- Rover: pin every confidence gate with negatives + the exact-0.7 boundary ----
-- create Rover directly as a pet (INSERT stores the detected kind unconditionally)
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'pet', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);

-- specialized correction below threshold is kept out
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'place', null, null,
  0.5, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'rover'),
  'pet', 'pet -> place below 0.7 does not retype');

-- a LOW-kind-confidence person mention updates the pet in place: bare mentions
-- (which default to kind person) never mint and never move kinds
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'person', 'friend', null,
  0.3, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'rover'),
  'pet', 'an unconfident person mention leaves the pet a pet');
select is(
  (select count(*)::int from public.persons where canonical_name = 'rover'),
  1, 'and mints nothing');

-- the gate is >= : exactly 0.7 clears it
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'place', null, null,
  0.7, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'rover'),
  'place', 'pet -> place at exactly 0.7 retypes (gate is >=)');

-- a CONFIDENT person mention of the same name is a new subject (row 3c again,
-- this time from the negative side of the old blocked-demotion tests)
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'person', null, null,
  0.9, 0.3, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select count(*)::int from public.persons where canonical_name = 'rover'),
  2, 'a confident person mention of a place name mints its own row');
select is(
  (select kind::text from public.persons where canonical_name = 'rover' and kind = 'place'),
  'place', 'the place row survives that mint');

-- out-of-range valence is clamped by the RPC (sole write path defends the [-1,1] invariant)
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Rover', 'place', null, 5,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select valence::numeric from public.persons where canonical_name = 'rover' and kind = 'place'),
  1::numeric, 'an out-of-range valence is clamped into [-1, 1]');

-- ---- every reconcile writes one entry_persons mention row (scoped to Dana: 4 calls) ----
select is(
  (select count(*)::int from public.entry_persons ep
     join public.persons p on p.id = ep.person_id
    where p.canonical_name = 'dana'),
  4, 'each reconcile writes one entry_persons row');

-- ---- a non-canonicalizable name no-ops (returns no row, writes nothing) ----
select is(
  (select count(*)::int from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', '$$$', 'person', null, null,
     0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null)),
  0, 'a non-canonicalizable name is a no-op');

-- ---- cross-tenant guard: the entry must belong to the supplied user ----
select throws_ok(
  $$select * from public.reconcile_person(
      'b2222222-2222-2222-2222-222222222222', 'Intruder', 'person', null, null,
      0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null)$$,
  'P0002', 'entry_not_found',
  'a user/entry mismatch raises instead of minting a cross-tenant mention');

-- ---- and: clients cannot execute it ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'X', 'person', null, null,
      0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null)$$,
  '42501', 'permission denied for function reconcile_person',
  'authenticated cannot execute reconcile_person');

-- Back to the superuser for the ladder tests below — the role switch above was
-- scoped to the execute-grant assertion.
reset role;

-- ---- GOO-461: retyping INTO situation needs 0.85, not 0.7 ----
-- Situations are fuzzier than pets/places, so a detection may clear the old
-- 0.7 gate while still being a guess; the raised bar keeps mid-confidence
-- situation readings from moving an established person/pet/place row.

-- A bare mention creates the person row (the default posture).
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'The Standup', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);

-- person -> situation at 0.8 clears the old gate but not the situation gate:
-- the mention attaches (frequency bumps), the kind stays put.
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'The Standup', 'situation', null, null,
  0.8, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'the_standup'),
  'person', 'person -> situation at 0.8 does not retype (situation bar is 0.85)');
select is(
  (select frequency from public.persons where canonical_name = 'the_standup'),
  2, 'the sub-bar situation mention still attaches to the row');

-- person -> situation at 0.9 is strong evidence: retype, and report it.
select is(
  (select r.retyped from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', 'The Standup', 'situation', null, null,
     0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null) r),
  true, 'person -> situation at 0.9 retypes');

-- 3b (specialized correction) is held to the same raised bar when the target
-- is situation, and the gate is >= : exactly 0.85 clears it.
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'The Office', 'place', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'The Office', 'situation', null, null,
  0.8, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'the_office'),
  'place', 'place -> situation at 0.8 does not retype');
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'The Office', 'situation', null, null,
  0.85, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'the_office'),
  'situation', 'place -> situation at exactly 0.85 retypes (gate is >=)');

-- The raised bar is one-directional: corrections OUT of situation keep 0.7.
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'The Office', 'place', null, null,
  0.7, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select kind::text from public.persons where canonical_name = 'the_office'),
  'place', 'situation -> place at 0.7 retypes (raised bar is one-directional)');

-- Row 3c holds against a situation candidate: a confident PERSON mention of a
-- situation name mints its own row — coworker "Standup" coexists with the
-- meeting under the kind-scoped key (GOO-460).
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'The Standup', 'person', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}', null, null);
select is(
  (select count(*)::int from public.persons where canonical_name = 'the_standup'),
  2, 'a confident person mention of a situation name mints its own row');
select is(
  (select kind::text from public.persons where canonical_name = 'the_standup' and kind = 'situation'),
  'situation', 'the situation row survives that mint');

select * from finish();
rollback;
