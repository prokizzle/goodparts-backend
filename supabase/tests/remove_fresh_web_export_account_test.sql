-- The web export removes the account its own sign-in created in one locked transaction
-- (goodparts-5mw, GOO-900).
--
-- goodparts-web's state route read "no profile, no entries" with two requests and then deleted the
-- account with a third (auth.admin.deleteUser). A write landing between the reads and the delete
-- was cascaded away with the account. remove_fresh_web_export_account takes the account lock and
-- the auth.users row lock, re-checks under both, and deletes in the same transaction.
--
--   A. A fresh empty account is deleted, through delete_account_core.
--   B. An account with a profile, an entry, or older than the window is kept. B1 is the race: the
--      route's earlier reads saw nothing, then a profile write landed, then the route asked.
--   C. An unknown account answers false.
--   D. Only service_role: an app session, anon and authenticated are refused whatever the grants.
--   E. Grants.
--   F. The function holds the account lock and the row lock, and waits on a writer holding the
--      account lock (from a second session through dblink, when the image has it).
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('05a00000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', '5mw-fresh@test.dev', now() - interval '1 minute', now()),
  ('05a00000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', '5mw-profile@test.dev', now() - interval '1 minute', now()),
  ('05a00000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', '5mw-entry@test.dev', now() - interval '1 minute', now()),
  ('05a00000-0000-0000-0000-0000000000a4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', '5mw-old@test.dev', now() - interval '1 hour', now()),
  ('05a00000-0000-0000-0000-0000000000a5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', '5mw-guard@test.dev', now() - interval '1 minute', now());

insert into public.entries (id, user_id, transcript, status)
values ('05a00000-0000-0000-0000-0000000000e3', '05a00000-0000-0000-0000-0000000000a3',
        'A first take.', 'enriched');

set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';

-- ---- A. A fresh empty account goes ----
select is(public.remove_fresh_web_export_account('05a00000-0000-0000-0000-0000000000a1'), true,
  'a fresh account with no profile and no entries is removed');
set local role postgres;
select is((select count(*)::int from auth.users where id = '05a00000-0000-0000-0000-0000000000a1'), 0,
  'its auth.users row is gone');
select isnt(
  (select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()), 0,
  'the removal holds the account lock to the end of the transaction');

-- ---- B. Anything written keeps the account ----
-- B1: the route's reads came back empty before this write; the delete must still see it.
insert into public.profiles (user_id) values ('05a00000-0000-0000-0000-0000000000a2');
set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';
select is(public.remove_fresh_web_export_account('05a00000-0000-0000-0000-0000000000a2'), false,
  'a profile written after the route''s reads keeps the account');
select is(public.remove_fresh_web_export_account('05a00000-0000-0000-0000-0000000000a3'), false,
  'an account with an entry is kept');
select is(public.remove_fresh_web_export_account('05a00000-0000-0000-0000-0000000000a4'), false,
  'an empty account older than the sign-in window is kept');
set local role postgres;
select is(
  (select count(*)::int from auth.users where id in ('05a00000-0000-0000-0000-0000000000a2',
     '05a00000-0000-0000-0000-0000000000a3', '05a00000-0000-0000-0000-0000000000a4')), 3,
  'all three kept accounts are still there');
select is(
  (select count(*)::int from public.entries where id = '05a00000-0000-0000-0000-0000000000e3'), 1,
  'and the entry with them');

-- ---- C. Unknown ----
set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';
select is(public.remove_fresh_web_export_account('05a00000-0000-0000-0000-0000000000ff'), false,
  'an account that does not exist answers false');

-- ---- D. Only service_role, whatever the grants ----
set local role postgres;
grant execute on function public.remove_fresh_web_export_account(uuid) to authenticated, anon;
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"05a00000-0000-0000-0000-0000000000a5","role":"authenticated"}';
select throws_ok(
  $$ select public.remove_fresh_web_export_account('05a00000-0000-0000-0000-0000000000a5') $$,
  '42501', 'operator_only',
  'an app session cannot remove even its own account this way');
set local role anon;
set local "request.jwt.claims" = '{"role":"anon"}';
select throws_ok(
  $$ select public.remove_fresh_web_export_account('05a00000-0000-0000-0000-0000000000a5') $$,
  '42501', 'operator_only',
  'nor can the anon key');
set local role postgres;
revoke execute on function public.remove_fresh_web_export_account(uuid) from authenticated, anon;
select is((select count(*)::int from auth.users where id = '05a00000-0000-0000-0000-0000000000a5'), 1,
  'the refused account is untouched');

-- ---- E. Grants ----
select ok(
  has_function_privilege('service_role', 'public.remove_fresh_web_export_account(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.remove_fresh_web_export_account(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.remove_fresh_web_export_account(uuid)', 'execute'),
  'service_role alone may execute it');

-- ---- F. The locks ----
select ok(
  pg_get_functiondef('public.remove_fresh_web_export_account(uuid)'::regprocedure)
    ~ 'lock_account_for_write\(p_uid\)[\s\S]*for update[\s\S]*delete_account_core\(p_uid\)',
  'it takes the account lock, then the row lock, then re-checks and deletes');

-- A writer's transaction holds the account lock: a second session's removal must wait for it.
create function pg_temp.blocked_by_account_lock(p_uid uuid) returns text
language plpgsql as $$
declare
  -- The server's own network address: Supabase's postgres role is not a superuser, so dblink
  -- needs a connection that asks for the password, and loopback is trusted without one.
  v_conn text := 'dbname=' || current_database() || ' user=postgres password=postgres host='
                 || coalesce(host(inet_server_addr()), '127.0.0.1') || ' port=' || current_setting('port');
begin
  if not exists (select 1 from pg_available_extensions where name = 'dblink') then
    return 'no dblink';
  end if;
  create extension if not exists dblink with schema extensions;
  perform public.lock_account_for_write(p_uid);
  begin
    perform extensions.dblink_connect('w5mw', v_conn);
  exception when others then
    return 'no connection';
  end;
  begin
    perform * from extensions.dblink('w5mw',
      format('set statement_timeout = ''3s''; select public.remove_fresh_web_export_account(%L)::text',
             p_uid)) as t(r text);
    perform extensions.dblink_disconnect('w5mw');
    return 'not blocked';
  exception
    -- The second session's statement_timeout cancelled it while it waited (57014, which WHEN
    -- OTHERS does not catch). Any other failure says nothing about the lock.
    when query_canceled then
      perform extensions.dblink_disconnect('w5mw');
      return 'blocked';
    when others then
      perform extensions.dblink_disconnect('w5mw');
      return 'failed: ' || sqlerrm;
  end;
end;
$$;

select pg_temp.blocked_by_account_lock('05a00000-0000-0000-0000-0000000000a5') as f_outcome \gset
select case when :'f_outcome' in ('no dblink', 'no connection')
  then skip('no second session in this image: ' || :'f_outcome', 1)
  else is(:'f_outcome'::text, 'blocked'::text,
          'a removal waits while a writer holds the account lock') end;

select * from finish();
rollback;
