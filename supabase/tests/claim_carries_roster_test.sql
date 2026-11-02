-- The Roster's sessions bind as 'roster' and its token reaches the account RPCs (goodparts-hvp,
-- decision 038). Modelled on claim_carries_simplerituals_test.sql and
-- session_apps_simplerituals_test.sql. This file guarantees:
--   * an anonymous Roster session binds app=roster by assertion, and the hook stamps it;
--   * the claim path works for Roster sessions: the anonymous session mints create_merge_claim(),
--     the destination claims it, and delete_claimed_anonymous_accounts() erases a second source;
--   * analytics_identity() issues The Roster its own id, stable across calls and apart from the
--     account's other apps' ids;
--   * kill_switches and app_analytics_ids admit app 'roster' and still refuse an app no list names.
-- The Roster owns no table yet; app_rpc_matrix_test.sql and app_scope_policies_test.sql hold that a
-- Roster token reaches no GoodParts RPC or table. Synthetic ids only.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0b5a0000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0b5a0000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0b5a0000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'hvp-dest@test.dev', now(), now(), false);

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values ('0b5a0000-0000-0000-0000-0000000005a1', '0b5a0000-0000-0000-0000-0000000000a1', now(), now(), null);

-- ---- A. The bind ---------------------------------------------------------------------------------

create function pg_temp.app_claim(p_sub text, p_session text) returns text language sql as $$
  select private.custom_access_token_hook(jsonb_build_object(
    'user_id', p_sub,
    'authentication_method', 'anonymous',
    'claims', jsonb_build_object(
      'aud', 'authenticated', 'exp', 1791400000, 'iat', 1791396400, 'sub', p_sub,
      'role', 'authenticated', 'aal', 'aal1', 'session_id', p_session,
      'is_anonymous', true))) -> 'claims' ->> 'app'
$$;

select is(public.bind_session_app('0b5a0000-0000-0000-0000-0000000000a1'::uuid,
                                  '0b5a0000-0000-0000-0000-0000000005a1'::uuid, 'roster', 'asserted') ->> 'status',
          'bound', 'an anonymous Roster session binds app=roster by assertion');
select is((select a.app || '/' || a.evidence from private.session_apps a
            where a.session_id = '0b5a0000-0000-0000-0000-0000000005a1'),
          'roster/asserted', 'the row is roster, asserted');
select is(pg_temp.app_claim('0b5a0000-0000-0000-0000-0000000000a1', '0b5a0000-0000-0000-0000-0000000005a1'),
          'roster', 'the hook stamps app=roster on the anonymous token');
select is(public.bind_session_app('0b5a0000-0000-0000-0000-0000000000a1'::uuid,
                                  '0b5a0000-0000-0000-0000-0000000005a1'::uuid, 'nonesuch', 'asserted') ->> 'status',
          'invalid', 'an app no list names is still invalid');

-- ---- B. The claim path, as Roster sessions -------------------------------------------------------

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0b5a0000-0000-0000-0000-0000000000a1","role":"authenticated","app":"roster"}';
create temporary table _claim1 on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"0b5a0000-0000-0000-0000-0000000000d1","role":"authenticated","app":"roster"}';
select lives_ok($$ select public.claim_anonymous_data((select token from _claim1)) $$,
  'a Roster destination claims the anonymous Roster source');
reset role;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0b5a0000-0000-0000-0000-0000000000a2","role":"authenticated","app":"roster"}';
create temporary table _claim2 on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"0b5a0000-0000-0000-0000-0000000000d1","role":"authenticated","app":"roster"}';
create temporary table _erased on commit drop as
  select * from public.delete_claimed_anonymous_accounts(array[(select token from _claim2)]);
reset role;
select is((select status from _erased), 'deleted',
  'a Roster destination can erase the anonymous source it holds a token for');
select is((select count(*)::int from auth.users where id = '0b5a0000-0000-0000-0000-0000000000a2'),
  0, 'the anonymous source account is gone');

-- ---- C. The Roster's analytics id ----------------------------------------------------------------

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0b5a0000-0000-0000-0000-0000000000d1","role":"authenticated","app":"roster"}';
create temporary table _id_roster on commit drop as select public.analytics_identity() as id;
select is((select public.analytics_identity()), (select id from _id_roster),
  'analytics_identity() returns the same Roster id on a second call');
set local "request.jwt.claims" = '{"sub":"0b5a0000-0000-0000-0000-0000000000d1","role":"authenticated","app":"becomingone"}';
create temporary table _id_bo on commit drop as select public.analytics_identity() as id;
reset role;
select isnt((select id from _id_bo), (select id from _id_roster),
  'The Roster''s id is not the account''s BecomingOne id');
select is((select app from public.app_analytics_ids where analytics_id = (select id from _id_roster)),
  'roster', 'the id is stored for app roster');
select is((select count(*)::int from public.app_analytics_ids
            where user_id = '0b5a0000-0000-0000-0000-0000000000d1'),
  2, 'one id per app: roster and becomingone');

-- ---- D. The CHECKs -------------------------------------------------------------------------------

select lives_ok($$ insert into public.kill_switches (app, key, enabled, reason)
                   values ('roster', 'recording', true, 'goodparts-hvp test row') $$,
  'kill_switches admits app roster, so a Roster switch needs no schema change');
select throws_ok($$ insert into public.kill_switches (app, key, enabled) values ('nonesuch', 'recording', true) $$,
  '23514', null, 'kill_switches still refuses an app no list names');
select throws_ok($$ insert into public.app_analytics_ids (user_id, app)
                    values ('0b5a0000-0000-0000-0000-0000000000d1', 'goodparts') $$,
  '23514', null, 'app_analytics_ids still leaves GoodParts out: its id is profiles.analytics_id');
select is((select count(*)::int from public.kill_switches where app = 'roster' and reason is distinct from 'goodparts-hvp test row'),
  0, 'no Roster kill switch is seeded');

select * from finish();
rollback;
