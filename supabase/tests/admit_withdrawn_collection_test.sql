-- The admit RPCs refuse new collection once an account has withdrawn it (GOO-684).
--
-- GOO-683 landed the RECORD and the predicate; this is the enforcement. What matters here is
-- that the refusal lives in the DATABASE. `app.json` sets runtimeVersion.policy = fingerprint,
-- so a store build on an older runtime version never receives an OTA — a build shipped before
-- any client-side gate existed keeps submitting forever. These four RPCs are the only door
-- those builds come through, which is why GOO-669's "mobile devices and old builds" requirement
-- can only be met at this layer.
--
-- Three properties are asserted, and the second and third are the ones most likely to be broken
-- by a later change:
--
--   * all four admit RPCs refuse while a 'collection' withdrawal stands;
--   * withdrawing 'optional_sharing' ALONE refuses nothing — the two scopes are distinct in
--     GOO-669, and collapsing them here would silently widen the withdrawal the user asked for;
--   * reads stay allowed throughout, because GOO-669 requires preserving access to existing
--     records. This blocks collection, not retrieval.
begin;
select plan(22);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('c6840000-0000-0000-0000-00000000684a', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'withdrawn684@test.dev', now(), now()),
  ('d6840000-0000-0000-0000-00000000684b', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sharing684@test.dev', now(), now()),
  ('e6840000-0000-0000-0000-00000000684c', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'consenting684@test.dev', now(), now());

-- ---------------------------------------------------------------------------
-- Baseline: every RPC works before anyone withdraws
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c6840000-0000-0000-0000-00000000684a","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('a take recorded before any withdrawal happened') $$,
  'submit_entry succeeds while consent stands');

select lives_ok(
  $$ select public.seed_prompts('morning', 'a prompt before any withdrawal') $$,
  'seed_prompts succeeds while consent stands');

-- Kept for the read assertions further down: proof that this account HAS data, so "reads still
-- work" is a real check rather than a query over an empty table.
set local role postgres;
select is(
  (select count(*)::int from public.entries
    where user_id = 'c6840000-0000-0000-0000-00000000684a'),
  1, 'the pre-withdrawal take was actually stored');

-- ---------------------------------------------------------------------------
-- The withdrawal itself
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c6840000-0000-0000-0000-00000000684a","role":"authenticated"}';
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$,
  'the account holder withdraws consent to collection');

-- ---------------------------------------------------------------------------
-- All four admit RPCs refuse. One assertion per RPC, by sqlstate AND message, so a refusal
-- that starts arriving as some other error is a failure rather than a pass.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.submit_entry('a take after withdrawing') $$,
  'P0001', 'processing_withdrawn',
  'submit_entry refuses a text take once collection is withdrawn');

select throws_ok(
  $$ select public.submit_audio_entry(
       'c6840000-0000-0000-0000-00000000684a/after-withdrawal.wav', 12.5, null, 'key-684-audio') $$,
  'P0001', 'processing_withdrawn',
  'submit_audio_entry refuses an uploaded take once collection is withdrawn');

select throws_ok(
  $$ select public.seed_prompts('evening', 'a prompt after withdrawing') $$,
  'P0001', 'processing_withdrawn',
  'seed_prompts refuses once collection is withdrawn');

-- reanalyze_entry is given a real entry of this account's own, so the refusal is provably the
-- consent gate and not a not-found or ownership failure arriving first.
select throws_ok(
  format($$ select public.reanalyze_entry(%L) $$,
    (select id from public.entries where user_id = 'c6840000-0000-0000-0000-00000000684a' limit 1)),
  'P0001', 'processing_withdrawn',
  'reanalyze_entry refuses new processing of an existing entry once collection is withdrawn');

-- ---------------------------------------------------------------------------
-- Reads stay allowed. GOO-669 preserves access to existing records, so a withdrawal must not
-- read as a deletion or a lockout.
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int from public.entries
    where user_id = 'c6840000-0000-0000-0000-00000000684a'),
  1, 'the account can still read the entry it recorded before withdrawing');

select lives_ok(
  $$ select 1 from public.profiles where user_id = 'c6840000-0000-0000-0000-00000000684a' $$,
  'reading the profile still works after withdrawing');

-- Nothing was written by any of the four refusals.
set local role postgres;
select is(
  (select count(*)::int from public.entries
    where user_id = 'c6840000-0000-0000-0000-00000000684a'),
  1, 'no refused submit left an entries row behind');

-- ---------------------------------------------------------------------------
-- The scope carve-out: withdrawing optional sharing alone blocks nothing
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d6840000-0000-0000-0000-00000000684b","role":"authenticated"}';

select lives_ok(
  $$ select public.withdraw_account_processing('optional_sharing') $$,
  'a different account withdraws optional sharing only');

set local role postgres;
select ok(
  public.has_withdrawn_processing('d6840000-0000-0000-0000-00000000684b', 'optional_sharing'),
  'optional sharing is withdrawn for that account');
select ok(
  not public.has_withdrawn_processing('d6840000-0000-0000-0000-00000000684b', 'collection'),
  'collection is NOT withdrawn for that account');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d6840000-0000-0000-0000-00000000684b","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('a take while only optional sharing is withdrawn') $$,
  'submit_entry still succeeds when ONLY optional sharing is withdrawn');

select lives_ok(
  $$ select public.seed_prompts('midday', 'a prompt while only optional sharing is withdrawn') $$,
  'seed_prompts still succeeds when ONLY optional sharing is withdrawn');

-- ---------------------------------------------------------------------------
-- One account's withdrawal does not touch another's
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"e6840000-0000-0000-0000-00000000684c","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('a take from an account that never withdrew') $$,
  'an unrelated account is unaffected by someone else''s withdrawal');

-- ---------------------------------------------------------------------------
-- Withdrawal is reversible, and reinstating restores collection. This is what makes the
-- retained recording on the client worth retaining: the take can be submitted again.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c6840000-0000-0000-0000-00000000684a","role":"authenticated"}';

select lives_ok(
  $$ select public.reinstate_account_processing('collection') $$,
  'the account holder reinstates consent to collection');

select lives_ok(
  $$ select public.submit_entry('a take recorded after reinstating consent again') $$,
  'submit_entry succeeds again once consent is reinstated');

set local role postgres;
select is(
  (select count(*)::int from public.entries
    where user_id = 'c6840000-0000-0000-0000-00000000684a'),
  2, 'the take submitted after reinstatement was stored');

-- ---------------------------------------------------------------------------
-- The gate sits after the account lock, which is what stops it racing an in-flight submit.
-- Asserted structurally: both the lock and the gate are present in every one of the four
-- bodies, and the gate comes after the lock. import_entries (GOO-620, the Day-Zero import) is a
-- fifth admit RPC held to the same rule. Its behavioural refusal is asserted in
-- import_entries_test.sql.
-- ---------------------------------------------------------------------------
set local role postgres;
select is(
  (select count(*)::int from pg_proc
    where pronamespace = 'public'::regnamespace
      -- GOO-1121: submit_entry's body is submit_entry_sealed; the twin only delegates.
      and proname in ('submit_entry_sealed', 'submit_audio_entry', 'reanalyze_entry', 'seed_prompts',
                      'import_entries_sealed')
      and position('lock_account_for_write' in prosrc) > 0
      and position('has_withdrawn_processing' in prosrc)
          > position('lock_account_for_write' in prosrc)),
  5, 'all five admit RPCs check the withdrawal AFTER taking the account lock');

-- The gate names the collection scope explicitly in all five, so none of them can be reading
-- the wrong scope and refusing (or allowing) for the wrong reason.
select is(
  (select count(*)::int from pg_proc
    where pronamespace = 'public'::regnamespace
      -- GOO-1121: submit_entry's body is submit_entry_sealed; the twin only delegates.
      and proname in ('submit_entry_sealed', 'submit_audio_entry', 'reanalyze_entry', 'seed_prompts',
                      'import_entries_sealed')
      and prosrc like '%has_withdrawn_processing(v_uid, ''collection'')%'),
  5, 'all five admit RPCs gate on the collection scope by name');

select * from finish();
rollback;
