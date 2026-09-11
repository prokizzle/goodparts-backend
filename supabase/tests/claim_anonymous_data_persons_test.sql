-- claim_anonymous_data, persons half (GOO-460): the fold matches on kind as well
-- as canonical_name. An incoming person Charlie folds onto the target's person
-- row even when the target ALSO owns a pet Charlie (the narrow join used to
-- double-match there), and a cross-kind namesake pair does not fold at all — it
-- coexists under the kind-scoped key after the re-own.
begin;
select plan(8);

-- Anna is the anonymous session. Ted is the existing account she signs in to.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anna@test.dev', now(), now(), true),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ted@test.dev', now(), now(), false);

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111', 'anna entry', 'enriched');

-- Anna: a person Charlie (with a mention) and a pet Luna.
-- Ted: a person Charles at the SAME canonical 'charlie', a pet Charlie at that
-- canonical too (the double-match trap), and a person Luna (the cross-kind pair).
insert into public.persons (id, user_id, name, canonical_name, kind, frequency, name_aliases)
values
  ('d0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
   'Charlie', 'charlie', 'person', 2, '{}'),
  ('d0000000-0000-0000-0000-0000000000a2', 'a1111111-1111-1111-1111-111111111111',
   'Luna', 'luna', 'pet', 1, '{}'),
  ('d0000000-0000-0000-0000-0000000000b1', 'b2222222-2222-2222-2222-222222222222',
   'Charles', 'charlie', 'person', 6, '{}'),
  ('d0000000-0000-0000-0000-0000000000b2', 'b2222222-2222-2222-2222-222222222222',
   'Charlie', 'charlie', 'pet', 4, '{}'),
  ('d0000000-0000-0000-0000-0000000000b3', 'b2222222-2222-2222-2222-222222222222',
   'Luna', 'luna', 'person', 3, '{}');

insert into public.entry_persons (id, user_id, entry_id, person_id, name)
values
  ('f0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
   'e0000000-0000-0000-0000-0000000000a1', 'd0000000-0000-0000-0000-0000000000a1', 'Charlie');

-- ---- Anna mints a claim while she still holds the anonymous session ----
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;

select isnt((select token from _claim), null,
  'an anonymous session can mint a claim for itself');

-- ---- Anna signs in to Ted's account and redeems it ----
set local request.jwt.claims = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'signing in to an existing account redeems the claim');

reset role;

select is(
  (select person_id from public.entry_persons where id = 'f0000000-0000-0000-0000-0000000000a1'),
  'd0000000-0000-0000-0000-0000000000b1'::uuid,
  'the incoming person mention folded onto the target''s PERSON row, not the pet');

select is(
  (select count(*)::int from public.persons
    where user_id = 'b2222222-2222-2222-2222-222222222222' and canonical_name = 'charlie'),
  2, 'charlie still resolves to exactly one row per kind');

select is(
  (select count(*)::int from public.entry_persons
    where person_id = 'd0000000-0000-0000-0000-0000000000b2'),
  0, 'no mention was repointed at the same-name pet');

select is(
  (select count(*)::int from public.persons
    where user_id = 'b2222222-2222-2222-2222-222222222222' and canonical_name = 'luna'),
  2, 'a cross-kind namesake pair coexists instead of folding');

select is(
  (select user_id from public.persons where id = 'd0000000-0000-0000-0000-0000000000a2'),
  'b2222222-2222-2222-2222-222222222222'::uuid,
  'the incoming pet Luna was re-owned, keeping its own identity');

select is(
  (select count(*)::int from auth.users where id = 'a1111111-1111-1111-1111-111111111111'),
  0, 'the emptied anonymous account is removed');

rollback;
