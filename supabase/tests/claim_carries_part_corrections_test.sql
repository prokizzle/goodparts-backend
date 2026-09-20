-- claim_anonymous_data, part corrections (GOO-661, review catch on #482).
--
-- rename_part, merge_parts and set_part_overrides are all client-callable on an ANONYMOUS
-- session, so every kind of correction can exist before sign-in. The claim's part fold
-- matched on canonical_name alone and then deleted the anonymous row, which lost the
-- correction at the one moment the account becomes real: aliases vanished, a user-owned
-- field was demoted to the target's model guess, and a part whose only match was an alias
-- was stranded as a duplicate under its old identity.
begin;
select plan(6);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon@test.dev', now(), now(), true),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'target@test.dev', now(), now(), false);

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
        'anonymous entry', 'enriched');

-- Anonymous: 'Tender Planner', renamed from 'Critic' (so it canonicalizes to the NEW name
-- and only its ALIAS matches the target), with both fields user-owned.
-- Target: still calls the same part 'Critic', everything model-owned.
insert into public.parts
  (id, user_id, name, canonical_name, role_category, description, frequency,
   name_aliases, role_category_set_by, description_set_by)
values
  ('c0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
   'Tender Planner', 'tender planner', 'EXILE', 'Needs rest', 2,
   array['Critic'], 'user', 'user'),
  ('c0000000-0000-0000-0000-0000000000b1', 'b2222222-2222-2222-2222-222222222222',
   'Critic', 'critic', 'MANAGER', 'Harsh inner voice', 5,
   '{}', 'model', 'model');

insert into public.entry_parts (id, user_id, entry_id, part_id, name, role_category)
values ('f0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
        'e0000000-0000-0000-0000-0000000000a1', 'c0000000-0000-0000-0000-0000000000a1',
        'Tender Planner', 'EXILE');

set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;

set local request.jwt.claims = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'signing in redeems the claim');

reset role;

-- The canonical names differ ('tender planner' vs 'critic'); only the alias relates them.
-- Before the alias-aware join this left two rows, and the second was the old identity the
-- rename had just replaced.
select is(
  (select count(*)::int from public.parts where user_id = 'b2222222-2222-2222-2222-222222222222'),
  1, 'an alias-only match folds instead of being re-owned as a duplicate');

select is(
  (select part_id from public.entry_parts where id = 'f0000000-0000-0000-0000-0000000000a1'),
  'c0000000-0000-0000-0000-0000000000b1'::uuid,
  'the appearance points at the surviving row');

-- The target keeps its identity ('Critic' — the product decision the fold already made),
-- but the replaced spelling has to survive or later entries stop redirecting.
select is(
  (select name_aliases from public.parts where id = 'c0000000-0000-0000-0000-0000000000b1'),
  array['Tender Planner'],
  'the anonymous name is recorded as an alias of the surviving row');

-- Ownership: a field the user owned anonymously must not be demoted to the target's
-- untouched model guess just because the target's copy was never corrected.
select is(
  (select role_category::text || '/' || role_category_set_by from public.parts
    where id = 'c0000000-0000-0000-0000-0000000000b1'),
  'EXILE/user', 'a user-owned role carries onto a model-owned target');

select is(
  (select description || '/' || description_set_by from public.parts
    where id = 'c0000000-0000-0000-0000-0000000000b1'),
  'Needs rest/user', 'a user-owned description carries onto a model-owned target');

select * from finish();
rollback;
