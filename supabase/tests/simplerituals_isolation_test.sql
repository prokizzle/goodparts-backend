-- app_simplerituals keeps each account to its own rows, and deleting an account deletes them
-- (SIM-230, ADR 021 D14a; the schema was adopted by 20261007000020, GOO-848).
--
-- The owner policies (user_id = auth.uid()), the GOO-834 client_id refusal and the GOO-854 app
-- scope are each tested on their own elsewhere. This file holds them together under the session a
-- Simple Rituals build gets (role authenticated, app=simplerituals, no client_id, SIM-236):
--   * one account reads none of another's rituals, completions or profile;
--   * it cannot insert a row under another account's uid, nor update or delete another's rows;
--   * deleting an auth.users row cascades its Simple Rituals rows away, and only its own.
-- Synthetic ids only.
begin;
select plan(13);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a2310000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice231@test.dev', now(), now(), true),
  ('a2310000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob231@test.dev', now(), now(), true);

-- Each account writes its own rows through its own Simple Rituals session.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2310000-0000-0000-0000-0000000000a1","role":"authenticated","app":"simplerituals"}';
select lives_ok($$
  insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
    values ('r1', 'a2310000-0000-0000-0000-0000000000a1', 'alice stretch', 'must', 'morning', 'l1');
  insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids)
    values ('a2310000-0000-0000-0000-0000000000a1', '2026-10-24', 'morning', '{r1}');
  insert into app_simplerituals.profile (user_id, active_pack_id)
    values ('a2310000-0000-0000-0000-0000000000a1', 'alice-pack')
$$, 'an account writes its own rituals, completions and profile');

set local "request.jwt.claims" = '{"sub":"a2310000-0000-0000-0000-0000000000b1","role":"authenticated","app":"simplerituals"}';
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
  values ('r1', 'a2310000-0000-0000-0000-0000000000b1', 'bob tea', 'must', 'morning', 'l1');
insert into app_simplerituals.profile (user_id, active_pack_id)
  values ('a2310000-0000-0000-0000-0000000000b1', 'bob-pack');

-- ---- Reads ----
select is((select count(*)::int from app_simplerituals.rituals), 1, 'Bob sees one ritual: his own');
select is((select title from app_simplerituals.rituals), 'bob tea', 'and it is his');
select is((select count(*)::int from app_simplerituals.completions), 0, 'Bob sees none of Alice''s completions');
select is((select active_pack_id from app_simplerituals.profile), 'bob-pack', 'Bob sees only his own profile');

-- ---- Writes across accounts ----
select throws_ok($$
  insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
    values ('r2', 'a2310000-0000-0000-0000-0000000000a1', 'planted', 'must', 'morning', 'l1') $$,
  '42501', null, 'Bob cannot insert a ritual under Alice''s uid');
select throws_ok($$
  insert into app_simplerituals.completions (user_id, date_id, time_of_day)
    values ('a2310000-0000-0000-0000-0000000000a1', '2026-10-25', 'evening') $$,
  '42501', null, 'nor a completion');
select is_empty(
  $$ update app_simplerituals.rituals set title = 'changed'
      where user_id = 'a2310000-0000-0000-0000-0000000000a1' returning 1 $$,
  'Bob''s update reaches none of Alice''s rituals');
select is_empty(
  $$ delete from app_simplerituals.profile
      where user_id = 'a2310000-0000-0000-0000-0000000000a1' returning 1 $$,
  'Bob''s delete reaches none of Alice''s rows');
reset role;

select is(
  (select title from app_simplerituals.rituals where user_id = 'a2310000-0000-0000-0000-0000000000a1'),
  'alice stretch', 'Alice''s ritual is as she wrote it');

-- ---- Deleting the account cascades ----
delete from auth.users where id = 'a2310000-0000-0000-0000-0000000000a1';
select is(
  (select count(*)::int from app_simplerituals.rituals where user_id = 'a2310000-0000-0000-0000-0000000000a1')
  + (select count(*)::int from app_simplerituals.completions where user_id = 'a2310000-0000-0000-0000-0000000000a1')
  + (select count(*)::int from app_simplerituals.profile where user_id = 'a2310000-0000-0000-0000-0000000000a1'),
  0, 'deleting Alice''s account deletes her rituals, completions and profile');
select is(
  (select count(*)::int from app_simplerituals.rituals where user_id = 'a2310000-0000-0000-0000-0000000000b1')
  + (select count(*)::int from app_simplerituals.profile where user_id = 'a2310000-0000-0000-0000-0000000000b1'),
  2, 'and leaves Bob''s');
select is(
  (select count(*)::int from pg_constraint
    where connamespace = 'app_simplerituals'::regnamespace and contype = 'f'
      and confrelid = 'auth.users'::regclass and confdeltype = 'c'),
  3, 'all three tables cascade from auth.users');

select * from finish();
rollback;
