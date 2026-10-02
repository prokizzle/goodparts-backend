-- processing_withdrawals: the account-level record of a withdrawal of consent (GOO-683).
--
-- This table records; it does not enforce. The gates that consult it are separate issues
-- (GOO-684 admit RPCs, GOO-685 worker drains, GOO-686 the MCP connector), so what is asserted
-- here is the shape those gates will depend on:
--
--   * withdrawal is in force from requested_at, NOT from effective_at, so a gate can be a
--     single existence check and fails closed the moment the request lands;
--   * effective_at means "enforcement verified" and only the drain's RPC may set it — a row
--     that claimed enforcement on the way in would be the swallowed-success bug moved into
--     the database;
--   * the two scopes stay distinct, because withdrawing optional sharing must not stop a
--     plain entry submit;
--   * withdrawal is reversible and the history survives, since GOO-669 forbids silently
--     converting a withdrawal into deletion or a subscription cancellation.

begin;
select plan(41);

-- Alice withdraws; Bob must be untouched by everything Alice does.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- ---- Nothing is withdrawn to begin with ----
set local role postgres;
select ok(
  not public.has_withdrawn_processing('a1111111-1111-1111-1111-111111111111', 'collection'),
  'an account that has never asked is not withdrawn'
);

-- ---- Alice withdraws collection ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$,
  'the account holder can withdraw their own consent to collection'
);

set local role postgres;
select ok(
  public.has_withdrawn_processing('a1111111-1111-1111-1111-111111111111', 'collection'),
  'withdrawal is in force immediately, without waiting for enforcement to be confirmed'
);

-- The distinction the whole two-timestamp design exists for. A gate that read effective_at
-- would let collection continue during the entire window between request and verification.
select is(
  (select effective_at from public.processing_withdrawals
    where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection'),
  null,
  'registering a withdrawal does not claim enforcement: effective_at starts null'
);

-- ---- Scopes do not bleed into one another ----
select ok(
  not public.has_withdrawn_processing('a1111111-1111-1111-1111-111111111111', 'optional_sharing'),
  'withdrawing collection does not withdraw optional sharing'
);
select ok(
  not public.has_withdrawn_processing('b2222222-2222-2222-2222-222222222222', 'collection'),
  'one account withdrawing does not withdraw another'
);

-- ---- Asking twice preserves the original timestamp ----
-- GOO-668 tracks its 45-day rights-request period from receipt, so a user who taps the
-- control again must not restart their own clock.
set local role postgres;
update public.processing_withdrawals
   set requested_at = now() - interval '10 days'
 where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select public.withdraw_account_processing('collection'))::date,
  (now() - interval '10 days')::date,
  'a repeated withdrawal returns the ORIGINAL requested_at rather than restarting the clock'
);

set local role postgres;
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a1111111-1111-1111-1111-111111111111'
      and scope = 'collection' and reinstated_at is null),
  1,
  'a repeated withdrawal does not fan out into a second active row'
);

-- ---- Only the drain marks enforcement verified ----
-- Keyed by row id, not (user_id, scope) — see the episode-drift regression at the end.
select ok(
  public.record_withdrawal_effective(
    (select id from public.processing_withdrawals
      where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection')),
  'the drain can confirm enforcement on an outstanding withdrawal'
);
select isnt(
  (select effective_at from public.processing_withdrawals
    where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection'),
  null,
  'confirming enforcement sets effective_at'
);
select ok(
  not public.record_withdrawal_effective(
    (select id from public.processing_withdrawals
      where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection')),
  'confirming twice reports that there was nothing outstanding, rather than re-stamping'
);
select ok(
  not public.record_withdrawal_effective(-1),
  'enforcement cannot be confirmed for an episode that does not exist'
);

-- ---- Reinstatement is possible and keeps the history ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.reinstate_account_processing('collection') $$,
  'the account holder can lift their own withdrawal'
);

set local role postgres;
select ok(
  not public.has_withdrawn_processing('a1111111-1111-1111-1111-111111111111', 'collection'),
  'a reinstated account is no longer withdrawn'
);
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection'),
  1,
  'reinstatement closes the row rather than deleting it, so the history survives'
);

-- Withdrawing again after reinstating is a NEW row, not a revival of the old one: the two
-- episodes are separate facts and the evidence trail has to show both.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$,
  'an account can withdraw again after reinstating'
);

set local role postgres;
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection'),
  2,
  'a second withdrawal is a second row, leaving both episodes on the record'
);

-- ---- An unknown scope is named, not a raw constraint violation ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$ select public.withdraw_account_processing('everything') $$,
  '22023', null, 'an unknown scope fails with a named error the client can interpret'
);

-- ---- The caller sees only their own history ----
select is(
  (select count(*)::int from public.current_processing_withdrawals()),
  2,
  'the caller reads their own withdrawal history, both episodes'
);
select is(
  (select count(*)::int from public.active_processing_withdrawals('a1111111-1111-1111-1111-111111111111')),
  1,
  'the active-only RPC returns the current episode without history rows'
);
set local "request.headers" = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$ select public.active_processing_withdrawals('b2222222-2222-2222-2222-222222222222') $$,
  '28000', 'session_mismatch', 'the active-only RPC rejects an expected-UID session mismatch'
);
set local "request.headers" = '{}';

set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select is(
  (select count(*)::int from public.current_processing_withdrawals()),
  0,
  'the history is scoped to the caller, who cannot see another account''s'
);
select is(
  (select count(*)::int from public.active_processing_withdrawals('b2222222-2222-2222-2222-222222222222')),
  0,
  'the active-only RPC is scoped to the caller'
);

-- ---- The table itself is restricted ----
-- Clients reach this data only through the RPCs above; the table is service-role only, exactly
-- as deletion_register is.
select throws_ok(
  $$ select * from public.processing_withdrawals $$,
  '42501', null, 'an authenticated user cannot read the withdrawal table directly'
);

-- The operator and drain entry points take a uid argument, so the revoke IS their access
-- control. A client holding EXECUTE on either would be a cross-account door of exactly the
-- shape GOO-657 closed.
select throws_ok(
  $$ select public.operator_withdraw_account_processing(
       'b2222222-2222-2222-2222-222222222222', 'collection', null, null, 'goodparts') $$,
  '42501', null, 'an authenticated user cannot withdraw on behalf of another account'
);

-- ---- The operator path preserves the receipt time ----
-- GOO-668 counts its 45-day rights-request period from RECEIPT. An operator reading Friday's
-- mailbox on Monday must not move the moment the withdrawal took force, which defaulting
-- requested_at to now() on the insert would silently do.
set local role postgres;
select is(
  (select public.operator_withdraw_account_processing(
     'b2222222-2222-2222-2222-222222222222', 'collection', 'ticket 41',
     now() - interval '3 days', 'goodparts'))::date,
  (now() - interval '3 days')::date,
  'an operator-recorded withdrawal keeps the receipt time, not the processing time'
);

select throws_ok(
  $$ select public.operator_withdraw_account_processing(
       'a1111111-1111-1111-1111-111111111111', 'optional_sharing', null,
       now() + interval '1 day', 'goodparts') $$,
  '22023', null, 'a receipt time in the future is rejected rather than clamped'
);

-- ---- The client RPCs pin the expected caller ----
-- Same guard every other account-writing RPC takes (submit_entry, 20260920000016:159). Without
-- it, a session that changed between the tap and this request being handled would withdraw the
-- NEWLY resolved account — acting on the wrong person's data while reporting success.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
set local "request.headers" = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select throws_ok(
  $$ select public.withdraw_account_processing('optional_sharing') $$,
  '28000', null, 'withdrawing refuses when the session is not the caller the app expected'
);
select throws_ok(
  $$ select public.reinstate_account_processing('collection') $$,
  '28000', null, 'reinstating refuses the same stale session'
);

-- ---- A delayed drain cannot stamp the WRONG episode ----
-- The reason record_withdrawal_effective takes a row id rather than (user_id, scope). Alice has
-- two collection episodes by this point: A, lifted; B, active and unverified. A drain still
-- finishing its work for A — a slow vendor confirmation, a retry, a redelivered message —
-- reports back late. Keyed by the pair it would have matched B and stamped it verified, even
-- though nothing verified B: B's queued work was enqueued after A was lifted and is different
-- work entirely. That is the swallowed-success failure this table exists to avoid, landing in
-- the one column an auditor would trust.
set local role postgres;
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a1111111-1111-1111-1111-111111111111' and scope = 'collection'),
  2,
  'the account has two collection episodes: one lifted, one active'
);

select ok(
  not public.record_withdrawal_effective(
    (select id from public.processing_withdrawals
      where user_id = 'a1111111-1111-1111-1111-111111111111'
        and scope = 'collection' and reinstated_at is not null)),
  'a late drain reporting on the LIFTED episode confirms nothing'
);

select is(
  (select effective_at from public.processing_withdrawals
    where user_id = 'a1111111-1111-1111-1111-111111111111'
      and scope = 'collection' and reinstated_at is null),
  null,
  'and it does not drift onto the active episode, which stays unverified'
);

-- ---- The reinstated guard, actually exercised ----
-- The assertions above cannot reach it: Alice's lifted episode was confirmed effective BEFORE
-- it was reinstated, so `effective_at is null` alone already rejects it and a regression that
-- dropped `reinstated_at is null` would still pass them. This needs an episode that is
-- reinstated AND never enforced — the real shape of the invariant, since an episode the user
-- lifts before the drain finishes is exactly the one a late drain must not stamp.
set local role postgres;
select public.operator_withdraw_account_processing(
  'b2222222-2222-2222-2222-222222222222', 'optional_sharing', 'ticket 42', null, 'goodparts');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
set local "request.headers" = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
select lives_ok(
  $$ select public.reinstate_account_processing('optional_sharing') $$,
  'an episode can be lifted before the drain ever confirms it'
);

set local role postgres;
select is(
  (select effective_at from public.processing_withdrawals
    where user_id = 'b2222222-2222-2222-2222-222222222222' and scope = 'optional_sharing'),
  null,
  'that episode is reinstated AND unenforced, which is what makes the next assertion real'
);
select ok(
  not public.record_withdrawal_effective(
    (select id from public.processing_withdrawals
      where user_id = 'b2222222-2222-2222-2222-222222222222' and scope = 'optional_sharing')),
  'a reinstated but never-enforced episode cannot be confirmed'
);
select is(
  (select effective_at from public.processing_withdrawals
    where user_id = 'b2222222-2222-2222-2222-222222222222' and scope = 'optional_sharing'),
  null,
  'and refusing to confirm it leaves effective_at null rather than stamping it anyway'
);

-- ---- The shared gate predicate refuses an unknown scope ----
-- Every caller of this is a gate. A silent false would mean "not withdrawn", so a typo in an
-- admit RPC or a scope added without updating a caller would let collection continue for an
-- account that HAS withdrawn — failing open on the one predicate the enforcement story rests on.
set local role postgres;
select throws_ok(
  $$ select public.has_withdrawn_processing('a1111111-1111-1111-1111-111111111111', 'everything') $$,
  '22023', null, 'the gate predicate raises on an unknown scope rather than answering false'
);
select throws_ok(
  $$ select public.has_withdrawn_processing('a1111111-1111-1111-1111-111111111111', null) $$,
  '22023', null, 'and on a null scope, which a missing argument would produce'
);

-- ---- An operator receipt EARLIER than an existing row moves the clock back ----
-- The mirror of the receipt-time fix. A user taps the in-app control on Monday; their email,
-- sent on Friday, is read by an operator afterwards. The row already exists, so `do nothing`
-- discarded the Friday receipt and started the 45-day period GOO-668 counts from receipt three
-- days late. `least` keeps the earliest request, which can only lengthen the window the user is
-- owed.
set local role postgres;
select public.operator_withdraw_account_processing(
  'b2222222-2222-2222-2222-222222222222', 'collection', 'ticket 43', now() - interval '9 days',
  'goodparts');
select is(
  (select requested_at from public.processing_withdrawals
    where user_id = 'b2222222-2222-2222-2222-222222222222'
      and scope = 'collection' and reinstated_at is null)::date,
  (now() - interval '9 days')::date,
  'an operator receipt earlier than the existing row moves requested_at back to it'
);

-- And not the other way. A later receipt must never shorten the window.
select public.operator_withdraw_account_processing(
  'b2222222-2222-2222-2222-222222222222', 'collection', 'ticket 44', now(), 'goodparts');
select is(
  (select requested_at from public.processing_withdrawals
    where user_id = 'b2222222-2222-2222-2222-222222222222'
      and scope = 'collection' and reinstated_at is null)::date,
  (now() - interval '9 days')::date,
  'a later operator receipt leaves the earlier requested_at alone'
);

-- The note already on the row survives. This row was opened with 'ticket 41' far above, and
-- neither of the two operator requests just made ('ticket 43', 'ticket 44') replaces it —
-- coalesce fills an absent note rather than overwriting a present one, so the reference that
-- opened the episode stays the one on the evidence trail.
select is(
  (select note from public.processing_withdrawals
    where user_id = 'b2222222-2222-2222-2222-222222222222'
      and scope = 'collection' and reinstated_at is null),
  'ticket 41',
  'the note that opened the episode survives later operator requests'
);

select * from finish();
rollback;
