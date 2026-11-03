-- The Roster joins the consent ledger's app registry and delete_app_data (goodparts-uxd).
--
-- This file guarantees:
--   * the five registry CHECKs admit 'roster' and still refuse an unknown app;
--   * delete_app_data('roster') from a Roster session deletes nothing and returns empty rows,
--     leaving the caller's GoodParts and account rows alone;
--   * revoke_analytics_consent and revoke_consent('analytics') accept 'roster';
--   * grant_consent for 'roster' is still refused: no disclosure row is seeded (no copy yet);
--   * revoke_consent('collection', 'roster') is still refused by withdraw_account_processing,
--     whose app list goodparts-3gt.1 widens. That bead flips this assertion.
-- withdrawals_by_app_test.sql holds the five CHECKs equal; delete_app_data_covers_every_account
-- _table_test.sql holds delete_app_data's list and per-app functions to the registry.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0b5c0000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'roster-uxd@test.dev', now(), now(), false);

insert into public.profiles (user_id) values ('0b5c0000-0000-0000-0000-0000000000a1') on conflict (user_id) do nothing;
insert into public.parts (user_id, name, canonical_name)
values ('0b5c0000-0000-0000-0000-0000000000a1', 'Critic', 'critic');

-- ---- The registry CHECKs ----
create function pg_temp.check_def(p_table text, p_name text) returns text language sql as $$
  select pg_get_constraintdef(c.oid) from pg_constraint c
   where c.conrelid = ('public.' || p_table)::regclass and c.conname = p_name;
$$;

select ok(pg_temp.check_def('consent_disclosures', 'consent_disclosures_app_check') like '%''roster''%',
  'consent_disclosures admits roster');
select ok(pg_temp.check_def('consents', 'consents_app_check') like '%''roster''%',
  'consents admits roster');
select ok(pg_temp.check_def('security_notices', 'security_notices_app_check') like '%''roster''%',
  'security_notices admits roster');
select ok(pg_temp.check_def('processing_withdrawals', 'processing_withdrawals_app_check') like '%''roster''%',
  'processing_withdrawals admits roster');
select ok(pg_temp.check_def('rights_request_withdrawal_history', 'rights_request_withdrawal_history_app_check') like '%''roster''%',
  'rights_request_withdrawal_history admits roster');
select is((select count(*)::int from pg_constraint c
            where c.conrelid = 'public.consents'::regclass
              and c.conname = 'consents_app_check' and c.convalidated), 1,
  'the replaced CHECK is validated');
select throws_ok(
  $$ insert into public.consent_disclosures (kind, app, version, text_sha256)
     values ('analytics', 'photos', 'v1', repeat('a', 64)) $$,
  '23514', null, 'an unknown app is still refused by the registry');

-- ---- delete_app_data('roster') ----
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"0b5c0000-0000-0000-0000-0000000000a1","role":"authenticated","app":"roster"}';
select is(public.delete_app_data('roster'),
  '{"app": "roster", "rows": {}, "residue": 0}'::jsonb,
  'a Roster session deletes its app data: nothing is stored, so the rows are empty');
reset role;
select is((select count(*)::int from public.parts where user_id = '0b5c0000-0000-0000-0000-0000000000a1')
          + (select count(*)::int from public.profiles where user_id = '0b5c0000-0000-0000-0000-0000000000a1'),
  2, 'the Roster delete leaves the GoodParts and account rows alone');
select is((select count(*)::int from information_schema.role_routine_grants
            where routine_schema = 'public' and routine_name = 'delete_app_data_roster'
              and grantee in ('PUBLIC', 'anon', 'authenticated', 'service_role')), 0,
  'delete_app_data_roster is reachable only through delete_app_data');

-- ---- Revoking and granting ----
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"0b5c0000-0000-0000-0000-0000000000a1","role":"authenticated","app":"roster"}';
select lives_ok($$ select public.revoke_analytics_consent('roster', null) $$,
  'revoke_analytics_consent accepts roster');
select lives_ok($$ select public.revoke_consent('analytics', 'roster') $$,
  'revoke_consent(analytics) accepts roster');
select throws_ok(
  $$ select public.grant_consent('analytics', 'roster', 'v1', repeat('a', 64), 'app_onboarding', 'analytics:r1:1', now()) $$,
  '22023', 'unknown_consent_disclosure',
  'a roster grant is refused: no disclosure is seeded until its wording is approved');
select throws_ok($$ select public.revoke_consent('collection', 'roster') $$, '22023', 'unknown_withdrawal_app',
  'revoke_consent(collection) for roster still goes through the four-app withdrawal (goodparts-3gt.1)');
-- A session with no app claim, so the p_app list (not require_app_arg) does the refusing.
set local "request.jwt.claims" = '{"sub":"0b5c0000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select throws_ok($$ select public.revoke_consent('analytics', 'photos') $$, '22023', 'unknown_consent_app',
  'an unknown app is still refused');
reset role;

select * from finish();
rollback;
