-- GOO-1017: the PostHog analytics id is per (account, app), so events from two apps that share a
-- sign-in can never be joined by id (GOO-850 decision, 2026-10-08).
--
-- The rules under test:
--   * GoodParts keeps profiles.analytics_id: a goodparts token and an unbound one (every
--     GoodParts build before its session bind) get exactly the id they got before;
--   * every other app gets its own random id, stored in app_analytics_ids, stable per
--     (account, app), different from every other app's and every other account's;
--   * app_analytics_ids is server-only: clients reach it through analytics_identity() alone;
--   * every removal path that registers the GoodParts id registers each per-app id the same
--     way: posthog_person for a permanent account or a self-delete, posthog_person_if_orphan for
--     an operator sweep of an anonymous orphan;
--   * a claimed or erased-on-behalf anonymous source's per-app ids are kept against the
--     destination (claimed_analytics_ids) and registered when the destination goes;
--   * analytics_ids_owned() counts a live per-app id as owned, so the orphan drain never
--     deletes a person a live account still uses;
--   * export_account_data() returns the caller's per-app ids.
-- All accounts are synthetic.

begin;
select plan(39);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Uma: permanent; uses GoodParts and BecomingOne, then deletes herself.
  ('a1017000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'uma1017@test.dev', now(), now(), false),
  -- Vic: permanent; removed by an operator.
  ('a1017000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'vic1017@test.dev', now(), now(), false),
  -- Wes: anonymous orphan, swept by an operator.
  ('a1017000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Xia: permanent; claims Yul and erases Zed on her own behalf, then deletes herself.
  ('a1017000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'xia1017@test.dev', now(), now(), false),
  ('a1017000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a1017000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- A chain: anonymous Ann claims anonymous Bea; Cal then erases Ann on his own behalf.
  ('a1017000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a1017000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a1017000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'cal1017@test.dev', now(), now(), false);

create temp table ids (who text, id uuid) on commit drop;
grant insert, select on ids to authenticated;

-- ---- 1. The table ----
select has_table('public', 'app_analytics_ids', 'per-app analytics ids have a table');
select col_is_pk('public', 'app_analytics_ids', array['user_id', 'app'], 'one id per (account, app)');
select ok((select relrowsecurity from pg_class where oid = 'public.app_analytics_ids'::regclass),
  'RLS is on');
select is_empty(
  $$ select grantee || ':' || privilege_type from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'app_analytics_ids'
        and grantee in ('PUBLIC', 'anon', 'authenticated') $$,
  'no client privilege: the ids are reached through analytics_identity() only');
select throws_ok(
  $$ insert into public.app_analytics_ids (user_id, app) values ('a1017000-0000-0000-0000-000000000001', 'goodparts') $$,
  '23514', null, 'GoodParts has no row: its id stays profiles.analytics_id');
select throws_ok(
  $$ insert into public.app_analytics_ids (user_id, app) values ('a1017000-0000-0000-0000-000000000001', 'nonesuch') $$,
  '23514', null, 'only a known app has an id');

-- ---- 2. analytics_identity() per app ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated"}';
insert into ids select 'uma-unbound', public.analytics_identity();
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"goodparts"}';
insert into ids select 'uma-goodparts', public.analytics_identity();
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"becomingone"}';
insert into ids select 'uma-becomingone', public.analytics_identity();
insert into ids select 'uma-becomingone-2', public.analytics_identity();
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"meditation"}';
insert into ids select 'uma-meditation', public.analytics_identity();
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"simplerituals"}';
insert into ids select 'uma-simplerituals', public.analytics_identity();
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"roster"}';
insert into ids select 'uma-roster', public.analytics_identity();
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000002","role":"authenticated","app":"becomingone"}';
insert into ids select 'vic-becomingone', public.analytics_identity();
set local role postgres;

select is((select id from ids where who = 'uma-unbound'),
          (select analytics_id from public.profiles where user_id = 'a1017000-0000-0000-0000-000000000001'),
          'an unbound session (an old GoodParts build) still gets profiles.analytics_id');
select is((select id from ids where who = 'uma-goodparts'), (select id from ids where who = 'uma-unbound'),
          'a GoodParts session gets the same id as before');
select is((select id from ids where who = 'uma-becomingone-2'), (select id from ids where who = 'uma-becomingone'),
          'a per-app id is stable');
select is((select count(distinct id)::int from ids where who like 'uma-%' and who <> 'uma-becomingone-2'
             and who <> 'uma-unbound'),
          5, 'each of the five apps gets a different id for the same account');
select isnt((select id from ids where who = 'uma-roster'), (select id from ids where who = 'uma-goodparts'),
            'The Roster''s id is not the GoodParts id for the same account (goodparts-jux)');
select is((select analytics_id from public.app_analytics_ids
            where user_id = 'a1017000-0000-0000-0000-000000000001' and app = 'roster'),
          (select id from ids where who = 'uma-roster'), 'The Roster''s id is its stored row');
select isnt((select id from ids where who = 'vic-becomingone'), (select id from ids where who = 'uma-becomingone'),
            'two accounts get different ids in the same app');
select is((select analytics_id from public.app_analytics_ids
            where user_id = 'a1017000-0000-0000-0000-000000000001' and app = 'meditation'),
          (select id from ids where who = 'uma-meditation'), 'the id is the stored row');
select isnt((select id from ids where who = 'uma-becomingone'), 'a1017000-0000-0000-0000-000000000001'::uuid,
            'a per-app id is not the uid');

-- A ChatGPT connector token is bound to GoodParts and keeps working.
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('a1017000-0000-0000-0000-0000000000c1', 'dynamic', 'https://example.test/oauth',
        'authorization_code,refresh_token', 'Synthetic connector', 'public', 'none');
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('a1017000-0000-0000-0000-0000000005c1', 'a1017000-0000-0000-0000-000000000001', now(), now(),
        'a1017000-0000-0000-0000-0000000000c1', null);
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"goodparts","session_id":"a1017000-0000-0000-0000-0000000005c1","client_id":"a1017000-0000-0000-0000-0000000000c1"}';
insert into ids select 'uma-connector', public.analytics_identity();
set local role postgres;
select is((select id from ids where who = 'uma-connector'), (select id from ids where who = 'uma-goodparts'),
          'a connector token bound to GoodParts gets the GoodParts id');

-- Pinned to the expected caller, as before.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"becomingone"}';
set local "request.headers" = '{"x-goodparts-expected-uid":"a1017000-0000-0000-0000-000000000002"}';
select throws_ok($$ select public.analytics_identity() $$, null, 'session_mismatch',
                 'a per-app request pinned to another account is refused');
set local "request.headers" = '{}';
set local role postgres;

-- ---- 3. Ownership, for the orphan drain ----
select ok(public.analytics_ids_owned(array[(select id::text from ids where who = 'uma-meditation')]),
          'a live per-app id is owned');

-- ---- 4. Export ----
-- The whole-account export (no app claim; goodparts-web's web_exchange session gets the same).
-- An app's own sign-in gets only its own id since goodparts-lyu: export_scope_test.sql.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated"}';
create temp table exported on commit drop as select public.export_account_data() as doc;
set local role postgres;
select set_eq(
  $$ select e->>'app' as app, e->>'analytics_id' as id from exported, jsonb_array_elements((doc::jsonb)->'analytics_ids') e $$,
  $$ select app, analytics_id::text as id from public.app_analytics_ids where user_id = 'a1017000-0000-0000-0000-000000000001' $$,
  'the whole-account export carries each per-app id');
select is(((select doc from exported)::jsonb->'profile'->>'analytics_id'),
          (select id::text from ids where who = 'uma-goodparts'), 'and still the GoodParts id');

-- ---- 5. Uma deletes herself: every id is registered ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000001","role":"authenticated","app":"becomingone"}';
select lives_ok($$ select public.delete_account() $$, 'Uma deletes her account');
set local role postgres;
select set_eq(
  $$ select artifact_ref from public.vendor_erasure_inbox
      where user_id = 'a1017000-0000-0000-0000-000000000001' and artifact_kind = 'posthog_person' $$,
  $$ select id::text from ids where who in ('uma-goodparts', 'uma-becomingone', 'uma-meditation', 'uma-simplerituals', 'uma-roster') $$,
  'a self-delete registers the GoodParts id and every per-app id');
select is((select count(*)::int from public.app_analytics_ids where user_id = 'a1017000-0000-0000-0000-000000000001'),
          0, 'the per-app rows go with the account');
select ok(not public.analytics_ids_owned(array[(select id::text from ids where who = 'uma-meditation')]),
          'a deleted account''s per-app id is owned by no one');

-- ---- 6. An operator removes Vic ----
set local "request.jwt.claims" = '';
delete from auth.users where id = 'a1017000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a1017000-0000-0000-0000-000000000002' and artifact_kind = 'posthog_person'
              and artifact_ref = (select id::text from ids where who = 'vic-becomingone')),
          1, 'an operator removal of a permanent account registers its per-app id');

-- ---- 7. An operator sweeps Wes, an anonymous orphan ----
insert into public.app_analytics_ids (user_id, app, analytics_id)
values ('a1017000-0000-0000-0000-000000000003', 'meditation', 'c1017000-0000-0000-0000-0000000000a3');
delete from auth.users where id = 'a1017000-0000-0000-0000-000000000003';
select is((select artifact_kind from public.vendor_erasure_inbox
            where artifact_ref = 'c1017000-0000-0000-0000-0000000000a3'),
          'posthog_person_if_orphan', 'a swept orphan''s per-app id is registered for the drain to decide');

-- ---- 8. Xia claims Yul and erases Zed ----
insert into public.app_analytics_ids (user_id, app, analytics_id) values
  ('a1017000-0000-0000-0000-000000000005', 'becomingone', 'c1017000-0000-0000-0000-0000000000a5'),
  ('a1017000-0000-0000-0000-000000000005', 'meditation',      'c1017000-0000-0000-0000-0000000000b5'),
  ('a1017000-0000-0000-0000-000000000006', 'becomingone', 'c1017000-0000-0000-0000-0000000000a6');
insert into public.account_merge_claims (token, anon_user_id) values
  ('d1017000-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1017000-0000-0000-0000-000000000005'),
  ('d1017000-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'a1017000-0000-0000-0000-000000000006');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000004","role":"authenticated","app":"becomingone"}';
select lives_ok($$ select public.claim_anonymous_data('d1017000-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  'Xia claims Yul''s anonymous account');
select lives_ok(
  $$ select public.delete_claimed_anonymous_accounts(array['d1017000-bbbb-bbbb-bbbb-bbbbbbbbbbbb']::uuid[]) $$,
  'Xia erases Zed''s anonymous account on her own behalf');
set local role postgres;

select set_eq(
  $$ select analytics_id::text from public.claimed_analytics_ids
      where destination_user_id = 'a1017000-0000-0000-0000-000000000004'
        and analytics_id::text like 'c1017000-%' $$,
  array['c1017000-0000-0000-0000-0000000000a5', 'c1017000-0000-0000-0000-0000000000b5',
        'c1017000-0000-0000-0000-0000000000a6'],
  'a claimed or erased source''s per-app ids are kept against the destination');
select is((select count(*)::int from public.vendor_erasure_inbox where artifact_ref like 'c1017000-%-0000000000_5'
             or artifact_ref = 'c1017000-0000-0000-0000-0000000000a6'),
          0, 'and are not registered while the destination lives');
select ok(public.analytics_ids_owned(array['c1017000-0000-0000-0000-0000000000a5']),
          'a kept per-app id is owned');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000004","role":"authenticated","app":"becomingone"}';
select lives_ok($$ select public.delete_account() $$, 'Xia deletes her account');
set local role postgres;
select set_eq(
  $$ select artifact_ref from public.vendor_erasure_inbox
      where user_id = 'a1017000-0000-0000-0000-000000000004' and artifact_kind = 'posthog_person'
        and artifact_ref like 'c1017000-%' $$,
  array['c1017000-0000-0000-0000-0000000000a5', 'c1017000-0000-0000-0000-0000000000b5',
        'c1017000-0000-0000-0000-0000000000a6'],
  'the destination''s deletion registers every per-app id kept against it');

-- ---- 9. A chain: ids an erased source holds as a destination are handed on ----
insert into public.app_analytics_ids (user_id, app, analytics_id) values
  ('a1017000-0000-0000-0000-000000000008', 'becomingone', 'c1017000-0000-0000-0000-0000000000a8');
insert into public.account_merge_claims (token, anon_user_id) values
  ('d1017000-cccc-cccc-cccc-cccccccccccc', 'a1017000-0000-0000-0000-000000000008'),
  ('d1017000-dddd-dddd-dddd-dddddddddddd', 'a1017000-0000-0000-0000-000000000007');
-- claim_anonymous_data builds temp tables (_part_fold, ...) that live to commit; a second claim
-- in this one transaction would collide with the first one's. pgTAP's own (__tcache__) stay.
do $$
declare t text;
begin
  for t in select c.relname from pg_class c
            where c.relnamespace = pg_my_temp_schema() and c.relkind = 'r' and c.relname like '\_%' and c.relname not like '\_\_%'
  loop
    execute format('drop table pg_temp.%I', t);
  end loop;
end $$;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000007","role":"authenticated","app":"becomingone"}';
select lives_ok($$ select public.claim_anonymous_data('d1017000-cccc-cccc-cccc-cccccccccccc') $$,
  'anonymous Ann claims anonymous Bea');
set local "request.jwt.claims" = '{"sub":"a1017000-0000-0000-0000-000000000009","role":"authenticated","app":"becomingone"}';
select lives_ok(
  $$ select public.delete_claimed_anonymous_accounts(array['d1017000-dddd-dddd-dddd-dddddddddddd']::uuid[]) $$,
  'Cal erases Ann on his own behalf');
set local role postgres;
select is((select destination_user_id::text from public.claimed_analytics_ids
            where analytics_id = 'c1017000-0000-0000-0000-0000000000a8'),
          'a1017000-0000-0000-0000-000000000009',
          'Bea''s per-app id, kept against Ann, is handed on to Cal rather than lost with Ann');

-- ---- 10. Guard shape ----
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""']
     from pg_proc p where p.oid = 'public.analytics_identity()'::regprocedure),
  'analytics_identity stays SECURITY DEFINER with a pinned search_path');
select ok(
  (select pg_get_functiondef('public.analytics_identity()'::regprocedure)
          ~ 'goo856_app constant boolean := private\.require_app\(''goodparts'', ''becomingone'', ''meditation'', ''simplerituals'', ''roster''\)'),
  'and keeps its account-wide app guard (all five apps since goodparts-hvp)');
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'analytics_identity'),
  1, 'with no overload: old bundles call the same zero-argument function');

select * from finish();
rollback;
