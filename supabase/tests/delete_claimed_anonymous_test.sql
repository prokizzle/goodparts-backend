-- delete_claimed_anonymous_accounts: the journal written before signing in goes when the
-- account it was owed to is deleted (GOO-580).
--
-- Deleting a destination account cascades only that account's own rows. account_merge_claims
-- has an FK on anon_user_id, not on any destination, so a pending claim cascades nothing: the
-- anonymous source account and every entry in it survive, owned by a uid no session will ever
-- hold again, and the device keeps a claim bound to a destination that no longer exists.
-- The user asked for their data to be deleted and the journal they wrote before signing in
-- stayed on the server.
--
-- delete_account cannot fix this alone. The claim row records anon_user_id only; which
-- destination it was minted for lives on the device, so the server cannot tell which
-- anonymous accounts belonged to the caller. The token is the authorisation, so the client
-- presents it — the same way claim_anonymous_data is authorised.

begin;
select plan(22);

-- Alice (permanent, about to delete) and two anonymous sources: one she holds a claim for,
-- one she does not. Mallory is another permanent user with her own claim.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now(), false),
  ('c3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('d4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'mallory@test.dev', now(), now(), false);

-- The pre-sign-in journal: entries under each anonymous account.
insert into public.entries (id, user_id, transcript, status, transcript_provider_id)
values
  ('e0000000-0000-0000-0000-00000000000c', 'c3333333-3333-3333-3333-333333333333',
   'written before signing in', 'enriched', 'aai-anon-1'),
  ('e0000000-0000-0000-0000-00000000000d', 'd4444444-4444-4444-4444-444444444444',
   'someone else''s anonymous journal', 'enriched', null);

-- Audio the anonymous account never had purged — the client purge only ever runs against the
-- session it is signed in as, which is never this one.
insert into storage.objects (bucket_id, name, owner) values
  ('entry-audio', 'c3333333-3333-3333-3333-333333333333/anon.wav',
   'c3333333-3333-3333-3333-333333333333');

-- Alice's deferred claim, and Mallory's.
insert into public.account_merge_claims (token, anon_user_id)
values
  ('11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'c3333333-3333-3333-3333-333333333333'),
  ('22222222-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'd4444444-4444-4444-4444-444444444444');

-- ---- Alice redeems her claim for deletion rather than for merging ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.delete_claimed_anonymous_accounts(array['11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa']::uuid[]) $$,
  'a caller holding the token can erase the anonymous source account'
);

set local role postgres;
select is((select count(*)::int from auth.users where id = 'c3333333-3333-3333-3333-333333333333'),
          0, 'the anonymous source account is gone');
select is((select count(*)::int from public.entries where user_id = 'c3333333-3333-3333-3333-333333333333'),
          0, 'the journal written before signing in is gone with it');

-- Its downstream artifacts are registered under the DESTINATION uid so delete_account's
-- residue count is complete on a retry after erase commits and delete_account fails.
select is((select count(*)::int from public.deletion_register
           where user_id = 'a1111111-1111-1111-1111-111111111111'
             and artifact_kind = 'assemblyai_transcript'),
          1, 'the anonymous account''s remote transcript is registered under the destination');
select is((select count(*)::int from public.deletion_register
           where user_id = 'a1111111-1111-1111-1111-111111111111'
             and artifact_kind = 'storage_object'),
          1, 'the anonymous account''s unpurged audio is registered under the destination');
select ok(
  not exists (
    select 1 from public.deletion_register
     where user_id = 'c3333333-3333-3333-3333-333333333333'
       -- The entry residue only. The vendor record the auth.users trigger writes for the
       -- source's own RevenueCat customer (GOO-867) is keyed under the source on purpose:
       -- it is not residue delete_account reports to the user.
       and artifact_kind not in ('posthog_person', 'revenuecat_subscriber')
  ),
  'anonymous-source residue is not keyed under the deleted anonymous uid, so delete_account sees it on retry');

-- The claim row outlives the user since GOO-545 (anon_user_id is ON DELETE SET NULL), but
-- with no source left it can never be redeemed against a resurrected account:
-- claim_anonymous_data refuses a claim without one (claim_keeps_consumed_rows_test).
select is((select anon_user_id from public.account_merge_claims
           where token = '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
          null::uuid, 'the claim row no longer names the erased account');

-- ---- Someone else's claim is not a key to their data ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.delete_claimed_anonymous_accounts(array['99999999-9999-9999-9999-999999999999']::uuid[]) $$,
  'an unknown token is a no-op rather than an error, so deletion is never blocked by it'
);
-- The return shape is what lets the client clear the RIGHT local claims. A no-op token must
-- NOT come back, or the device drops its only handle on a journal still sitting on the server.
-- Every presented token gets an answer, and the answer says what the client must do with it.
select is(
  (select status from public.delete_claimed_anonymous_accounts(
     array['99999999-9999-9999-9999-999999999999']::uuid[])),
  'absent', 'an unknown token comes back absent: nothing to redeem, safe for the client to drop');

set local role postgres;
select is((select count(*)::int from auth.users where id = 'd4444444-4444-4444-4444-444444444444'),
          1, 'an anonymous account whose token was not presented is untouched');
select is((select count(*)::int from public.entries where user_id = 'd4444444-4444-4444-4444-444444444444'),
          1, 'and its journal is untouched');

-- ---- A permanent account can never be deleted through this path ----
insert into public.account_merge_claims (token, anon_user_id)
values ('33333333-cccc-cccc-cccc-cccccccccccc', 'b2222222-2222-2222-2222-222222222222');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.delete_claimed_anonymous_accounts(array['33333333-cccc-cccc-cccc-cccccccccccc']::uuid[]) $$,
  'a token pointing at a permanent account does not raise'
);
select is(
  (select status from public.delete_claimed_anonymous_accounts(
     array['33333333-cccc-cccc-cccc-cccccccccccc']::uuid[])),
  'retained',
  'a token naming a permanent account is RETAINED, not silently dropped');
set local role postgres;
select is((select count(*)::int from auth.users where id = 'b2222222-2222-2222-2222-222222222222'),
          1, 'a permanent account is never deleted through the claim path, token or not');

-- Caller pinning and source-account serialisation, asserted on the function body.
--
-- pgTAP runs a single session in one transaction, so neither a mid-flight session change nor
-- a concurrent submit_entry against the source account is reachable by behavioural assertion
-- here. Both are security properties, so pin them against the source instead. Comments are
-- stripped before matching, so this prose cannot satisfy the assertions.
set local role postgres;
create temp table erase_body on commit drop as
  select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g') as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'delete_claimed_anonymous_accounts';

select ok(
  (select src ~ 'assert_expected_caller' from erase_body),
  'delete_claimed_anonymous_accounts pins the expected caller'
);
select ok(
  (select src ~ 'lock_account_for_write' from erase_body),
  'delete_claimed_anonymous_accounts locks the source account before reading its artifacts'
);
select ok(
  (select strpos(src, 'lock_account_for_write') < strpos(src, 'insert into public.deletion_register')
     from erase_body),
  'the source lock precedes the artifact registration it protects'
);

-- An expired claim is the case that stranded a journal permanently. The row still exists and
-- the source is still on the server, so the token is the only handle anyone has on it: if the
-- client discards it during deletion, pendingClaimDecision later sees a destination uid that
-- no longer exists and holds forever with nothing left to redeem.
set local role postgres;
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('e1110000-0000-0000-0000-00000000e111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'expired@test.dev', now(), now(), true);
insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('e1110000-0000-0000-0000-00000000c111', 'e1110000-0000-0000-0000-00000000e111',
        now() - public.merge_claim_ttl() - interval '1 minute');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select status from public.delete_claimed_anonymous_accounts(
     array['e1110000-0000-0000-0000-00000000c111']::uuid[])),
  'retained',
  'an expired claim is retained, so the device keeps the only handle on that journal');

set local role postgres;
select is(
  (select count(*)::int from auth.users where id = 'e1110000-0000-0000-0000-00000000e111'),
  1, 'and its anonymous account is untouched');

-- One call, several tokens, each answered independently.
set local role authenticated;
select is(
  (select count(*)::int from public.delete_claimed_anonymous_accounts(
     array['99999999-9999-9999-9999-999999999999',
           'e1110000-0000-0000-0000-00000000c111']::uuid[])),
  2, 'every presented token gets exactly one row back');

-- The two guards a single session in one transaction cannot stage, pinned on the body.
-- Comments are stripped first, so the prose above cannot satisfy them.
set local role postgres;
create temp table erase_src on commit drop as
  select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g') as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'delete_claimed_anonymous_accounts';

-- Lock ORDER against claim_anonymous_data, which takes the claim `for update` and THEN the
-- account lock. Taking them the other way round here deadlocked a confirmed account deletion
-- against a concurrent redemption.
select ok(
  (select strpos(src, 'for update') > 0 and
          strpos(src, 'for update') < strpos(src, 'lock_account_for_write') from erase_src),
  'the claim rows are locked before any source-account lock, matching claim_anonymous_data');

-- is_anonymous is re-read AFTER the lock. The pre-lock read happened before this call could
-- have blocked, and claim_anonymous_data takes the same lock — so it can have linked the
-- source to a permanent account and committed while this one waited.
-- Anchored on the ASSIGNMENT, not on the identifier: v_still_anon is first mentioned in the
-- DECLARE block, which precedes everything and would satisfy a naive ordering check.
select ok(
  (select strpos(src, 'lock_account_for_write') <
          strpos(src, 'into v_still_anon')
     and strpos(src, 'into v_still_anon') < strpos(src, 'delete from auth.users')
     from erase_src),
  'is_anonymous is re-read after the source lock and before the delete it guards');

select * from finish();
rollback;
