-- active_processing_withdrawals binds the caller's STATED account to the session the database
-- actually sees (GOO-686).
--
-- The guard 20260923000004 installed could not fire. `assert_expected_caller(p_expected_uid)`
-- compares the `x-goodparts-expected-uid` header against p_expected_uid, and BOTH of those are
-- supplied by the same client in the same request -- journal.ts sends them from one variable:
--
--     withExpectedCaller(
--       supabase.rpc('active_processing_withdrawals', { p_expected_uid: expectedUid ?? null }),
--       expectedUid,
--     )
--
-- so the comparison was two copies of one value, and it held no matter which session arrived.
-- Meanwhile the row filter reads `w.user_id = auth.uid()`, so the answer described whichever
-- session was live. A withdrawal gate that asks about Anna and is answered about Ben is wrong in
-- both directions: it refuses an account that never withdrew, and -- the direction that matters --
-- it reports "not withdrawn" for an account that did, and collection carries on.
--
-- The check that means something compares the caller's BELIEF against the session. Both channels
-- carry that belief and both are now checked against auth.uid():
--   the header    -- assert_expected_caller(v_uid), as all 22 other call sites in the series do;
--   the parameter -- checked directly, which is the only guard the connector gate gets, because
--                    apps/goodparts-web sends p_expected_uid and no header at all.
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anna@test.dev', now(), now(), false),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ben@test.dev', now(), now(), false);

-- Ben -- the session that arrives after the sign-in completes -- is the one who withdrew.
insert into public.processing_withdrawals (user_id, scope, requested_by)
values ('b2222222-2222-2222-2222-222222222222', 'collection', 'account_holder');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';

-- ---------------------------------------------------------------------------------------------
-- 1. The race itself. The client still believes it is Anna and says so on BOTH channels, because
--    it has only one value to say it with. The session is Ben's.
-- ---------------------------------------------------------------------------------------------
set local "request.headers" = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$ select * from public.active_processing_withdrawals('a1111111-1111-1111-1111-111111111111'::uuid) $$,
  '28000', 'session_mismatch',
  'a header and parameter that agree with each other but not with the session are rejected');

-- ---------------------------------------------------------------------------------------------
-- 2. The parameter alone. This is the connector gate's shape: apps/goodparts-web builds a
--    per-request client and passes p_expected_uid, but its WithdrawalRpcClient has no setHeader,
--    so no header is ever sent. With the check on the header only, that surface had no guard at
--    all -- a missing header is deliberately "no expectation", so the assertion returned before
--    comparing anything.
-- ---------------------------------------------------------------------------------------------
set local "request.headers" = '{}';
select throws_ok(
  $$ select * from public.active_processing_withdrawals('a1111111-1111-1111-1111-111111111111'::uuid) $$,
  '28000', 'session_mismatch',
  'a stated account that is not the session is rejected even when no header is sent');

select is(
  (select count(*)::int
     from public.active_processing_withdrawals('b2222222-2222-2222-2222-222222222222'::uuid)),
  1,
  'and the matching parameter still answers, so the connector gate keeps working');

-- ---------------------------------------------------------------------------------------------
-- 3. Stating nothing is still no expectation, exactly as assert_expected_caller has always
--    treated an absent header. journal.ts sends `p_expected_uid: expectedUid ?? null` before an
--    account is known, and that call must not start failing.
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from public.active_processing_withdrawals(null::uuid)),
  1,
  'a null parameter states no expectation and reads the session''s own episodes');

-- ---------------------------------------------------------------------------------------------
-- 4. Both channels agreeing with the session is the ordinary case and is untouched.
-- ---------------------------------------------------------------------------------------------
set local "request.headers" = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select is(
  (select count(*)::int
     from public.active_processing_withdrawals('b2222222-2222-2222-2222-222222222222'::uuid)),
  1,
  'a header and parameter that both name the session are admitted');

-- ---------------------------------------------------------------------------------------------
-- 5. The zero-argument compatibility wrapper (20260923000007). It derives the caller from
--    auth.uid() and delegates, so the new parameter check can never make it reject itself, and
--    the delegation has to keep type-checking against the overload's six OUT columns.
-- ---------------------------------------------------------------------------------------------
select has_function('public', 'active_processing_withdrawals', '{}'::text[],
  'the zero-argument signature is still there for bundles that predate 20260923000004');

set local "request.headers" = '{}';
select lives_ok(
  $$ select scope, requested_at, requested_by, effective_at, reinstated_at, unerased_vendor_copies
       from public.active_processing_withdrawals() $$,
  'the wrapper''s delegation still type-checks against the overload''s column list');

select is(
  (select count(*)::int from public.active_processing_withdrawals()),
  1,
  'and the wrapper cannot reject itself: it states the session''s own uid');

set local "request.headers" = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$ select * from public.active_processing_withdrawals() $$,
  '28000', 'session_mismatch',
  'the wrapper is not the softer door: a header naming another account is still rejected');

set local "request.headers" = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select is(
  (select count(*)::int from public.active_processing_withdrawals()),
  1,
  'and a matching header is admitted, so the compatibility path is no weaker than before');

select * from finish();
rollback;
