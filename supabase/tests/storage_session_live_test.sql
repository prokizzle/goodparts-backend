-- GOO-1170: a token whose session is gone can no longer touch Storage.
--
-- After delete_account the auth.users row is gone but the access token lives until `exp`, and the
-- entry-audio policies read only its claims. objects_session_live (20261018002800) ANDs
-- public.app_session_live() onto every storage.objects policy for authenticated: the token's
-- session_id must still be a live auth.sessions row for the same uid. Here: the helper's shape and
-- its answer for every claim shape, then the four verbs refused for a dead session and allowed for
-- a live one, a connector token unchanged, and the exact post-delete state (a uid with no
-- auth.users row) refused. Fixtures write auth.sessions directly, as connector_session_liveness_test
-- does. Synthetic names only.
begin;
select plan(32);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('c1170000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1170-alder@test.dev', now(), now()),
  ('c1170000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1170-birch@test.dev', now(), now());

insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('c1170000-0000-0000-0000-0000000000c1', 'dynamic', 'https://example.test/callback',
        'authorization_code,refresh_token', 'Synthetic connector', 'public', 'none');

-- 5a1 alder's live app session; 5a2 alder's session past not_after; 5a3 alder's live connector
-- session; 5b1 birch's live app session.
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values
  ('c1170000-0000-0000-0000-0000000005a1', 'c1170000-0000-0000-0000-0000000000a1', now(), now(), null, null),
  ('c1170000-0000-0000-0000-0000000005a2', 'c1170000-0000-0000-0000-0000000000a1', now(), now(), null, now() - interval '1 hour'),
  ('c1170000-0000-0000-0000-0000000005a3', 'c1170000-0000-0000-0000-0000000000a1', now(), now(), 'c1170000-0000-0000-0000-0000000000c1', null),
  ('c1170000-0000-0000-0000-0000000005b1', 'c1170000-0000-0000-0000-0000000000b1', now(), now(), null, null);

-- alder's take, and a leftover under a uid that is NOT in auth.users: the post-delete_account state
-- (register_goodparts_residue wrote it down; the drain has not reached it yet).
insert into storage.objects (bucket_id, name, owner_id) values
  ('entry-audio', 'c1170000-0000-0000-0000-0000000000a1/take.wav', 'c1170000-0000-0000-0000-0000000000a1'),
  ('entry-audio', 'c1170000-0000-0000-0000-00000000dead/leftover.wav', 'c1170000-0000-0000-0000-00000000dead');

set local storage.allow_delete_query = 'true';

-- Rows a DML statement touched, run with the caller's role and claims (SECURITY INVOKER): an UPDATE
-- or DELETE that RLS filters to nothing reads as 0. Rolled back with the transaction.
create function pg_temp.goo1170_rows_touched(p_dml text) returns integer
language plpgsql security invoker set search_path = public as $fn$
declare n integer;
begin
  execute format('with t as (%s returning 1) select count(*)::integer from t', p_dml) into n;
  return n;
end $fn$;
grant execute on function pg_temp.goo1170_rows_touched(text) to authenticated;

create function pg_temp.goo1170_claims(p_sub text, p_session text, p_extra jsonb default '{}'::jsonb)
returns text language sql as $fn$
  select (jsonb_strip_nulls(jsonb_build_object('sub', p_sub, 'role', 'authenticated', 'session_id', p_session)) || p_extra)::text
$fn$;
grant execute on function pg_temp.goo1170_claims(text, text, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. The helper: its shape, its grants, and its answer for every claim shape.
-- ---------------------------------------------------------------------------
select ok(
  (select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=""']
     from pg_proc p where p.oid = 'public.app_session_live()'::regprocedure),
  'app_session_live is STABLE SECURITY DEFINER with an empty search_path');
select ok(has_function_privilege('authenticated', 'public.app_session_live()', 'execute'),
  'authenticated can execute app_session_live');
select ok(not has_function_privilege('anon', 'public.app_session_live()', 'execute'),
  'anon cannot execute app_session_live');
select ok(not has_function_privilege('service_role', 'public.app_session_live()', 'execute'),
  'service_role cannot execute app_session_live (it bypasses RLS and never needs it)');

select is(
  (select count(*)::int from pg_policies
    where schemaname = 'storage' and tablename = 'objects' and policyname = 'objects_session_live'
      and permissive = 'RESTRICTIVE' and cmd = 'ALL' and roles = '{authenticated}'),
  1, 'storage.objects carries one RESTRICTIVE ALL objects_session_live policy for authenticated');

set local role authenticated;

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-0000000005a1'), true);
select is(public.app_session_live(), true, 'a token whose app session is live is live');

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-0000000005a2'), true);
select is(public.app_session_live(), false, 'a session past not_after is not live');

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-00000000dead'), true);
select is(public.app_session_live(), false, 'a session_id with no auth.sessions row (signed out, or the account deleted) is not live');

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', null), true);
select is(public.app_session_live(), false, 'a token with no session_id fails closed');

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'not-a-uuid'), true);
select is(public.app_session_live(), false, 'a malformed session_id fails closed, without a cast error');

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-0000000005b1'), true);
select is(public.app_session_live(), false, 'another user''s live session is not this token''s');

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-0000000005a3',
                  '{"client_id":"c1170000-0000-0000-0000-0000000000c1"}'), true);
select is(public.app_session_live(), true, 'a connector token whose OAuth session is live is live here too');

-- ---------------------------------------------------------------------------
-- 2. A dead session: every verb refused, on the caller's own prefix.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-00000000dead'), true);

select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner_id)
     values ('entry-audio', 'c1170000-0000-0000-0000-0000000000a1/after-signout.wav', 'c1170000-0000-0000-0000-0000000000a1') $$,
  '42501', null, 'dead session: INSERT under the own prefix is refused');
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 0,
  'dead session: SELECT sees nothing, the own take included');
select is(pg_temp.goo1170_rows_touched(
  $$ update storage.objects set updated_at = now() where name = 'c1170000-0000-0000-0000-0000000000a1/take.wav' $$), 0,
  'dead session: UPDATE of the own take touches 0 rows');
select is(pg_temp.goo1170_rows_touched(
  $$ delete from storage.objects where name = 'c1170000-0000-0000-0000-0000000000a1/take.wav' $$), 0,
  'dead session: DELETE of the own take touches 0 rows');

-- The exact post-delete_account state: the uid is in no auth.users row, the session in no
-- auth.sessions row, and the leftover sits under its prefix.
select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-00000000dead', 'c1170000-0000-0000-0000-0000000000d5', '{"app":"goodparts"}'), true);
select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner_id)
     values ('entry-audio', 'c1170000-0000-0000-0000-00000000dead/after-delete.wav', 'c1170000-0000-0000-0000-00000000dead') $$,
  '42501', null, 'deleted account: INSERT under its old prefix is refused');
select is((select count(*)::int from storage.objects where name like 'c1170000-0000-0000-0000-00000000dead/%'), 0,
  'deleted account: its leftover is not readable');
select is(pg_temp.goo1170_rows_touched(
  $$ delete from storage.objects where name = 'c1170000-0000-0000-0000-00000000dead/leftover.wav' $$), 0,
  'deleted account: its leftover cannot be deleted by the token either');

-- No session_id at all: refused the same way, not passed.
select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', null), true);
select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner_id)
     values ('entry-audio', 'c1170000-0000-0000-0000-0000000000a1/no-session.wav', 'c1170000-0000-0000-0000-0000000000a1') $$,
  '42501', null, 'no session_id: INSERT is refused');
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 0,
  'no session_id: SELECT sees nothing');

-- ---------------------------------------------------------------------------
-- 3. A live session: the four verbs work as before, and only on the own prefix.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-0000000005a1', '{"app":"goodparts"}'), true);

select lives_ok(
  $$ insert into storage.objects (bucket_id, name, owner_id)
     values ('entry-audio', 'c1170000-0000-0000-0000-0000000000a1/new.wav', 'c1170000-0000-0000-0000-0000000000a1') $$,
  'live session: INSERT under the own prefix');
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 2,
  'live session: SELECT sees the own two objects and no other prefix');
select is(pg_temp.goo1170_rows_touched(
  $$ update storage.objects set updated_at = now() where name = 'c1170000-0000-0000-0000-0000000000a1/take.wav' $$), 1,
  'live session: UPDATE of the own take');
select is(pg_temp.goo1170_rows_touched(
  $$ delete from storage.objects where name = 'c1170000-0000-0000-0000-0000000000a1/new.wav' $$), 1,
  'live session: DELETE of the own object');
select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner_id)
     values ('entry-audio', 'c1170000-0000-0000-0000-0000000000b1/forged.wav', 'c1170000-0000-0000-0000-0000000000a1') $$,
  '42501', null, 'live session: another prefix is still refused (the prefix policies are unchanged)');

-- The other user's live session sees only their own, empty, prefix.
select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000b1', 'c1170000-0000-0000-0000-0000000005b1'), true);
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 0,
  'the other user''s live session sees none of alder''s objects');

-- ---------------------------------------------------------------------------
-- 4. Connector tokens: unchanged. Live reads; dead still refused; no delete, as GOO-1040 set.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-0000000005a3',
                  '{"client_id":"c1170000-0000-0000-0000-0000000000c1"}'), true);
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 1,
  'live connector session: reads the own prefix as before');
select is(pg_temp.goo1170_rows_touched(
  $$ delete from storage.objects where name = 'c1170000-0000-0000-0000-0000000000a1/take.wav' $$), 0,
  'live connector session: still cannot delete entry audio (objects_entry_audio_delete_no_connector)');

select set_config('request.jwt.claims', pg_temp.goo1170_claims('c1170000-0000-0000-0000-0000000000a1', 'c1170000-0000-0000-0000-00000000dead',
                  '{"client_id":"c1170000-0000-0000-0000-0000000000c1"}'), true);
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 0,
  'dead connector session: refused, as GOO-935 already had it');

-- ---------------------------------------------------------------------------
-- 5. anon and service_role are not in the policy's path.
-- ---------------------------------------------------------------------------
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 0,
  'anon still sees nothing (no policy is granted to anon)');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 2,
  'service_role bypasses RLS and sees every object, the dead prefix''s leftover included');

select * from finish();
rollback;
