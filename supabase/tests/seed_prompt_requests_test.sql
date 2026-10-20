-- GOO-1137: private.seed_prompt_requests holds the onboarding hints as keys, never as text.
--   * each key column allows exactly the manifest's keys (seed-prompt-hints.json) or null;
--   * no client role can read or write it, and RLS is on;
--   * delete_app_data('goodparts') deletes it, and an account delete takes it with it.
-- Synthetic ids only (GOO-943).
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('c1137000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated',
        'authenticated', 'goo1137-u1@test.dev', now(), now());

select lives_ok(
  $$ insert into private.seed_prompt_requests (user_id, archetype_key, focus_key)
     values ('c1137000-0000-0000-0000-000000000001', 'people-pleaser', 'relationships') $$,
  'a request with an archetype key and a focus key is stored');
select lives_ok(
  $$ update private.seed_prompt_requests set archetype_key = null, focus_key = null
      where user_id = 'c1137000-0000-0000-0000-000000000001' $$,
  'null keys are no hint, and allowed');

select throws_ok(
  $$ update private.seed_prompt_requests set archetype_key = 'The People-Pleaser'
      where user_id = 'c1137000-0000-0000-0000-000000000001' $$,
  '23514', null, 'a label is not a key: the archetype column takes no text');
select throws_ok(
  $$ update private.seed_prompt_requests set focus_key = 'my sister'
      where user_id = 'c1137000-0000-0000-0000-000000000001' $$,
  '23514', null, 'nor does the focus column');
select throws_ok(
  $$ update private.seed_prompt_requests set archetype_key = 'stress'
      where user_id = 'c1137000-0000-0000-0000-000000000001' $$,
  '23514', null, 'a focus key is no archetype key');

select ok(
  (select relrowsecurity from pg_class where oid = 'private.seed_prompt_requests'::regclass),
  'RLS is on');
select is(
  (select count(*)::int from information_schema.role_table_grants
    where table_schema = 'private' and table_name = 'seed_prompt_requests'
      and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')),
  0, 'no client role holds any privilege on it');
select ok(
  not has_table_privilege('authenticated', 'private.seed_prompt_requests', 'select')
    and not has_table_privilege('service_role', 'private.seed_prompt_requests', 'select'),
  'neither an app session nor the service role can read it');

select public.delete_app_data_goodparts('c1137000-0000-0000-0000-000000000001');
select is(
  (select count(*)::int from private.seed_prompt_requests where user_id = 'c1137000-0000-0000-0000-000000000001'),
  0, 'deleting the GoodParts data deletes the request');

insert into private.seed_prompt_requests (user_id, focus_key) values ('c1137000-0000-0000-0000-000000000001', 'self');
delete from auth.users where id = 'c1137000-0000-0000-0000-000000000001';
select is(
  (select count(*)::int from private.seed_prompt_requests where user_id = 'c1137000-0000-0000-0000-000000000001'),
  0, 'an account delete takes the row with it');

select * from finish();
rollback;
