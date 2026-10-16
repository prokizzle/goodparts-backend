-- Withdrawals of consent are keyed by (account, app) (GOO-836, ADR 021 D3).
--
-- One auth.users row can hold data from every app (ADR 021 D1). Before GOO-836,
-- processing_withdrawals had no app column, so a withdrawal recorded for one app either applied
-- to every app (the consent ledger's stamp, revoke_consent) or to none but GoodParts (every gate).
-- This file guarantees:
--   * the column: app, default 'goodparts', constrained to the same registry as consents,
--     consent_disclosures, security_notices and delete_app_data; one active episode per
--     (account, app, scope);
--   * the old signatures mean GoodParts: has_withdrawn_processing(uuid, text), the account
--     holder's withdraw/reinstate(text), current_processing_withdrawals() and
--     active_processing_withdrawals(uuid), so every GoodParts gate, the worker, the connector and
--     shipped app bundles keep their behaviour and ignore other apps' withdrawals;
--   * the new overloads name the app; withdraw_processing_all_apps withdraws for every app at
--     once; the operator must name an app or 'all';
--   * BecomingOne's and Shanks' per-user tables refuse INSERT and UPDATE while that app's
--     collection is withdrawn, and only that app's (a Shanks-only withdrawal is tested on its own,
--     and each policy's predicate names its own app); SELECT and DELETE stay open;
--   * the consent ledger narrows to the app: a withdrawal stamps only that app's grants, and
--     grant_consent refuses only for that app;
--   * claim_anonymous_data carries app when it moves withdrawals, with rows from more than one
--     app on both sides, and absorbs an anonymous episode only into the destination's episode of
--     the same app (never back-dating another app's withdrawal);
--   * delete_app_data(p_app) deletes no consent or withdrawal row, so an app's own gate still
--     refuses after its data is deleted;
--   * delete_account keeps app in rights_request_withdrawal_history.
begin;
select plan(110);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- 1: one app at a time, then reinstate. 2: every app at once. 3: the operator.
  ('a8360000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-1@test.dev', now(), now(), false),
  ('a8360000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-2@test.dev', now(), now(), false),
  ('a8360000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-3@test.dev', now(), now(), false),
  -- 4: the consent ledger. 5: superseded grants.
  ('a8360000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-4@test.dev', now(), now(), false),
  ('a8360000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-5@test.dev', now(), now(), false),
  -- Claims: 6 rows from two apps on both sides, 7 no collision, 8 carried consents.
  ('a8360000-0000-0000-0000-0000000000a6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon836-6@test.dev', now(), now(), true),
  ('a8360000-0000-0000-0000-0000000000d6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest836-6@test.dev', now(), now(), false),
  ('a8360000-0000-0000-0000-0000000000a7', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon836-7@test.dev', now(), now(), true),
  ('a8360000-0000-0000-0000-0000000000d7', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest836-7@test.dev', now(), now(), false),
  ('a8360000-0000-0000-0000-0000000000a8', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon836-8@test.dev', now(), now(), true),
  ('a8360000-0000-0000-0000-0000000000d8', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest836-8@test.dev', now(), now(), false),
  -- 9: the same non-GoodParts app active on both sides, beside a GoodParts episode.
  ('a8360000-0000-0000-0000-0000000000a9', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon836-9@test.dev', now(), now(), true),
  ('a8360000-0000-0000-0000-0000000000d9', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest836-9@test.dev', now(), now(), false),
  -- 9: delete_app_data. 10: delete_account.
  ('a8360000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-9@test.dev', now(), now(), false),
  ('a8360000-0000-0000-0000-000000000010', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-10@test.dev', now(), now(), false),
  -- 11: Shanks alone.
  ('a8360000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u836-11@test.dev', now(), now(), false);

-- Disclosures for both apps, published well before this transaction, so a grant can be dated
-- before a withdrawal.
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values
  ('collection', 'goodparts',   'test-836', repeat('1', 64), now() - interval '30 days'),
  ('collection', 'becomingone', 'test-836', repeat('2', 64), now() - interval '30 days');

create function pg_temp.as_user(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
grant execute on function pg_temp.as_user(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. The column
-- ---------------------------------------------------------------------------
select is(
  (select column_default from information_schema.columns
    where table_schema = 'public' and table_name = 'processing_withdrawals' and column_name = 'app'),
  '''goodparts''::text', 'processing_withdrawals.app defaults to goodparts');
select is(
  (select is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'processing_withdrawals' and column_name = 'app'),
  'NO', 'processing_withdrawals.app is not null');
select throws_ok(
  $$ insert into public.processing_withdrawals (user_id, app, scope, requested_by)
     values ('a8360000-0000-0000-0000-000000000003', 'nope', 'collection', 'operator') $$,
  '23514', null, 'an app outside the registry is refused by the CHECK');
select ok(
  (select pg_get_constraintdef(oid) from pg_constraint where conname = 'consents_app_check')
  = all (select pg_get_constraintdef(oid) from pg_constraint
          where conname in ('consent_disclosures_app_check', 'security_notices_app_check',
                            'processing_withdrawals_app_check',
                            'rights_request_withdrawal_history_app_check')),
  'the app CHECK on processing_withdrawals and the history matches the registry on consents');
select is(
  (select count(*)::int from pg_constraint
    where conname in ('processing_withdrawals_app_check', 'rights_request_withdrawal_history_app_check')
      and convalidated),
  2, 'both app CHECKs are validated');
select is(
  (select pg_get_indexdef(i.indexrelid) from pg_index i
    where i.indexrelid = 'public.processing_withdrawals_active_app_scope'::regclass),
  'CREATE UNIQUE INDEX processing_withdrawals_active_app_scope ON public.processing_withdrawals USING btree (user_id, app, scope) WHERE (reinstated_at IS NULL)',
  'one active episode per account, app and scope');
select is(to_regclass('public.processing_withdrawals_active_scope'), null,
  'the per-account index that refused a second app is gone');

-- ---------------------------------------------------------------------------
-- 2. One app at a time (account 1)
-- ---------------------------------------------------------------------------
-- A reflection written before any withdrawal, for the UPDATE and DELETE checks.
insert into public.reflections (id, user_id, lesson_id, body)
values ('b8360000-0000-0000-0000-000000000001', 'a8360000-0000-0000-0000-000000000001', 'l1', 'before');
insert into public.reflections (id, user_id, lesson_id, body)
values ('b8360000-0000-0000-0000-000000000002', 'a8360000-0000-0000-0000-000000000001', 'l2', 'to delete');

set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000001');
select isnt(public.withdraw_account_processing('collection', 'becomingone'), null,
  'withdraw_account_processing(scope, app) records a BecomingOne withdrawal');
select lives_ok($$ select public.withdraw_account_processing('collection', 'becomingone') $$,
  'asking again is not an error');
select throws_ok($$ select public.withdraw_account_processing('collection', 'nope') $$,
  '22023', 'unknown_withdrawal_app', 'an unknown app is refused by name');
select throws_ok($$ select public.withdraw_account_processing('collection', null) $$,
  '22023', 'unknown_withdrawal_app', 'a null app is refused, never read as GoodParts');
reset role;

select results_eq(
  $$ select app, scope, requested_by from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-000000000001' $$,
  $$ values ('becomingone'::text, 'collection'::text, 'account_holder'::text) $$,
  'one BecomingOne row, however often it is asked');
select ok(not public.has_withdrawn_processing('a8360000-0000-0000-0000-000000000001', 'collection'),
  'has_withdrawn_processing(uid, scope) is GoodParts'': a BecomingOne withdrawal does not answer it');
select ok(public.has_withdrawn_processing('a8360000-0000-0000-0000-000000000001', 'collection', 'becomingone'),
  'has_withdrawn_processing(uid, scope, app) answers for the app named');
select ok(not public.has_withdrawn_processing('a8360000-0000-0000-0000-000000000001', 'collection', 'shanks'),
  'and not for another app');
select throws_ok(
  $$ select public.has_withdrawn_processing('a8360000-0000-0000-0000-000000000001', 'collection', 'nope') $$,
  '22023', 'unknown_withdrawal_app', 'the predicate refuses to answer for an unknown app');

set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000001');
-- GoodParts' admit gate ignores another app's withdrawal.
select lives_ok($$ select public.submit_entry('a GoodParts take under a BecomingOne withdrawal') $$,
  'submit_entry admits a take while only BecomingOne is withdrawn');
-- BecomingOne's own tables refuse new writes, and only those.
select throws_ok(
  $$ insert into public.reflections (lesson_id, body) values ('l3', 'after') $$,
  '42501', null, 'a BecomingOne reflection is refused while BecomingOne collection is withdrawn');
select throws_ok(
  $$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('l3', 60, 's-836-1') $$,
  '42501', null, 'a BecomingOne session is refused too');
select throws_ok(
  $$ update public.reflections set body = 'edited' where id = 'b8360000-0000-0000-0000-000000000001' $$,
  '42501', null, 'editing an existing reflection is collection, and is refused');
select is((select body from public.reflections where id = 'b8360000-0000-0000-0000-000000000001'),
  'before', 'reading stays open: withdrawal is not deletion');
select lives_ok(
  $$ delete from public.reflections where id = 'b8360000-0000-0000-0000-000000000002' $$,
  'deleting stays open');
select is((select count(*)::int from public.reflections where id = 'b8360000-0000-0000-0000-000000000002'),
  0, 'and the delete took effect');
-- No client writes Shanks tables since SAT-138, so Shanks' side is read from its own predicate.
select ok(not public.processing_withdrawn_for_me('collection', 'shanks'),
  'BecomingOne''s withdrawal is not Shanks''');

-- Now GoodParts, through the one-argument signature shipped bundles call.
select isnt(public.withdraw_account_processing('collection'), null,
  'withdraw_account_processing(scope) still records a withdrawal');
select throws_ok($$ select public.submit_entry('a take after withdrawing GoodParts') $$,
  'P0001', 'processing_withdrawn', 'submit_entry refuses under a GoodParts withdrawal');
reset role;

select set_eq(
  $$ select app from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-000000000001' and reinstated_at is null $$,
  $$ values ('becomingone'), ('goodparts') $$,
  'the one-argument signature writes GoodParts; two apps hold active collection episodes at once');
select ok(public.has_withdrawn_processing('a8360000-0000-0000-0000-000000000001', 'collection'),
  'has_withdrawn_processing(uid, scope) now answers true');
select throws_ok(
  $$ insert into public.processing_withdrawals (user_id, app, scope, requested_by)
     values ('a8360000-0000-0000-0000-000000000001', 'becomingone', 'collection', 'operator') $$,
  '23505', null, 'a second active episode for the same account, app and scope is refused');

-- The read RPCs. Old signatures: GoodParts only.
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000001');
select results_eq(
  $$ select scope from public.current_processing_withdrawals() $$,
  $$ values ('collection'::text) $$,
  'current_processing_withdrawals() returns GoodParts episodes only');
select results_eq(
  $$ select scope from public.active_processing_withdrawals('a8360000-0000-0000-0000-000000000001'::uuid) $$,
  $$ values ('collection'::text) $$,
  'active_processing_withdrawals(uuid), the connector gate''s read, returns GoodParts episodes only');
select results_eq(
  $$ select scope from public.active_processing_withdrawals() $$,
  $$ values ('collection'::text) $$,
  'the zero-argument compatibility form follows it');
select results_eq(
  $$ select app, scope, requested_by from public.current_processing_withdrawals('becomingone') $$,
  $$ values ('becomingone'::text, 'collection'::text, 'account_holder'::text) $$,
  'current_processing_withdrawals(app) returns the named app''s episodes, with app');
select results_eq(
  $$ select app, scope from public.active_processing_withdrawals('a8360000-0000-0000-0000-000000000001'::uuid, 'becomingone') $$,
  $$ values ('becomingone'::text, 'collection'::text) $$,
  'active_processing_withdrawals(uuid, app) returns the named app''s active episodes');
select throws_ok(
  $$ select * from public.active_processing_withdrawals('a8360000-0000-0000-0000-000000000002'::uuid, 'becomingone') $$,
  '28000', 'session_mismatch', 'active_processing_withdrawals(uuid, app) is pinned to the session');
select throws_ok($$ select * from public.current_processing_withdrawals('nope') $$,
  '22023', 'unknown_withdrawal_app', 'current_processing_withdrawals refuses an unknown app');
reset role;

-- Reinstating BecomingOne lifts BecomingOne alone and replays no GoodParts work.
create temporary table _queues on commit drop as
  select (select count(*) from pgmq.q_entry_pipeline) as pipeline,
         (select count(*) from pgmq.q_transcription) as transcription;
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000001');
select lives_ok($$ select public.reinstate_account_processing('collection', 'becomingone') $$,
  'reinstate_account_processing(scope, app) lifts one app');
select lives_ok($$ insert into public.reflections (lesson_id, body) values ('l4', 'after reinstating') $$,
  'BecomingOne writes again once its own withdrawal is lifted, while GoodParts stays withdrawn');
select throws_ok($$ select public.reinstate_account_processing('collection', 'nope') $$,
  '22023', 'unknown_withdrawal_app', 'reinstate refuses an unknown app');
reset role;
select ok(public.has_withdrawn_processing('a8360000-0000-0000-0000-000000000001', 'collection'),
  'the GoodParts episode is still in force');
select ok((select pipeline = (select count(*) from pgmq.q_entry_pipeline)
              and transcription = (select count(*) from pgmq.q_transcription) from _queues),
  'reinstating another app sends nothing to GoodParts'' queues');

-- ---------------------------------------------------------------------------
-- 3. Every app at once (account 2)
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000002');
create temporary table _all on commit drop as
  select * from public.withdraw_processing_all_apps('collection');
select set_eq($$ select app from _all $$,
  $$ values ('goodparts'), ('becomingone'), ('shanks'), ('simplerituals') $$,
  'withdraw_processing_all_apps returns one row per registry app');
select is((select count(*)::int from public.withdraw_processing_all_apps('collection')), 4,
  'and is idempotent');
select throws_ok(
  $$ insert into public.shanks_meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('s1', 60, 's-836-2') $$,
  '42501', null, 'a Shanks session is refused under a company-wide withdrawal (and by SAT-138''s revoke)');
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('l1', 'x') $$,
  '42501', null, 'a BecomingOne reflection is refused under a company-wide withdrawal');
select throws_ok($$ select public.submit_entry('a take under a company-wide withdrawal') $$,
  'P0001', 'processing_withdrawn', 'submit_entry refuses under a company-wide withdrawal');
select throws_ok($$ select * from public.withdraw_processing_all_apps('nope') $$,
  '22023', 'unknown_withdrawal_scope', 'withdraw_processing_all_apps refuses an unknown scope');
reset role;
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a8360000-0000-0000-0000-000000000002' and reinstated_at is null
      and requested_at = (select min(requested_at) from _all)),
  4, 'one active row per app, each keeping the first request''s time');

-- ---------------------------------------------------------------------------
-- 4. The operator (account 3)
-- ---------------------------------------------------------------------------
select is(to_regprocedure('public.operator_withdraw_account_processing(uuid,text,text,timestamptz)'), null,
  'the four-argument operator signature, which could not name an app, is gone');
select throws_ok(
  $$ select public.operator_withdraw_account_processing(
       'a8360000-0000-0000-0000-000000000003', 'collection', null, null, null) $$,
  '22023', 'unknown_withdrawal_app', 'the operator must name an app or all');
select isnt(
  public.operator_withdraw_account_processing(
    p_uid => 'a8360000-0000-0000-0000-000000000003', p_scope => 'optional_sharing',
    p_note => 'ticket 836-a', p_requested_at => now() - interval '2 days', p_app => 'shanks'),
  null, 'the operator records a withdrawal for one app');
select results_eq(
  $$ select app, scope, requested_by, note from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-000000000003' $$,
  $$ values ('shanks'::text, 'optional_sharing'::text, 'operator'::text, 'ticket 836-a'::text) $$,
  'a named app writes that app alone');
select lives_ok(
  $$ select public.operator_withdraw_account_processing(
       p_uid => 'a8360000-0000-0000-0000-000000000003', p_scope => 'optional_sharing',
       p_note => 'ticket 836-b', p_requested_at => now() - interval '5 days', p_app => 'all') $$,
  'an unscoped request is recorded for every app');
select results_eq(
  $$ select app, requested_at::date, note from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-000000000003' and reinstated_at is null
      order by app $$,
  $$ values ('becomingone'::text, (now() - interval '5 days')::date, 'ticket 836-b'::text),
            ('goodparts', (now() - interval '5 days')::date, 'ticket 836-b'),
            ('shanks', (now() - interval '5 days')::date, 'ticket 836-a'),
            ('simplerituals', (now() - interval '5 days')::date, 'ticket 836-b') $$,
  'all fans out to every app; the earlier receipt wins per app and an existing note is kept');
select lives_ok(
  $$ select public.operator_withdraw_account_processing(
       p_uid => 'a8360000-0000-0000-0000-000000000003', p_scope => 'optional_sharing',
       p_note => null, p_requested_at => now() - interval '9 days', p_app => 'goodparts') $$,
  'an earlier receipt for one app');
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a8360000-0000-0000-0000-000000000003' and reinstated_at is null
      and requested_at::date = (now() - interval '9 days')::date),
  1, 'moves that app''s episode back, and no other');
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000003');
select throws_ok(
  $$ select public.operator_withdraw_account_processing(
       'a8360000-0000-0000-0000-000000000001', 'collection', null, null, 'all') $$,
  '42501', null, 'a client cannot call the operator path');
reset role;

-- ---------------------------------------------------------------------------
-- 5. The consent ledger (accounts 4 and 5)
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000004');
create temporary table _g4 on commit drop as
  select public.grant_consent('collection', 'goodparts', 'test-836', null, 'app_settings', 'gp-4', now()) as gp,
         public.grant_consent('collection', 'becomingone', 'test-836', null, 'app_settings', 'bo-4', now()) as bo;
select lives_ok($$ select public.revoke_consent('collection', 'becomingone') $$,
  'revoke_consent(collection, becomingone) withdraws BecomingOne');
reset role;
select results_eq(
  $$ select app, scope from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-000000000004' $$,
  $$ values ('becomingone'::text, 'collection'::text) $$,
  'revoke_consent creates a withdrawal for the app it names, and no other');
select is(
  (select revoked_by from public.consents where id = (select (bo->>'id')::bigint from _g4)),
  'withdrawal', 'the BecomingOne grant is stamped by the BecomingOne withdrawal');
select is(
  (select revoked_at from public.consents where id = (select (gp->>'id')::bigint from _g4)),
  null, 'the GoodParts grant stays live');
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000004');
select throws_ok(
  $$ select public.grant_consent('collection', 'becomingone', 'test-836', null, 'app_settings', 'bo-4b', now()) $$,
  'P0001', 'processing_withdrawn', 'grant_consent refuses BecomingOne while BecomingOne is withdrawn');
reset role;

-- Superseded grants are per app too: a grant dated before a reinstated withdrawal of ANOTHER app
-- is not older than any withdrawal of its own.
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000005');
select public.withdraw_account_processing('collection', 'becomingone');
select public.reinstate_account_processing('collection', 'becomingone');
select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', 'test-836', null, 'app_settings', 'gp-5',
       now() - interval '1 day') $$,
  'a GoodParts grant older than a BecomingOne withdrawal is accepted');
select throws_ok(
  $$ select public.grant_consent('collection', 'becomingone', 'test-836', null, 'app_settings', 'bo-5',
       now() - interval '1 day') $$,
  'P0001', 'processing_withdrawn', 'a BecomingOne grant older than a BecomingOne withdrawal is superseded');
select public.withdraw_account_processing('collection');
select lives_ok(
  $$ select public.grant_consent('collection', 'becomingone', 'test-836', null, 'app_settings', 'bo-5b', now()) $$,
  'a fresh BecomingOne grant is accepted while GoodParts is withdrawn');
reset role;
select is(
  (select revoked_at from public.consents
    where user_id = 'a8360000-0000-0000-0000-000000000005' and client_key = 'gp-5'),
  now(), 'the GoodParts withdrawal stamps the GoodParts grant');
select is(
  (select revoked_at from public.consents
    where user_id = 'a8360000-0000-0000-0000-000000000005' and client_key = 'bo-5b'),
  null, 'and not the BecomingOne grant');

-- ---------------------------------------------------------------------------
-- 6. The claim carries app
-- ---------------------------------------------------------------------------
-- 6: both sides hold rows from two apps. The anonymous GoodParts request is the earlier one.
insert into public.processing_withdrawals
  (id, user_id, app, scope, requested_at, requested_by, note, effective_at, unerased_vendor_copies,
   reinstated_at)
overriding system value
values
  (836601, 'a8360000-0000-0000-0000-0000000000a6', 'goodparts', 'collection', '2026-09-01 08:00+00',
   'operator', 'ticket-836-anon', '2026-09-01 09:00+00', 0, null),
  (836602, 'a8360000-0000-0000-0000-0000000000a6', 'becomingone', 'collection', '2026-09-02 08:00+00',
   'account_holder', null, null, null, null),
  (836603, 'a8360000-0000-0000-0000-0000000000a6', 'goodparts', 'collection', '2026-08-01 08:00+00',
   'account_holder', null, null, null, '2026-08-05 08:00+00'),
  (836604, 'a8360000-0000-0000-0000-0000000000a6', 'becomingone', 'collection', '2026-08-02 08:00+00',
   'account_holder', null, null, null, '2026-08-06 08:00+00'),
  (836611, 'a8360000-0000-0000-0000-0000000000d6', 'goodparts', 'collection', '2026-09-10 08:00+00',
   'account_holder', null, '2026-09-10 09:00+00', 0, null),
  -- 7: anonymous BecomingOne only, destination GoodParts only.
  (836701, 'a8360000-0000-0000-0000-0000000000a7', 'becomingone', 'collection', '2026-09-03 08:00+00',
   'account_holder', null, null, null, null),
  (836711, 'a8360000-0000-0000-0000-0000000000d7', 'goodparts', 'collection', '2026-09-04 08:00+00',
   'account_holder', null, null, null, null),
  -- 8: the destination has withdrawn BecomingOne only.
  (836811, 'a8360000-0000-0000-0000-0000000000d8', 'becomingone', 'collection', '2026-09-05 08:00+00',
   'account_holder', null, null, null, null),
  -- 9: BecomingOne active on both sides (the anonymous request is earlier); the destination also
  -- holds a later GoodParts episode that the anonymous BecomingOne one must not touch.
  (836901, 'a8360000-0000-0000-0000-0000000000a9', 'becomingone', 'collection', '2026-09-06 08:00+00',
   'operator', 'ticket-836-9', null, null, null),
  (836911, 'a8360000-0000-0000-0000-0000000000d9', 'becomingone', 'collection', '2026-09-07 08:00+00',
   'account_holder', null, null, null, null),
  (836912, 'a8360000-0000-0000-0000-0000000000d9', 'goodparts', 'collection', '2026-09-08 08:00+00',
   'account_holder', null, null, null, null);

-- 8: the anonymous journal granted both apps before signing in.
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-0000000000a8');
select public.grant_consent('collection', 'goodparts', 'test-836', null, 'app_settings', 'gp-8', now());
select public.grant_consent('collection', 'becomingone', 'test-836', null, 'app_settings', 'bo-8', now());
reset role;

create function pg_temp.claim(p_anon uuid, p_dest uuid) returns void language plpgsql as $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_anon, 'role', 'authenticated')::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_dest, 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;
grant execute on function pg_temp.claim(uuid, uuid) to authenticated;

set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8360000-0000-0000-0000-0000000000a6', 'a8360000-0000-0000-0000-0000000000d6') $$,
  'claim 6 succeeds with withdrawals from two apps on both sides');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8360000-0000-0000-0000-0000000000a7', 'a8360000-0000-0000-0000-0000000000d7') $$,
  'claim 7 succeeds with a different app withdrawn on each side');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8360000-0000-0000-0000-0000000000a8', 'a8360000-0000-0000-0000-0000000000d8') $$,
  'claim 8 succeeds with grants for two apps');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8360000-0000-0000-0000-0000000000a9', 'a8360000-0000-0000-0000-0000000000d9') $$,
  'claim 9 succeeds with BecomingOne active on both sides');
reset role;

select results_eq(
  $$ select id, requested_at, requested_by, note, effective_at, unerased_vendor_copies
       from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-0000000000d6' and app = 'goodparts' and reinstated_at is null $$,
  $$ values (836611::bigint, '2026-09-01 08:00+00'::timestamptz, 'operator'::text, 'ticket-836-anon'::text,
             null::timestamptz, null::integer) $$,
  'GoodParts on both sides: the destination''s row absorbs the earlier anonymous GoodParts request');
select results_eq(
  $$ select requested_at, requested_by, effective_at from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-0000000000d6' and app = 'becomingone' and reinstated_at is null $$,
  $$ values ('2026-09-02 08:00+00'::timestamptz, 'account_holder'::text, null::timestamptz) $$,
  'the anonymous BecomingOne episode is carried as BecomingOne, not folded into GoodParts');
select is(
  (select count(*)::int from public.processing_withdrawals where id in (836601, 836602)),
  0, 'the anonymous active episodes do not survive under their old ids');
select set_eq(
  $$ select id, app from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-0000000000d6' and reinstated_at is not null $$,
  $$ values (836603::bigint, 'goodparts'::text), (836604::bigint, 'becomingone'::text) $$,
  'history moves with its app');
select ok(public.has_withdrawn_processing('a8360000-0000-0000-0000-0000000000d6', 'collection', 'becomingone'),
  'the destination is withdrawn from BecomingOne after the claim');
select set_eq(
  $$ select app from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-0000000000d7' and reinstated_at is null $$,
  $$ values ('goodparts'), ('becomingone') $$,
  'no collision: the destination keeps its GoodParts episode and gains the BecomingOne one');
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a8360000-0000-0000-0000-0000000000d7' and app = 'goodparts' and id = 836711),
  1, 'the destination''s own GoodParts episode keeps its id');
select is(
  (select requested_at from public.processing_withdrawals where id = 836711),
  '2026-09-04 08:00+00'::timestamptz,
  'and its own date: the earlier anonymous BecomingOne request does not back-date GoodParts''');
select results_eq(
  $$ select id, requested_at, requested_by, note from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-0000000000d9' and app = 'becomingone' and reinstated_at is null $$,
  $$ values (836911::bigint, '2026-09-06 08:00+00'::timestamptz, 'operator'::text, 'ticket-836-9'::text) $$,
  'BecomingOne on both sides: the destination''s BecomingOne row absorbs the earlier anonymous request');
select results_eq(
  $$ select id, requested_at, requested_by, note from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-0000000000d9' and app = 'goodparts' and reinstated_at is null $$,
  $$ values (836912::bigint, '2026-09-08 08:00+00'::timestamptz, 'account_holder'::text, null::text) $$,
  'and the destination''s GoodParts row is untouched by it');
select is(
  (select revoked_by from public.consents
    where user_id = 'a8360000-0000-0000-0000-0000000000a8' and client_key = 'bo-8'),
  'withdrawal', 'a carried BecomingOne grant is stamped by the destination''s BecomingOne withdrawal');
select is(
  (select revoked_at from public.consents
    where user_id = 'a8360000-0000-0000-0000-0000000000a8' and client_key = 'gp-8'),
  null, 'a carried GoodParts grant is not');
select is(
  (select carried_to from public.consents
    where user_id = 'a8360000-0000-0000-0000-0000000000a8' and client_key = 'gp-8'),
  'a8360000-0000-0000-0000-0000000000d8'::uuid, 'and is linked to the destination');

-- ---------------------------------------------------------------------------
-- 7. delete_app_data keeps consents and withdrawals (account 9)
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000009');
select public.grant_consent('collection', 'goodparts', 'test-836', null, 'app_settings', 'gp-9', now());
select public.grant_consent('collection', 'becomingone', 'test-836', null, 'app_settings', 'bo-9', now());
select public.withdraw_account_processing('collection', 'becomingone');
select public.withdraw_account_processing('optional_sharing', 'goodparts');
select lives_ok($$ select public.delete_app_data('becomingone') $$, 'BecomingOne''s data is deleted');
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('l1', 'x') $$,
  '42501', null, 'BecomingOne''s gate still refuses after its data is deleted');
select lives_ok($$ select public.withdraw_account_processing('collection') $$,
  'GoodParts collection withdrawn too');
select lives_ok($$ select public.delete_app_data('goodparts') $$, 'GoodParts'' data is deleted');
select throws_ok($$ select public.submit_entry('a take after deleting GoodParts data') $$,
  'P0001', 'processing_withdrawn', 'GoodParts'' admit gate still refuses after its data is deleted');
reset role;
select set_eq(
  $$ select app, scope from public.processing_withdrawals
      where user_id = 'a8360000-0000-0000-0000-000000000009' and reinstated_at is null $$,
  $$ values ('becomingone', 'collection'), ('goodparts', 'optional_sharing'), ('goodparts', 'collection') $$,
  'delete_app_data deleted no withdrawal of either app');
select is(
  (select count(*)::int from public.consents where user_id = 'a8360000-0000-0000-0000-000000000009'),
  2, 'and no consent row of either app');

-- ---------------------------------------------------------------------------
-- 8. delete_account keeps app in the history (account 10)
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000010');
select public.withdraw_account_processing('collection', 'shanks');
select lives_ok($$ select public.delete_account() $$, 'the account is deleted');
reset role;
select results_eq(
  $$ select app, scope from public.rights_request_withdrawal_history
      where account_uid = 'a8360000-0000-0000-0000-000000000010' $$,
  $$ values ('shanks'::text, 'collection'::text) $$,
  'the retained history names the app');
select is(
  (select column_default from information_schema.columns
    where table_schema = 'public' and table_name = 'rights_request_withdrawal_history'
      and column_name = 'app'),
  '''goodparts''::text', 'history rows retained before GOO-836 read as GoodParts');

-- ---------------------------------------------------------------------------
-- 9. The RLS helper
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000002');
select ok(public.processing_withdrawn_for_me('collection', 'shanks'),
  'processing_withdrawn_for_me answers for the session''s own account');
select pg_temp.as_user('a8360000-0000-0000-0000-000000000004');
select ok(not public.processing_withdrawn_for_me('collection', 'shanks'),
  'and for another session, about that session''s account');
select throws_ok($$ select public.processing_withdrawn_for_me('collection', 'nope') $$,
  '22023', 'unknown_withdrawal_app', 'it refuses an unknown app');
reset role;
select set_eq(
  $$ select tablename::text, policyname::text, cmd::text, permissive::text from pg_policies
      where schemaname = 'public' and policyname like '%collection_withdrawn%' $$,
  $$ values
       ('reflections', 'reflections_insert_collection_withdrawn', 'INSERT', 'RESTRICTIVE'),
       ('reflections', 'reflections_update_collection_withdrawn', 'UPDATE', 'RESTRICTIVE'),
       ('meditation_sessions', 'meditation_sessions_insert_collection_withdrawn', 'INSERT', 'RESTRICTIVE'),
       ('meditation_sessions', 'meditation_sessions_update_collection_withdrawn', 'UPDATE', 'RESTRICTIVE'),
       ('shanks_reflections', 'shanks_reflections_insert_collection_withdrawn', 'INSERT', 'RESTRICTIVE'),
       ('shanks_reflections', 'shanks_reflections_update_collection_withdrawn', 'UPDATE', 'RESTRICTIVE'),
       ('shanks_meditation_sessions', 'shanks_meditation_sessions_insert_collection_withdrawn', 'INSERT', 'RESTRICTIVE'),
       ('shanks_meditation_sessions', 'shanks_meditation_sessions_update_collection_withdrawn', 'UPDATE', 'RESTRICTIVE') $$,
  'each meditation table refuses INSERT and UPDATE through a restrictive policy');

select set_eq(
  $$ select tablename::text, cmd::text,
            (regexp_match(with_check, 'processing_withdrawn_for_me\(''collection''::text, ''([a-z]+)''::text\)'))[1]
       from pg_policies
      where schemaname = 'public' and policyname like '%collection_withdrawn%' $$,
  $$ values
       ('reflections', 'INSERT', 'becomingone'), ('reflections', 'UPDATE', 'becomingone'),
       ('meditation_sessions', 'INSERT', 'becomingone'), ('meditation_sessions', 'UPDATE', 'becomingone'),
       ('shanks_reflections', 'INSERT', 'shanks'), ('shanks_reflections', 'UPDATE', 'shanks'),
       ('shanks_meditation_sessions', 'INSERT', 'shanks'), ('shanks_meditation_sessions', 'UPDATE', 'shanks') $$,
  'each policy''s WITH CHECK reads collection in its own table''s app');

-- ---------------------------------------------------------------------------
-- 10. Shanks alone (account 11)
-- ---------------------------------------------------------------------------
-- Rows written before the withdrawal, for the UPDATE checks. The Shanks rows are seeded by the
-- server: no client writes them since SAT-138, so the Shanks refusals below hold twice over (the
-- withdrawal policy, and no INSERT or UPDATE grant).
insert into public.shanks_reflections (user_id, lesson_id, body)
values ('a8360000-0000-0000-0000-000000000011', 's11', 'before');
insert into public.shanks_meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('a8360000-0000-0000-0000-000000000011', 's11', 60, 's-836-11');
set local role authenticated;
select pg_temp.as_user('a8360000-0000-0000-0000-000000000011');
insert into public.reflections (lesson_id, body) values ('l11', 'before');
insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
values ('l11', 60, 'b-836-11');
select isnt(public.withdraw_account_processing('collection', 'shanks'), null,
  'a Shanks-only collection withdrawal is recorded');
select throws_ok(
  $$ insert into public.shanks_reflections (lesson_id, body) values ('s12', 'after') $$,
  '42501', null, 'a Shanks reflection is refused while Shanks collection is withdrawn');
select throws_ok(
  $$ insert into public.shanks_meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('s12', 60, 's-836-12') $$,
  '42501', null, 'a Shanks session is refused too');
select throws_ok(
  $$ update public.shanks_reflections set body = 'edited' where lesson_id = 's11' $$,
  '42501', null, 'editing a Shanks reflection is refused');
select throws_ok(
  $$ update public.shanks_meditation_sessions set duration_seconds = 90 where client_session_id = 's-836-11' $$,
  '42501', null, 'editing a Shanks session is refused');
select lives_ok(
  $$ insert into public.reflections (lesson_id, body) values ('l12', 'after') $$,
  'a BecomingOne reflection is admitted: Shanks'' withdrawal is not BecomingOne''s');
select lives_ok(
  $$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
     values ('l12', 60, 'b-836-12') $$,
  'a BecomingOne session is admitted');
select lives_ok(
  $$ update public.reflections set body = 'edited' where lesson_id = 'l11' $$,
  'editing a BecomingOne reflection is admitted');
select lives_ok(
  $$ update public.meditation_sessions set duration_seconds = 90 where client_session_id = 'b-836-11' $$,
  'editing a BecomingOne session is admitted');
select lives_ok($$ select public.submit_entry('a GoodParts take under a Shanks withdrawal') $$,
  'submit_entry admits a take while only Shanks is withdrawn');
reset role;
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a8360000-0000-0000-0000-000000000011' and reinstated_at is null),
  1, 'one active episode, Shanks''');

select * from finish();
rollback;
