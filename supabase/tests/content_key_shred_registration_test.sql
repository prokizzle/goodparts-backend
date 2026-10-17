-- Every deleted account's content key is registered for crypto-shredding, and a claim registers
-- its rekey first (GOO-1035, decision 031 step 14).
--
-- The worker tombstones a user's DynamoDB key item (UpdateItem, never DeleteItem) for each
-- content_key row, and for a claim_rekey row reseals the destination's re-owned rows before the
-- anonymous source's key goes. Both kinds wait in vendor_erasure_inbox until a worker that knows
-- them admits them, so a worker that does not never reads them.
begin;
select plan(16);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- P: a permanent account that deletes itself.
  ('d1035000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'p-1035@test.dev', now() - interval '30 days', now(), false),
  -- D: the destination of a claim.
  ('d1035000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'd-1035@test.dev', now() - interval '30 days', now(), false),
  -- A: the anonymous journal D claims.
  ('a1035000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- O: an account removed by a plain auth.users delete (the dashboard, an operator).
  ('d1035000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'o-1035@test.dev', now() - interval '30 days', now(), false);

insert into public.profiles (user_id)
values ('d1035000-0000-0000-0000-000000000001'),
       ('d1035000-0000-0000-0000-000000000002'),
       ('a1035000-0000-0000-0000-000000000003');

insert into public.account_merge_claims (token, anon_user_id)
values ('c1035000-0000-0000-0000-000000000003', 'a1035000-0000-0000-0000-000000000003');

-- ---- The kinds ----
select ok(
  (select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'deletion_register_artifact_kind_check') ~ 'content_key'
  and (select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'deletion_register_artifact_kind_check') ~ 'claim_rekey',
  'deletion_register accepts content_key and claim_rekey'
);
select ok(
  (select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'vendor_erasure_inbox_artifact_kind_check') ~ 'content_key'
  and (select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'vendor_erasure_inbox_artifact_kind_check') ~ 'claim_rekey',
  'the inbox accepts content_key and claim_rekey'
);
select ok(
  (select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'deletion_register_artifact_kind_check') ~ 'posthog_person_if_orphan',
  'the existing kinds are kept'
);

-- ---- A self-deletion ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d1035000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'P deletes the account');
set local role postgres;

select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where user_id = 'd1035000-0000-0000-0000-000000000001'
      and artifact_kind = 'content_key'
      and artifact_ref = 'd1035000-0000-0000-0000-000000000001'),
  1, 'P''s deletion registers P''s content key'
);

-- ---- A plain auth.users delete ----
delete from auth.users where id = 'd1035000-0000-0000-0000-000000000004';
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where artifact_kind = 'content_key' and artifact_ref = 'd1035000-0000-0000-0000-000000000004'),
  1, 'a delete that bypasses delete_account registers the content key too'
);

-- ---- The claim ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d1035000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('c1035000-0000-0000-0000-000000000003') $$,
  'D claims the anonymous journal'
);
set local role postgres;

select is((select count(*)::int from auth.users where id = 'a1035000-0000-0000-0000-000000000003'),
          0, 'A is deleted by the claim');
select is(
  (select user_id::text from public.vendor_erasure_inbox
    where artifact_kind = 'claim_rekey' and artifact_ref = 'a1035000-0000-0000-0000-000000000003'),
  'd1035000-0000-0000-0000-000000000002',
  'the claim registers its rekey, under the destination that now owns A''s rows'
);
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where artifact_kind = 'content_key' and artifact_ref = 'a1035000-0000-0000-0000-000000000003'),
  1, 'A''s deletion by the claim registers A''s content key'
);
-- A consumed claim updated again registers nothing new.
update public.account_merge_claims
   set consumed_at = now()
 where token = 'c1035000-0000-0000-0000-000000000003';
select is(
  (select count(*)::int from public.vendor_erasure_inbox where artifact_kind = 'claim_rekey'),
  1, 'only the first consumption registers a rekey'
);

-- ---- Admission ----
select public.admit_vendor_erasures();
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where artifact_kind in ('content_key', 'claim_rekey')),
  4, 'a worker that does not know the key kinds leaves them in the inbox'
);
select is(
  public.admit_vendor_erasure_kinds(array['content_key', 'claim_rekey'], 500),
  4, 'a worker that knows them admits all four'
);
select set_eq(
  $$ select artifact_kind || ':' || artifact_ref || ':' || user_id from public.deletion_register
      where artifact_kind in ('content_key', 'claim_rekey') $$,
  array[
    'content_key:d1035000-0000-0000-0000-000000000001:d1035000-0000-0000-0000-000000000001',
    'content_key:d1035000-0000-0000-0000-000000000004:d1035000-0000-0000-0000-000000000004',
    'content_key:a1035000-0000-0000-0000-000000000003:a1035000-0000-0000-0000-000000000003',
    'claim_rekey:a1035000-0000-0000-0000-000000000003:d1035000-0000-0000-0000-000000000002'
  ],
  'the register holds each key once, under the right owner'
);

-- ---- Grants ----
select ok(
  not has_function_privilege('authenticated', 'public.register_content_key_on_user_delete()', 'execute')
  and not has_function_privilege('anon', 'public.register_content_key_on_user_delete()', 'execute'),
  'no client can run the deletion trigger function'
);
select ok(
  not has_function_privilege('authenticated', 'public.register_claim_rekey_on_consume()', 'execute')
  and not has_function_privilege('anon', 'public.register_claim_rekey_on_consume()', 'execute'),
  'no client can run the claim trigger function'
);

select * from finish();
rollback;
