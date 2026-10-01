-- The claim into an existing account leaves no RevenueCat customer behind (GOO-881).
--
-- The acceptance case: someone buys while anonymous (U1), then signs in to an account that
-- already exists and has a profile (U2). claim_anonymous_data carries U1's live subscription
-- to U2's profile (GOO-765) and deletes U1. The app has called Purchases.logIn(U1) and then
-- logIn(U2), which switches customers without aliasing them, so a RevenueCat customer named U1
-- outlives U1's auth row. 20261001000005 records U1 against U2 at the claim and registers U1's
-- customer for erasure when U2 goes, so no customer outlives the account its journal ended up
-- in. Recording it at the claim, not erasing it there, is what keeps U2's access safe: U1 is
-- only ever erased once U2 no longer exists.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- U2: the existing, permanent account.
  ('d8810000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u2-881@test.dev', now() - interval '30 days', now(), false),
  -- U1: anonymous, bought a subscription before signing in.
  ('a8810000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

insert into public.profiles
  (user_id, subscription_status, subscription_expires_at, subscription_updated_at)
values
  ('d8810000-0000-0000-0000-000000000002', null, null, null),
  ('a8810000-0000-0000-0000-000000000001', 'active', now() + interval '30 days', now());

insert into public.account_merge_claims (token, anon_user_id)
values ('c8810000-0000-0000-0000-000000000001', 'a8810000-0000-0000-0000-000000000001');

-- ---- The claim ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d8810000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('c8810000-0000-0000-0000-000000000001') $$,
  'U2 claims the anonymous journal'
);
set local role postgres;

select is((select count(*)::int from auth.users where id = 'a8810000-0000-0000-0000-000000000001'),
          0, 'U1 is deleted by the claim');
select is((select subscription_status from public.profiles
            where user_id = 'd8810000-0000-0000-0000-000000000002'),
          'active', 'the claim still carries U1''s live subscription to U2 (GOO-765)');
select is((select destination_user_id::text from public.claimed_revenuecat_customers
            where app_user_id = 'a8810000-0000-0000-0000-000000000001'),
          'd8810000-0000-0000-0000-000000000002',
          'U1''s RevenueCat customer is recorded against U2');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind = 'revenuecat_subscriber'
              and artifact_ref = 'a8810000-0000-0000-0000-000000000001'),
          0, 'U1''s customer is not erased while U2, whose access it carried, still exists');

-- ---- U2 goes ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d8810000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'U2 deletes the account');
set local role postgres;

select set_eq(
  $$ select artifact_ref from public.vendor_erasure_inbox
      where user_id = 'd8810000-0000-0000-0000-000000000002'
        and artifact_kind = 'revenuecat_subscriber' $$,
  array['d8810000-0000-0000-0000-000000000002', 'a8810000-0000-0000-0000-000000000001'],
  'U2''s deletion registers both RevenueCat customers: its own and the claimed source''s'
);
select is((select count(*)::int from public.claimed_revenuecat_customers
            where destination_user_id = 'd8810000-0000-0000-0000-000000000002'),
          0, 'the record cascades away with U2');

-- ---- Admitted, the source's row reaches the register under U2 ----
select public.admit_vendor_erasures();
select is((select count(*)::int from public.deletion_register
            where user_id = 'd8810000-0000-0000-0000-000000000002'
              and artifact_kind = 'revenuecat_subscriber'
              and artifact_ref = 'a8810000-0000-0000-0000-000000000001'),
          1, 'admitted, the source''s customer is a register row the worker deletes by its ref');

select * from finish();
rollback;
