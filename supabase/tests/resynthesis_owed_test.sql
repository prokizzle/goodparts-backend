-- GOO-1048: public.resynthesis_owed is the worker's alone. RLS is on with no policy, no client role
-- holds a privilege on it, and a row goes with its account.
-- All names are synthetic.
begin;
select plan(5);

select ok((select relrowsecurity from pg_class where oid = 'public.resynthesis_owed'::regclass),
  'RLS is on');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'resynthesis_owed'), 0,
  'with no policy');
select ok(not has_table_privilege('anon', 'public.resynthesis_owed', 'select,insert,update,delete'),
  'anon holds no privilege on it');
select ok(not has_table_privilege('authenticated', 'public.resynthesis_owed', 'select,insert,update,delete'),
  'authenticated holds no privilege on it');

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104800-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1048-alice@test.dev', now(), now(), false);
insert into public.resynthesis_owed (user_id, part_ids)
values ('0a104800-0000-0000-0000-0000000000a1', array['0a104800-0000-0000-0000-0000000000f1'::uuid]);
delete from auth.users where id = '0a104800-0000-0000-0000-0000000000a1';
select is((select count(*)::int from public.resynthesis_owed where user_id = '0a104800-0000-0000-0000-0000000000a1'), 0,
  'the row goes with the account');

select * from finish();
rollback;
