-- claim_anonymous_data: the journal an anonymous session accumulated moves into the
-- account the user signs in to, and a part both accounts already have folds onto the
-- existing account's row rather than duplicating or colliding (GOO-354).
begin;
select plan(8);

-- Anna is the anonymous session. Ted is the existing account she signs in to.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Anna is an ANONYMOUS session: create_merge_claim refuses any other kind.
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anna@test.dev', now(), now(), true),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ted@test.dev', now(), now(), false);

insert into public.entries (id, user_id, transcript, status)
values
  ('e0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111', 'anna entry', 'enriched'),
  ('e0000000-0000-0000-0000-0000000000b1', 'b2222222-2222-2222-2222-222222222222', 'ted entry', 'enriched');

-- "The Critic" is a name BOTH accounts have — the common case for IFS parts, and the
-- one that makes a naive ownership rewrite violate unique (user_id, canonical_name).
-- "Night Owl" is Anna's alone and must simply move.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('d0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
   'The Critic', 'the_critic', 'MANAGER', 3, now(), now()),
  ('d0000000-0000-0000-0000-0000000000a2', 'a1111111-1111-1111-1111-111111111111',
   'Night Owl', 'night_owl', 'FIREFIGHTER', 1, now(), now()),
  ('d0000000-0000-0000-0000-0000000000b1', 'b2222222-2222-2222-2222-222222222222',
   'The Inner Critic', 'the_critic', 'MANAGER', 9, now(), now());

insert into public.entry_parts (id, user_id, entry_id, part_id, name)
values
  ('f0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
   'e0000000-0000-0000-0000-0000000000a1', 'd0000000-0000-0000-0000-0000000000a1', 'The Critic'),
  ('f0000000-0000-0000-0000-0000000000a2', 'a1111111-1111-1111-1111-111111111111',
   'e0000000-0000-0000-0000-0000000000a1', 'd0000000-0000-0000-0000-0000000000a2', 'Night Owl');

-- Both have a forecast. forecasts is one row per user, so one of them has to lose.
insert into public.forecasts (user_id, confidence) values
  ('a1111111-1111-1111-1111-111111111111', 0.11),
  ('b2222222-2222-2222-2222-222222222222', 0.99);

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

select is(
  (select count(*)::int from public.entries where user_id = 'b2222222-2222-2222-2222-222222222222'),
  2, 'both journals are now in the one account');

select is(
  (select count(*)::int from public.parts where user_id = 'b2222222-2222-2222-2222-222222222222'),
  2, 'the shared part folded instead of duplicating');

select is(
  (select name from public.parts
    where user_id = 'b2222222-2222-2222-2222-222222222222' and canonical_name = 'the_critic'),
  'The Inner Critic',
  'the existing account keeps the name it curated');

select is(
  (select part_id from public.entry_parts where id = 'f0000000-0000-0000-0000-0000000000a1'),
  'd0000000-0000-0000-0000-0000000000b1'::uuid,
  'the incoming entry now points at the target''s part');

select is(
  (select confidence from public.forecasts where user_id = 'b2222222-2222-2222-2222-222222222222'),
  0.99::numeric, 'the existing account wins the one-row-per-user tables');

reset role;
select is(
  (select count(*)::int from auth.users where id = 'a1111111-1111-1111-1111-111111111111'),
  0, 'the emptied anonymous account is removed');

rollback;
