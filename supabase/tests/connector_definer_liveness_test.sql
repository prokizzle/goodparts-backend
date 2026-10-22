-- GOO-937: a disconnected ChatGPT connector token is refused by every client-callable SECURITY
-- DEFINER function, not only by RLS.
--
-- GOO-935 put connector_session_live() behind RESTRICTIVE policies, but a definer function runs as
-- its owner and bypasses RLS, so a connector token whose OAuth session was deleted could still call
-- every client-callable definer RPC until `exp` (up to 3600 s). 20261002000016 adds
-- public.refuse_dead_connector() and makes it the first declaration of each of those functions, so
-- it runs before any statement, and outside the reach of the function's own EXCEPTION handler.
--
-- The structural check below is exact in both directions: a new client-callable definer function
-- without the guard fails this file, as client_grant_surface_test does for an ungranted object.
begin;
select plan(18);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('0a937000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo937-alice@test.dev', now(), now());
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('0a937000-0000-0000-0000-0000000000c1', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect',
        'authorization_code,refresh_token', 'ChatGPT', 'public', 'none');
-- 5a1: alice's live connector session; 5a2: alice's app session. 5a9 has no row: a disconnect.
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values
  ('0a937000-0000-0000-0000-0000000005a1', '0a937000-0000-0000-0000-0000000000a1', now(), now(), '0a937000-0000-0000-0000-0000000000c1', null),
  ('0a937000-0000-0000-0000-0000000005a2', '0a937000-0000-0000-0000-0000000000a1', now(), now(), null, null);

-- The functions under test: every SECURITY DEFINER function in public a client role can execute,
-- except the liveness helper itself and the rls_auto_enable event trigger. Extension-owned objects
-- are excluded by pg_depend, as client_grant_surface_test does.
create function pg_temp.goo937_targets() returns setof regprocedure language sql stable as $$
  select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.prosecdef
     and (has_function_privilege('authenticated', p.oid, 'execute')
          or has_function_privilege('anon', p.oid, 'execute'))
     -- app_session_live (GOO-1170) is the same kind of probe as connector_session_live: a boolean
     -- about the caller's own session, read by RLS, no data. A dead connector token gets false.
     and p.proname not in ('connector_session_live', 'app_session_live', 'rls_auto_enable')
     and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
$$;

-- Calls each target with NULL for every argument under the caller's JWT claims and returns the
-- ones that did NOT refuse with 42501, with what they did instead. The guard is the first
-- declaration, so it runs before any argument is read; a NULL argument cannot get past it.
create function public.goo937_unrefused() returns text[] language plpgsql as $$
declare
  f regprocedure;
  v_args text;
  v_misses text[] := '{}';
begin
  for f in select * from pg_temp.goo937_targets() loop
    select coalesce(string_agg('null::' || format_type(t, null), ', ' order by o), '')
      into v_args
      from pg_proc p, unnest(p.proargtypes) with ordinality as a(t, o)
     where p.oid = f;
    begin
      execute format('select * from %s(%s)', (select p.oid::regproc::text from pg_proc p where p.oid = f), v_args);
      v_misses := v_misses || (f::text || ': ran');
    exception
      when insufficient_privilege then
        if sqlerrm <> 'connector_session_revoked' then
          v_misses := v_misses || (f::text || ': 42501 ' || sqlerrm);
        end if;
      when others then
        v_misses := v_misses || (f::text || ': ' || sqlstate || ' ' || sqlerrm);
    end;
  end loop;
  return v_misses;
end;
$$;
grant execute on function public.goo937_unrefused() to authenticated;

-- 1. Structure: every target declares the guard as code, not in a comment.
select ok((select count(*) from pg_temp.goo937_targets()) >= 50,
  'the target set is the full client-callable definer surface (50+ functions)');
select is(
  (select coalesce(array_agg(f::text order by f::text), '{}')
     from pg_temp.goo937_targets() f
     join pg_proc p on p.oid = f
    where p.prosrc !~ '(^|\n)\s*goo937_live constant boolean := public\.refuse_dead_connector\(\);'
      and p.prosrc !~ '(^|\n)\s*select public\.refuse_dead_connector\(\);'),
  '{}'::text[],
  'every client-callable SECURITY DEFINER function runs refuse_dead_connector() first');

-- 2. The helper. No client role may execute it (only the definer functions call it, as owner), so
--    it is exercised here as the owner with each caller's claims.
select is(public.refuse_dead_connector(), true, 'no JWT (worker, operator): passes');
set local "request.jwt.claims" = '{"sub":"0a937000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a937000-0000-0000-0000-0000000005a2"}';
select is(public.refuse_dead_connector(), true, 'app token: passes');
set local "request.jwt.claims" = '{"sub":"0a937000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a937000-0000-0000-0000-0000000005a1","client_id":"0a937000-0000-0000-0000-0000000000c1"}';
select is(public.refuse_dead_connector(), true, 'live connector token: passes');
set local "request.jwt.claims" = '{"sub":"0a937000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a937000-0000-0000-0000-0000000005a9","client_id":"0a937000-0000-0000-0000-0000000000c1"}';
select throws_ok($$ select public.refuse_dead_connector() $$, '42501', 'connector_session_revoked',
  'dead connector token (session row gone): refused with 42501');
set local "request.jwt.claims" = '{"sub":"0a937000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"not-a-uuid","client_id":"0a937000-0000-0000-0000-0000000000c1"}';
select throws_ok($$ select public.refuse_dead_connector() $$, '42501', 'connector_session_revoked',
  'connector token with a malformed session_id: refused');

select ok(not has_function_privilege('authenticated', 'public.refuse_dead_connector()', 'execute')
       and not has_function_privilege('anon', 'public.refuse_dead_connector()', 'execute'),
  'no client role can call the helper directly');

-- 3. Every target refuses the dead connector token, before reading its arguments.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a937000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a937000-0000-0000-0000-0000000005a9","client_id":"0a937000-0000-0000-0000-0000000000c1"}';
select is(public.goo937_unrefused(), '{}'::text[],
  'a dead connector token is refused with 42501 by every client-callable definer function');
-- rename_part has its own EXCEPTION handler; the guard is a declaration, so it is not swallowed.
select throws_ok($$ select * from public.rename_part(null, null) $$, '42501', 'connector_session_revoked',
  'a function with an EXCEPTION handler still refuses the dead token');

-- 4. Live connector and app tokens still pass the guard. Representative functions that do not
--    refuse connector tokens for their own reasons (GOO-834) and need no fixtures beyond the user.
set local "request.jwt.claims" = '{"sub":"0a937000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a937000-0000-0000-0000-0000000005a1","client_id":"0a937000-0000-0000-0000-0000000000c1"}';
select lives_ok($$ select * from public.current_processing_withdrawals() $$, 'live connector: current_processing_withdrawals (sql) runs');
select lives_ok($$ select public.analytics_identity() $$, 'live connector: analytics_identity (plpgsql, scalar) runs');
select lives_ok($$ select * from public.my_rights_requests() $$, 'live connector: my_rights_requests (plpgsql, setof) runs');
select lives_ok($$ select * from public.get_undoable_merge('0a937000-0000-0000-0000-00000000f0a1') $$, 'live connector: get_undoable_merge (sql) runs');
set local "request.jwt.claims" = '{"sub":"0a937000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a937000-0000-0000-0000-0000000005a2"}';
select lives_ok($$ select * from public.current_processing_withdrawals() $$, 'app token: current_processing_withdrawals runs');
select lives_ok($$ select public.analytics_identity() $$, 'app token: analytics_identity runs');
select lives_ok($$ select * from public.my_rights_requests() $$, 'app token: my_rights_requests runs');
select lives_ok($$ select * from public.get_undoable_merge('0a937000-0000-0000-0000-00000000f0a1') $$, 'app token: get_undoable_merge runs');

reset role;
select * from finish();
rollback;
