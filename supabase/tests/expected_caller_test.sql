-- assert_expected_caller, and the account-scoped RPCs that call it (GOO-557): a call that
-- arrives for a different account than the client stated is rejected, and a call that states
-- nothing behaves exactly as before.
begin;
select plan(14);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anna@test.dev', now(), now(), false),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ben@test.dev', now(), now(), false);

-- ---------------------------------------------------------------------------------------------
-- The helper on its own.
-- ---------------------------------------------------------------------------------------------

-- No header at all: the worker, pg_cron, psql, and every install still on an older OTA bundle.
select lives_ok(
  $$ select public.assert_expected_caller('a1111111-1111-1111-1111-111111111111') $$,
  'a call with no stated expectation is allowed, so older clients are unaffected');

set local request.headers = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select lives_ok(
  $$ select public.assert_expected_caller('a1111111-1111-1111-1111-111111111111') $$,
  'a call for the account the client stated is allowed');

set local request.headers = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select throws_ok(
  $$ select public.assert_expected_caller('a1111111-1111-1111-1111-111111111111') $$,
  '28000', 'session_mismatch',
  'a call that arrived for a different account than the client stated is rejected');

-- Blank is "no expectation", the same as absent, rather than a mismatch against every uid.
set local request.headers = '{"x-goodparts-expected-uid":"   "}';
select lives_ok(
  $$ select public.assert_expected_caller('a1111111-1111-1111-1111-111111111111') $$,
  'a blank header states no expectation');

-- Malformed is a mismatch, not a uuid cast error surfacing as an unrelated 22P02.
set local request.headers = '{"x-goodparts-expected-uid":"not-a-uuid"}';
select throws_ok(
  $$ select public.assert_expected_caller('a1111111-1111-1111-1111-111111111111') $$,
  '28000', 'session_mismatch',
  'a malformed header is treated as a mismatch');

-- ---------------------------------------------------------------------------------------------
-- Through a real RPC. seed_prompts is the smallest of the four, and it has no other side
-- effect before the assertion, so a rejection here proves the call site, not just the helper.
-- ---------------------------------------------------------------------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- The race GOO-557 is about: the client meant Ben, the session that arrived is Anna's.
set local request.headers = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select throws_ok(
  $$ select public.seed_prompts('Inner Critic', null) $$,
  '28000', 'session_mismatch',
  'seed_prompts rejects a call that arrived for a different account than the client stated');

set local request.headers = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select throws_ok(
  $$ select public.claim_anonymous_data('00000000-0000-0000-0000-000000000000') $$,
  '28000', 'session_mismatch',
  'claim_anonymous_data rejects before it looks the claim up, so a stale redemption touches nothing');

-- Matching expectation reaches the function's own logic again: the not-found claim, not the guard.
set local request.headers = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$ select public.claim_anonymous_data('00000000-0000-0000-0000-000000000000') $$,
  'P0002', 'claim_not_found',
  'a matching expectation lets the RPC run its normal checks');

-- ---------------------------------------------------------------------------------------------
-- The two admit RPCs: the transcript race GOO-557 is really about. Each site is asserted
-- separately, so a missing or misplaced call in either function fails here rather than passing on
-- the strength of the helper's own tests. A rejection must also leave NOTHING behind: the whole
-- point is that an entry meant for Ben does not land in Anna's journal.
-- ---------------------------------------------------------------------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select throws_ok(
  $$ select public.submit_entry('meant for ben') $$,
  '28000', 'session_mismatch',
  'submit_entry rejects a transcript that arrived for a different account than the client stated');

select throws_ok(
  $$ select public.submit_audio_entry('a1111111-1111-1111-1111-111111111111/goo557.wav', 30) $$,
  '28000', 'session_mismatch',
  'submit_audio_entry rejects an upload admission that arrived for a different account');

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = 'a1111111-1111-1111-1111-111111111111'),
  0, 'a rejected admission creates no entry in the account it arrived under');

set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select lives_ok(
  $$ select public.submit_entry('this reflection is meant for anna') $$,
  'submit_entry admits when the stated account is the caller');

select lives_ok(
  $$ select public.submit_audio_entry('a1111111-1111-1111-1111-111111111111/goo557.wav', 30) $$,
  'submit_audio_entry admits when the stated account is the caller');

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = 'a1111111-1111-1111-1111-111111111111'),
  2, 'both matching admissions created their entry');

select * from finish();
rollback;
