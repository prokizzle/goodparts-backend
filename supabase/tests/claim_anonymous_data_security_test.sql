-- claim_anonymous_data, security properties: a claim is single-use, cannot be
-- redeemed by the account that minted it, and moves rows ONLY into the caller —
-- never out of, or into, an account the caller does not hold (GOO-354).
begin;
select plan(8);

-- Anna is the anonymous session. Ted is an uninvolved third account whose data must
-- be untouched no matter who redeems what.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Anna is an ANONYMOUS session: create_merge_claim refuses any other kind.
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anna@test.dev', now(), now(), true),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ted@test.dev', now(), now(), false),
  ('c3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'mallory@test.dev', now(), now(), false);

insert into public.entries (id, user_id, transcript, status)
values
  ('e0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111', 'anna entry', 'enriched'),
  ('e0000000-0000-0000-0000-0000000000b1', 'b2222222-2222-2222-2222-222222222222', 'ted entry', 'enriched');

set local role authenticated;

-- The claims table is readable by nobody: RLS is on with no policy, and both entry
-- points are security definer. If this ever starts succeeding, a client can enumerate
-- other sessions' tokens.
select throws_ok(
  $$ select count(*) from public.account_merge_claims $$,
  '42501', 'permission denied for table account_merge_claims',
  'no client can read the claims table directly');

set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;

-- The minting account redeeming its own claim is the linkIdentity case, where the uid
-- never changed and there is nothing to move. Allowing it would delete the caller's
-- own auth.users row mid-merge.
select throws_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'P0001', 'cannot_claim_self',
  'a claim cannot be redeemed by the account that minted it');

-- A PERMANENT account must not be able to mint at all. Redeeming deletes the claimed
-- account, so a claim against a real account turns a leaked token into "steal this
-- journal and delete its owner" rather than "adopt a throwaway session".
set local request.jwt.claims = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  $$ select public.create_merge_claim() $$,
  'P0001', 'not_anonymous',
  'a permanent account cannot mint a claim against itself');

-- Mallory holds the token, so she can redeem it — that is the documented threat model.
-- The property that must hold is DIRECTION: rows move only into the caller.
set local request.jwt.claims = '{"sub":"c3333333-3333-3333-3333-333333333333","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'whoever holds the token redeems it, into their own account');

-- Read as the owner of the database, not as Mallory: under RLS her session cannot
-- see Ted's rows at all, so counting them as her would report 0 whether the merge
-- respected him or emptied him.
reset role;

select is(
  (select count(*)::int from public.entries where user_id = 'c3333333-3333-3333-3333-333333333333'),
  1, 'the claimed rows landed in the redeemer''s account');

select is(
  (select count(*)::int from public.entries where user_id = 'b2222222-2222-2222-2222-222222222222'),
  1, 'an uninvolved account is untouched — a claim never reaches into a third party');

-- Back to Mallory: claim_anonymous_data reads auth.uid(), which is null for the
-- database owner and would raise not_authenticated instead of the expected error.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c3333333-3333-3333-3333-333333333333","role":"authenticated"}';

select throws_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'P0002', 'claim_not_found',
  'a claim cannot be redeemed twice');

-- A session can link an identity between minting and redeeming — that is the
-- neighbouring flow, not an exotic case. The claim must die when it does, or it stays
-- live against an account that has since become somebody's permanent one.
reset role;
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('d4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'upgraded@test.dev', now(), now(), true);

set local role authenticated;
set local request.jwt.claims = '{"sub":"d4444444-4444-4444-4444-444444444444","role":"authenticated"}';
create temporary table _upgraded on commit drop as select public.create_merge_claim() as token;

reset role;
update auth.users set is_anonymous = false where id = 'd4444444-4444-4444-4444-444444444444';

set local role authenticated;
set local request.jwt.claims = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  $$ select public.claim_anonymous_data((select token from _upgraded)) $$,
  'P0001', 'not_anonymous',
  'a claim dies if its account stopped being anonymous before redemption');

rollback;
