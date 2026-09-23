-- What effective_at is allowed to claim, and who can still ask (GOO-685, GOO-686).
--
-- Two review findings meet in this file, and both are about a record that says more than the
-- system did:
--
--   1. The confirming pass now treats a deletion_register row at its attempts ceiling as
--      resolved for readiness. Without 20260923000006 that made effective_at mean
--      "enforcement complete" on an episode where an AssemblyAI transcript demonstrably still
--      exists, with nothing but a Cloud Run log line to say otherwise. The row now carries the
--      count, and a clean confirmation is distinguishable from a confirmation with residue by
--      reading the table -- not by finding the log.
--
--   2. 20260923000004 DROPPED active_processing_withdrawals(). The web and app surfaces deploy
--      independently of migrations, so that drop 42883s every already-shipped caller -- the
--      OAuth verification path and the MCP gate, both fail-closed -- until new bundles ship.
--      20260923000007 keeps the signature alive as a delegating wrapper.

begin;
select plan(20);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ana@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bo@test.dev', now(), now());

set local role postgres;

-- ---------------------------------------------------------------------------
-- 1. The column exists and starts honest.
-- ---------------------------------------------------------------------------
select has_column('public', 'processing_withdrawals', 'unerased_vendor_copies',
  'the withdrawal row can carry how much vendor residue its confirmation stood on');

select col_is_null('public', 'processing_withdrawals', 'unerased_vendor_copies',
  'nullable, because "not measured" is a real state and must not be forged into a zero');

insert into public.processing_withdrawals (id, user_id, scope, requested_by)
overriding system value
values
  (9001, 'a1111111-1111-1111-1111-111111111111', 'collection', 'account_holder'),
  (9002, 'b2222222-2222-2222-2222-222222222222', 'collection', 'account_holder');

select is(
  (select unerased_vendor_copies from public.processing_withdrawals where id = 9001),
  null,
  'registering a withdrawal measures nothing, exactly as it confirms nothing');

-- A count with no stamp behind it is meaningless: there is no moment it was measured at.
select throws_ok(
  $$ update public.processing_withdrawals set unerased_vendor_copies = 3 where id = 9001 $$,
  '23514',
  null,
  'a residue count cannot be recorded on an episode that was never confirmed');

-- And it enforces that from a constraint deliberately left NOT VALID -- the same disposition
-- as entries_subject_kind_known (20260808000002) and entry_parts_stance_known
-- (20260813000002). NOT VALID skips the scan at ADD time and still rejects every row written
-- afterwards, which the assertion above is the proof of; the column was born null on every
-- existing row, so there was never anything for a VALIDATE CONSTRAINT to find. Pinned here
-- because validating it is a one-line change that looks like tightening and is not: squawk's
-- constraint-missing-not-valid fails the migration lint on an add-then-validate in one
-- migration, and it holds ACCESS EXCLUSIVE across the scan on a table that sits on the submit
-- path's account lock.
select is(
  (select convalidated from pg_constraint
    where conrelid = 'public.processing_withdrawals'::regclass
      and conname = 'processing_withdrawals_residue_needs_effective'),
  false,
  'the residue constraint is enforced without ever having been validated');

-- ---------------------------------------------------------------------------
-- 2. A CLEAN confirmation. This is what effective_at used to mean unconditionally.
-- ---------------------------------------------------------------------------
select ok(
  public.record_withdrawal_effective(9001::bigint, 0),
  'the drain confirms an episode it measured as having no outstanding vendor copy');

select isnt(
  (select effective_at from public.processing_withdrawals where id = 9001),
  null,
  'a clean confirmation still stamps effective_at');

select is(
  (select unerased_vendor_copies from public.processing_withdrawals where id = 9001),
  0,
  'and records ZERO -- an assertion that the drain looked, not a default that it did not');

-- ---------------------------------------------------------------------------
-- 3. A confirmation WITH RESIDUE. Same effective_at, materially weaker claim.
-- ---------------------------------------------------------------------------
select ok(
  public.record_withdrawal_effective(9002::bigint, 2),
  'an episode whose only outstanding obligation is dead-lettered can still be confirmed');

select isnt(
  (select effective_at from public.processing_withdrawals where id = 9002),
  null,
  'so a dead-lettered vendor delete cannot block confirmation forever');

-- THE POINT OF THE WHOLE CHANGE. Both rows carry effective_at; only the table says which of
-- them is standing on transcripts that are still at the vendor.
select is(
  (select unerased_vendor_copies from public.processing_withdrawals where id = 9002),
  2,
  'and the row itself says the confirmation left two vendor transcripts unerased');

select throws_ok(
  $$ select public.record_withdrawal_effective(9002::bigint, -1) $$,
  '22023',
  'negative_unerased_vendor_copies',
  'a negative count is a caller bug, refused rather than stored');

-- ---------------------------------------------------------------------------
-- 4. The deprecated one-argument form. Worker revisions deploy independently of migrations,
--    so it has to keep working -- and has to stay honest about not having measured.
-- ---------------------------------------------------------------------------
insert into public.processing_withdrawals (id, user_id, scope, requested_by)
overriding system value
values (9003, 'a1111111-1111-1111-1111-111111111111', 'optional_sharing', 'account_holder');

select ok(
  public.record_withdrawal_effective(9003::bigint),
  'a worker revision that predates the residue column can still confirm an episode');

select is(
  (select unerased_vendor_copies from public.processing_withdrawals where id = 9003),
  null,
  'and records NULL, not zero: it never looked, so it may not claim it found nothing');

-- ---------------------------------------------------------------------------
-- 5. The reads that quote effective_at quote the qualification too. A client that cannot see
--    the count is back to reading the old, overstated meaning.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';

select is(
  (select w.unerased_vendor_copies from public.current_processing_withdrawals() w
    where w.scope = 'collection'),
  2,
  'current_processing_withdrawals exposes the residue beside the effective_at it qualifies');

select is(
  (select w.unerased_vendor_copies
     from public.active_processing_withdrawals('b2222222-2222-2222-2222-222222222222'::uuid) w
    where w.scope = 'collection'),
  2,
  'and so does the parameterized active read the connector gate uses');

-- ---------------------------------------------------------------------------
-- 6. The zero-argument signature survives, for bundles that shipped before 20260923000004.
-- ---------------------------------------------------------------------------
select has_function('public', 'active_processing_withdrawals', '{}'::text[],
  'the zero-argument signature still exists, so an already-deployed bundle does not 42883');

select is(
  (select count(*)::int from public.active_processing_withdrawals()),
  1,
  'and answers with the caller''s own active episodes, derived from auth.uid()');

-- It is a wrapper, not a softer door. With the header present the delegation still enforces
-- it, so a stale session cannot route around the parameterized form by using this one.
set local request.headers = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$ select * from public.active_processing_withdrawals() $$,
  '28000',
  'session_mismatch',
  'the compatibility wrapper still rejects a call whose stated account is not the session''s');

set local request.headers = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select lives_ok(
  $$ select * from public.active_processing_withdrawals() $$,
  'and allows the matching one, so it is no weaker than the signature it replaces');

select * from finish();
rollback;
