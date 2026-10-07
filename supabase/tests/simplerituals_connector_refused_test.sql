-- GOO-834 (ADR 021 D4) on the adopted Simple Rituals schema (GOO-848): a token minted by
-- Supabase's OAuth server -- the ChatGPT connector's -- can neither read nor write
-- app_simplerituals, even for the uid it was issued to, while the app's own session still can.
--
-- 20261007000020 adds a RESTRICTIVE `<table>_no_oauth_client` policy per table. The liveness
-- guard in connector_session_liveness_test.sql matches only the policy's name and RESTRICTIVE
-- flag, so this file pins the policies' shape and shows their behaviour.
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('0a848000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo848-alice@test.dev', now(), now()),
  ('0a848000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo848-bob@test.dev', now(), now());

insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id) values
  ('r1', '0a848000-0000-0000-0000-0000000000a1', 'alice stretch', 'must', 'morning', 'l1'),
  ('r1', '0a848000-0000-0000-0000-0000000000b1', 'bob tea', 'must', 'morning', 'l1');
insert into app_simplerituals.completions (user_id, date_id, time_of_day) values
  ('0a848000-0000-0000-0000-0000000000a1', '2026-10-01', 'morning'),
  ('0a848000-0000-0000-0000-0000000000b1', '2026-10-01', 'morning');
insert into app_simplerituals.profile (user_id) values
  ('0a848000-0000-0000-0000-0000000000a1'), ('0a848000-0000-0000-0000-0000000000b1');

-- Shape: RESTRICTIVE, every command, authenticated only, client_id tested in USING and WITH CHECK.
select set_eq(
  $$ select tablename::text from pg_policies
      where schemaname = 'app_simplerituals' and policyname = tablename || '_no_oauth_client'
        and permissive = 'RESTRICTIVE' and cmd = 'ALL' and roles = '{authenticated}'
        and qual ilike '%client_id%' and qual ilike '%is null%'
        and with_check ilike '%client_id%' and with_check ilike '%is null%' $$,
  array['rituals', 'completions', 'profile'],
  'each Simple Rituals table carries a RESTRICTIVE client_id refusal for authenticated, in USING and WITH CHECK'
);

-- The connector token: client_id present, same uid.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a848000-0000-0000-0000-0000000000a1","role":"authenticated","aud":"authenticated","client_id":"9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d","scope":"openid"}';

select is((select count(*)::integer from app_simplerituals.rituals), 0,
  'connector token reads none of the user''s own rituals');
select is((select count(*)::integer from app_simplerituals.completions), 0,
  'connector token reads none of the user''s own completions');
select is((select count(*)::integer from app_simplerituals.profile), 0,
  'connector token reads none of the user''s own profile');
select throws_ok(
  $$ insert into app_simplerituals.completions (user_id, date_id, time_of_day)
     values ('0a848000-0000-0000-0000-0000000000a1', '2026-10-02', 'evening') $$,
  '42501', null, 'connector token cannot insert a completion');
update app_simplerituals.rituals set title = 'connector edit' where id = 'r1';
delete from app_simplerituals.profile;
reset role;

select is(
  (select title from app_simplerituals.rituals
    where user_id = '0a848000-0000-0000-0000-0000000000a1' and id = 'r1'),
  'alice stretch', 'connector token updates none of the user''s own rituals');
select is(
  (select count(*)::integer from app_simplerituals.profile
    where user_id = '0a848000-0000-0000-0000-0000000000a1'),
  1, 'connector token deletes none of the user''s own profile');

-- The app's own session: no client_id. The owner policies still scope it to its own rows.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a848000-0000-0000-0000-0000000000a1","role":"authenticated","aud":"authenticated"}';

select is((select count(*)::integer from app_simplerituals.rituals), 1,
  'the app session reads its own ritual and no one else''s');
select is((select count(*)::integer from app_simplerituals.completions), 1,
  'the app session reads its own completion and no one else''s');
select lives_ok(
  $$ insert into app_simplerituals.completions (user_id, date_id, time_of_day)
     values ('0a848000-0000-0000-0000-0000000000a1', '2026-10-02', 'evening') $$,
  'the app session can insert its own completion');
select throws_ok(
  $$ insert into app_simplerituals.completions (user_id, date_id, time_of_day)
     values ('0a848000-0000-0000-0000-0000000000b1', '2026-10-02', 'evening') $$,
  '42501', null, 'the app session cannot insert a completion for another user');
reset role;

select * from finish();
rollback;
