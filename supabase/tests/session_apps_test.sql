-- GOO-855: which app a session belongs to, the bind that records it, and the access token hook that
-- stamps it as the `app` claim (20261007000110).
--
--   A. Structure: the three private tables are server-only (RLS on, no policy, no grant to any API
--      role); the connector allowlist is owner-only: no API role, service_role included, holds
--      anything on it; the hook and the bind functions are SECURITY DEFINER with an empty search_path, owned
--      by postgres; only supabase_auth_admin may run the hook and only service_role the bind.
--   B. Every status bind_session_app returns, in the order it checks them, and the row each leaves.
--   C. linkIdentity with an id_token, as GoTrue does it: a NEW session, which binds; the old
--      anonymous session keeps its assertion and cannot take the token. Then the asserted ->
--      verified upgrade, kept only as a defence, and the immutability trigger that allows nothing else.
--   D. The id_token replay ledger: idempotent for the session that spent the token, refused for any
--      other, kept after the session that spent it is gone, pruned by the bind and by pg_cron.
--   E. The hook, called directly with GoTrue-shaped events (review item 12): unbound sessions pass
--      through unchanged, each app is stamped, asserted rows only while anonymous, a connector token
--      (client_id) gets the app of its private.oauth_client_apps row only when auth.oauth_clients
--      holds that client live, confidential and authenticating with a secret, and otherwise
--      nothing (a public client, even one with a secret method, a deleted one, auth method 'none',
--      no row, a non-uuid client_id, which is refused before any cast), the allowlist key is a
--      canonical lowercase uuid,
--      never the session's binding, a sub that does not own the session gets nothing, malformed
--      claims pass through, an error or a statement_timeout cancel inside the hook returns the event
--      instead of raising.
--
-- NOT HERE: the refresh path through GoTrue. No CI job starts Auth, so the PR records a scripted
-- run against a full local `supabase start` instead (review item 12).
begin;
select plan(156);

-- ---- Fixtures --------------------------------------------------------------------------------
-- a1: anonymous. a2: anonymous, made permanent and bound with a token on the same young session
-- (the defensive upgrade). a3: anonymous for hours, then linkIdentity with a Google id_token, which
-- GoTrue answers with a new session. b1: permanent, with Google and Apple identities. c1: permanent,
-- Google identity. All synthetic.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0a855000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0a855000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0a855000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now() - interval '3 hours', now(), true),
  ('0a855000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo855-b@test.dev', now(), now(), false),
  ('0a855000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo855-c@test.dev', now(), now(), false);

insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values
  ('goo855-google-b', '0a855000-0000-0000-0000-0000000000b1', '{}'::jsonb, 'google', now(), now()),
  ('goo855-apple-b',  '0a855000-0000-0000-0000-0000000000b1', '{}'::jsonb, 'apple',  now(), now()),
  ('goo855-google-c', '0a855000-0000-0000-0000-0000000000c1', '{}'::jsonb, 'google', now(), now());

-- Sessions. now() is the transaction's start, so `created_at = now()` and `iat = now()` coincide.
insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values
  ('0a855000-0000-0000-0000-0000000005a1', '0a855000-0000-0000-0000-0000000000a1', now(), now(), null),
  ('0a855000-0000-0000-0000-0000000005a2', '0a855000-0000-0000-0000-0000000000a2', now(), now(), null),
  ('0a855000-0000-0000-0000-0000000005a3', '0a855000-0000-0000-0000-0000000000a3', now() - interval '3 hours', now(), null),
  ('0a855000-0000-0000-0000-0000000005b1', '0a855000-0000-0000-0000-0000000000b1', now() - interval '30 seconds', now(), null),
  ('0a855000-0000-0000-0000-0000000005b2', '0a855000-0000-0000-0000-0000000000b1', now() - interval '1 hour', now(), null),
  ('0a855000-0000-0000-0000-0000000005b3', '0a855000-0000-0000-0000-0000000000b1', now(), now(), now() - interval '1 minute'),
  ('0a855000-0000-0000-0000-0000000005b4', '0a855000-0000-0000-0000-0000000000b1', now(), now(), null),
  ('0a855000-0000-0000-0000-0000000005b5', '0a855000-0000-0000-0000-0000000000b1', now(), now(), now() + interval '1 hour'),
  ('0a855000-0000-0000-0000-0000000005c1', '0a855000-0000-0000-0000-0000000000c1', now(), now(), null),
  -- Hook fixtures, bound directly below.
  ('0a855000-0000-0000-0000-000000000e01', '0a855000-0000-0000-0000-0000000000c1', now(), now(), null),
  ('0a855000-0000-0000-0000-000000000e02', '0a855000-0000-0000-0000-0000000000c1', now(), now(), null),
  ('0a855000-0000-0000-0000-000000000e03', '0a855000-0000-0000-0000-0000000000c1', now(), now(), null),
  ('0a855000-0000-0000-0000-000000000e04', '0a855000-0000-0000-0000-0000000000c1', now(), now(), null),
  ('0a855000-0000-0000-0000-000000000e05', '0a855000-0000-0000-0000-0000000000a1', now(), now(), null),
  ('0a855000-0000-0000-0000-000000000e06', '0a855000-0000-0000-0000-0000000000c1', now(), now(), null);

-- The service_role call path, as the edge function makes it: the public wrapper.
create function pg_temp.bind(p_user text, p_session text, p_app text, p_evidence text,
                             p_provider text default null, p_sub text default null,
                             p_iat timestamptz default null, p_key text default null,
                             p_expires timestamptz default null)
returns text language sql as $$
  select public.bind_session_app(p_user::uuid, p_session::uuid, p_app, p_evidence, p_provider,
                                 p_sub, p_iat, case when p_key is null then null
                                                    else sha256(convert_to(p_key, 'UTF8')) end,
                                 coalesce(p_expires, case when p_key is not null
                                                          then now() + interval '11 minutes' end))
         ->> 'status'
$$;

create function pg_temp.row_of(p_session text) returns text language sql as $$
  select coalesce((select a.app || '/' || a.evidence || '/' || (a.verified_at is not null)::text
                     from private.session_apps a where a.session_id = p_session::uuid), 'none')
$$;

-- A GoTrue-shaped custom access token hook event: user_id, claims, authentication_method.
-- is_anonymous is omitted when p_anon is null; session_id when p_session is null.
create function pg_temp.event(p_sub text, p_session text, p_anon jsonb default 'true'::jsonb)
returns jsonb language sql as $$
  select jsonb_build_object(
    'user_id', p_sub,
    'authentication_method', 'anonymous',
    'claims', jsonb_strip_nulls(jsonb_build_object(
      'aud', 'authenticated', 'exp', 1791400000, 'iat', 1791396400,
      'iss', 'http://127.0.0.1:54321/auth/v1', 'sub', p_sub, 'email', '', 'phone', '',
      'role', 'authenticated', 'aal', 'aal1', 'session_id', p_session,
      'app_metadata', '{}'::jsonb, 'user_metadata', '{}'::jsonb,
      'amr', '[{"method":"anonymous","timestamp":1791396400}]'::jsonb,
      'is_anonymous', p_anon)))
$$;

create function pg_temp.hook(p_event jsonb) returns jsonb language sql as $$
  select private.custom_access_token_hook(p_event)
$$;

-- ---- A. Structure ----------------------------------------------------------------------------

select has_table('private', 'session_apps', 'private.session_apps exists');
select has_table('private', 'id_token_replay', 'private.id_token_replay exists');
select ok((select bool_and(relrowsecurity) from pg_class
            where oid in ('private.session_apps'::regclass, 'private.id_token_replay'::regclass)),
          'RLS is on for both tables');
select is_empty(
  $$ select policyname from pg_policies where schemaname = 'private'
       and tablename in ('session_apps', 'id_token_replay') $$,
  'neither table carries a policy: every read and write goes through the functions');
select is_empty(
  $$ select c.relname || ' ' || coalesce(pg_get_userbyid(nullif(a.grantee, 0)), 'PUBLIC') || ' ' || a.privilege_type
       from pg_class c cross join lateral aclexplode(c.relacl) a
      where c.oid in ('private.session_apps'::regclass, 'private.id_token_replay'::regclass)
        and (a.grantee = 0 or pg_get_userbyid(a.grantee) <> 'postgres') $$,
  'no role but the owner holds any privilege on either table');
select is(
  (select array_agg(distinct pg_get_userbyid(relowner)::text) from pg_class
    where oid in ('private.session_apps'::regclass, 'private.id_token_replay'::regclass)),
  array['postgres'], 'postgres owns both tables');

select ok((select prosecdef from pg_proc where oid = 'private.custom_access_token_hook(jsonb)'::regprocedure),
          'the hook is SECURITY DEFINER: an invoker reading an RLS table with no policy would stamp nothing');
select is((select provolatile::text from pg_proc where oid = 'private.custom_access_token_hook(jsonb)'::regprocedure),
          's', 'the hook is STABLE');
select ok((select proconfig @> array['search_path=""', 'lock_timeout=100ms']
             from pg_proc where oid = 'private.custom_access_token_hook(jsonb)'::regprocedure),
          'the hook pins an empty search_path and a 100 ms lock_timeout');
select is(
  (select pg_get_userbyid(proowner)::text from pg_proc where oid = 'private.custom_access_token_hook(jsonb)'::regprocedure),
  'postgres', 'postgres owns the hook');
select ok(has_function_privilege('supabase_auth_admin', 'private.custom_access_token_hook(jsonb)', 'execute'),
          'supabase_auth_admin may execute the hook');
select ok(has_schema_privilege('supabase_auth_admin', 'private', 'usage'),
          'supabase_auth_admin may use schema private');
select is_empty(
  $$ select r from unnest(array['anon', 'authenticated', 'service_role']) r
      where has_function_privilege(r, 'private.custom_access_token_hook(jsonb)', 'execute') $$,
  'no API role may execute the hook');
select is_empty(
  $$ select a.privilege_type from pg_proc p cross join lateral aclexplode(p.proacl) a
      where p.oid = 'private.custom_access_token_hook(jsonb)'::regprocedure and a.grantee = 0 $$,
  'PUBLIC holds nothing on the hook');
select is_empty(
  $$ select r from unnest(array['anon', 'authenticated', 'service_role']) r
      where has_schema_privilege(r, 'private', 'usage') $$,
  'no API role may use schema private');
select ok(
  (select bool_and(not regexp_replace(prosrc, '--[^\n]*', '', 'g') ~* '\m(insert|update|delete|truncate|merge)\M')
     from pg_proc where oid = 'private.custom_access_token_hook(jsonb)'::regprocedure),
  'the hook contains no DML: dropping an asserted row means not stamping it, never deleting it');

select has_table('private', 'oauth_client_apps', 'private.oauth_client_apps exists');
select ok((select relrowsecurity from pg_class where oid = 'private.oauth_client_apps'::regclass),
          'RLS is on for the connector allowlist');
select is_empty(
  $$ select policyname from pg_policies where schemaname = 'private' and tablename = 'oauth_client_apps' $$,
  'the connector allowlist carries no policy');
select is(
  (select array_agg(g order by g) from (
     select coalesce(pg_get_userbyid(nullif(a.grantee, 0)), 'PUBLIC') || ' ' || a.privilege_type g
       from pg_class c cross join lateral aclexplode(c.relacl) a
      where c.oid = 'private.oauth_client_apps'::regclass
        and (a.grantee = 0 or pg_get_userbyid(a.grantee) <> 'postgres')) x),
  null::text[],
  'on the connector allowlist no role but its owner holds anything');
select is((select pg_get_userbyid(relowner)::text from pg_class where oid = 'private.oauth_client_apps'::regclass),
          'postgres', 'postgres owns the connector allowlist');
select is_empty(
  $$ select 1 from private.oauth_client_apps $$,
  'the connector allowlist ships empty: the owner adds each reviewed client_id');
select throws_ok(
  $$ insert into private.oauth_client_apps (client_id, app, approved_by)
     values ('0a855000-0000-0000-0000-0000000000ff', 'chatgpt', 'goo855 test') $$,
  '23514', 'new row for relation "oauth_client_apps" violates check constraint "oauth_client_apps_app_check"',
  'the allowlist accepts only the four apps');
select throws_ok(
  $$ insert into private.oauth_client_apps (client_id, app) values ('0a855000-0000-0000-0000-0000000000ff', 'goodparts') $$,
  '23502', null, 'an allowlist row names who approved it');
select throws_ok(
  $$ insert into private.oauth_client_apps (client_id, app, approved_by) values ('goo855-not-a-uuid', 'goodparts', 'goo855 test') $$,
  '23514', 'new row for relation "oauth_client_apps" violates check constraint "oauth_client_apps_client_id_check"',
  'the allowlist refuses a key that is not a uuid: no claims.client_id could ever match it');
select throws_ok(
  $$ insert into private.oauth_client_apps (client_id, app, approved_by)
     values ('0A855000-0000-0000-0000-0000000000FF', 'goodparts', 'goo855 test') $$,
  '23514', 'new row for relation "oauth_client_apps" violates check constraint "oauth_client_apps_client_id_check"',
  'the allowlist refuses an uppercase uuid: GoTrue issues claims.client_id lowercase and the hook compares exact text');

select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""']
                   and pg_get_userbyid(p.proowner) = 'postgres')
     from pg_proc p
    where p.oid in ('private.bind_session_app(uuid,uuid,text,text,text,text,timestamptz,bytea,timestamptz)'::regprocedure,
                    'public.bind_session_app(uuid,uuid,text,text,text,text,timestamptz,bytea,timestamptz)'::regprocedure)),
  'both bind functions are SECURITY DEFINER, search_path empty, owned by postgres');
select is_empty(
  $$ select r from unnest(array['anon', 'authenticated', 'service_role']) r
      where has_function_privilege(r, 'private.bind_session_app(uuid,uuid,text,text,text,text,timestamptz,bytea,timestamptz)', 'execute') $$,
  'no API role may execute private.bind_session_app directly');
select ok(has_function_privilege('service_role',
            'public.bind_session_app(uuid,uuid,text,text,text,text,timestamptz,bytea,timestamptz)', 'execute'),
          'service_role may execute the public wrapper');
select is_empty(
  $$ select r from unnest(array['anon', 'authenticated']) r
      where has_function_privilege(r, 'public.bind_session_app(uuid,uuid,text,text,text,text,timestamptz,bytea,timestamptz)', 'execute') $$,
  'neither anon nor authenticated may execute the public wrapper');
select is_empty(
  $$ select r from unnest(array['anon', 'authenticated', 'service_role']) r
      where has_function_privilege(r, 'private.purge_id_token_replay()', 'execute') $$,
  'no API role may execute the replay purge');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a855000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select throws_ok(
  $$ select public.bind_session_app('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1',
                                    'goodparts', 'asserted', null, null, null, null, null) $$,
  '42501', null, 'a signed-in client cannot bind its own session through PostgREST');
reset role;
set local role anon;
set local "request.jwt.claims" = '{"role":"anon"}';
select throws_ok(
  $$ select public.bind_session_app('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1',
                                    'goodparts', 'asserted', null, null, null, null, null) $$,
  '42501', null, 'anon cannot bind a session');
select throws_ok(
  $$ select private.custom_access_token_hook('{}'::jsonb) $$,
  '42501', null, 'anon cannot call the hook');
reset role;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a1'), 'none', 'the refused calls wrote nothing');

-- ---- B. Bind statuses, in check order --------------------------------------------------------

-- 1 invalid
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1', 'chatgpt', 'asserted'),
          'invalid', 'invalid: an app outside the registry');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1', 'goodparts', 'backfill'),
          'invalid', 'invalid: evidence the bind may not write (backfill)');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1', 'goodparts', 'nonsense'),
          'invalid', 'invalid: evidence outside the list');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       null, 'goo855-google-b', now(), 'k-invalid-1'),
          'invalid', 'invalid: an id_token bind without a provider');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       'facebook', 'goo855-google-b', now(), 'k-invalid-2'),
          'invalid', 'invalid: a provider other than apple or google');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       'google', null, now(), 'k-invalid-3'),
          'invalid', 'invalid: an id_token bind without a sub');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', null, 'k-invalid-4'),
          'invalid', 'invalid: an id_token bind without an iat');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now()),
          'invalid', 'invalid: an id_token bind without a replay key');
select is((public.bind_session_app('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1',
            'goodparts', 'id_token_aud', 'google', 'goo855-google-b', now(), '\x00ff'::bytea,
            now() + interval '11 minutes')) ->> 'status',
          'invalid', 'invalid: a replay key that is not a sha256 digest');
select is(pg_temp.bind(null, '0a855000-0000-0000-0000-0000000005a1', 'goodparts', 'asserted'),
          'invalid', 'invalid: no user');
select is((select count(*)::int from private.session_apps), 0, 'no invalid call wrote a row');
select is((select count(*)::int from private.id_token_replay), 0, 'no invalid call spent a replay key');

-- 2 session_gone
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-00000000dead', 'goodparts', 'asserted'),
          'session_gone', 'session_gone: no such session');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005a1', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-gone-1'),
          'session_gone', 'session_gone: user B cannot bind user A''s session, even with B''s own valid token');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a1'), 'none', '... and no row was written for A''s session');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b3', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-gone-2'),
          'session_gone', 'session_gone: a session past its not_after');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b5', 'meditation', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-live-notafter'),
          'bound', 'a session whose not_after is still ahead binds');

-- 3 not_anonymous
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b4', 'goodparts', 'asserted'),
          'not_anonymous', 'not_anonymous: a permanent account cannot assert its app');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005b4'), 'none', '... and nothing was written');

-- 4 identity_mismatch
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b4', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-c', now(), 'k-mismatch-1'),
          'identity_mismatch', 'identity_mismatch: user C''s Google token against user B''s session');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b4', 'goodparts', 'id_token_aud',
                       'apple', 'goo855-google-b', now(), 'k-mismatch-2'),
          'identity_mismatch', 'identity_mismatch: the right sub under the wrong provider');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-mismatch-3'),
          'identity_mismatch', 'identity_mismatch: user B''s token against anonymous user A''s own session');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a1'), 'none', '... and no row was written for A');
select is((select count(*)::int from private.id_token_replay
            where replay_key in (sha256(convert_to('k-mismatch-1', 'UTF8')), sha256(convert_to('k-mismatch-3', 'UTF8')))),
          0, 'a refused token spends no replay key');

-- 5 session_older_than_token
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b2', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-older-1'),
          'session_older_than_token', 'session_older_than_token: a session minted an hour before the token');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005b2'), 'none', '... and nothing was written');

-- 7 bound (a session 30 s older than iat is inside the 60 s tolerance)
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-b1'),
          'bound', 'bound: a verified Google token on a session minted 30 s before its iat');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005b1'), 'goodparts/id_token_aud/true',
          '... the row is goodparts, id_token_aud, verified_at set');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1', 'goodparts', 'asserted'),
          'bound', 'bound: an anonymous session asserts goodparts');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a1'), 'goodparts/asserted/false',
          '... the row is goodparts, asserted, verified_at null');
select is((select user_id::text from private.session_apps where session_id = '0a855000-0000-0000-0000-0000000005a1'),
          '0a855000-0000-0000-0000-0000000000a1', '... and records its user');
select is(
  public.bind_session_app('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1',
                          'goodparts', 'asserted', null, null, null, null, null),
  '{"status":"already_bound","app":"goodparts","evidence":"asserted"}'::jsonb,
  'already_bound: the same assertion again, with the stored app and evidence');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       'apple', 'goo855-apple-b', now(), 'k-b1-apple'),
          'already_bound', 'already_bound: a second verified token for the same app');
select is(
  public.bind_session_app('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-0000000005a1',
                          'becomingone', 'asserted', null, null, null, null, null),
  '{"status":"conflict","app":"goodparts","evidence":"asserted"}'::jsonb,
  'conflict: a session bound to goodparts cannot be rebound to becomingone, and says what it holds');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a1'), 'goodparts/asserted/false',
          '... the first bind stands');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'simplerituals', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-b1-other-app'),
          'conflict', 'conflict: a verified token cannot move a verified session to another app');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005b1'), 'goodparts/id_token_aud/true',
          '... and the row is unchanged');

-- ---- C. linkIdentity, the upgrade, and the trigger ------------------------------------------

-- a3 has been anonymous since it opened the app, three hours ago.
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a3', '0a855000-0000-0000-0000-0000000005a3', 'goodparts', 'asserted'),
          'bound', 'a3 asserts goodparts on its three-hour-old anonymous session');
-- linkIdentity({provider, token}) posts the id_token grant with link_identity: GoTrue links the
-- identity, makes the user permanent and issues a NEW session (IssueRefreshToken never reuses the
-- caller's). The client switches to it; the old session lives on until it expires or signs out.
update auth.users set is_anonymous = false where id = '0a855000-0000-0000-0000-0000000000a3';
insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values ('goo855-google-a3', '0a855000-0000-0000-0000-0000000000a3', '{}'::jsonb, 'google', now(), now());
insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values ('0a855000-0000-0000-0000-0000000005a4', '0a855000-0000-0000-0000-0000000000a3', now(), now(), null);
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a3', '0a855000-0000-0000-0000-0000000005a4', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-a3', now() - interval '20 seconds', 'k-a3'),
          'bound', 'the session linkIdentity minted binds with the token that minted it');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a4'), 'goodparts/id_token_aud/true',
          '... verified, so the hook stamps it whatever is_anonymous says');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a3', '0a855000-0000-0000-0000-0000000005a3', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-a3', now() - interval '20 seconds', 'k-a3-old'),
          'session_older_than_token', 'a fresh token cannot reach back to the old anonymous session, asserted or not');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a3'), 'goodparts/asserted/false',
          '... which keeps its assertion, honoured only while its tokens say anonymous');
select is(pg_temp.hook(pg_temp.event('0a855000-0000-0000-0000-0000000000a3', '0a855000-0000-0000-0000-0000000005a4', 'false'))
            -> 'claims' ->> 'app', 'goodparts', 'the hook stamps the linked session goodparts');
select is(pg_temp.hook(pg_temp.event('0a855000-0000-0000-0000-0000000000a3', '0a855000-0000-0000-0000-0000000005a3', 'false'))
            -> 'claims' ->> 'app', null, 'the old session, refreshed after the link, carries no app claim');

-- The upgrade branch is a defence, not a path GoTrue takes: it needs a session younger than the
-- token's iat + 60 s that already holds an assertion. a2's session is that young.

select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a2', '0a855000-0000-0000-0000-0000000005a2', 'goodparts', 'asserted'),
          'bound', 'a2 asserts goodparts while anonymous');
-- a2 becomes permanent with a Google identity while keeping its young session.
update auth.users set is_anonymous = false where id = '0a855000-0000-0000-0000-0000000000a2';
insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values ('goo855-google-a2', '0a855000-0000-0000-0000-0000000000a2', '{}'::jsonb, 'google', now(), now());
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a2', '0a855000-0000-0000-0000-0000000005a2', 'goodparts', 'asserted'),
          'not_anonymous', 'once permanent, a2 can no longer assert (is_anonymous re-read live)');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a2', '0a855000-0000-0000-0000-0000000005a2', 'becomingone', 'id_token_aud',
                       'google', 'goo855-google-a2', now(), 'k-a2-wrong-app'),
          'conflict', 'a verified token for another app cannot upgrade an asserted goodparts row');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a2'), 'goodparts/asserted/false', '... it stays asserted');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a2', '0a855000-0000-0000-0000-0000000005a2', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-a2', now(), 'k-a2'),
          'upgraded', 'upgraded: the same session, the same app, now with a verified token');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a2'), 'goodparts/id_token_aud/true',
          '... evidence id_token_aud and verified_at stamped');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000a2', '0a855000-0000-0000-0000-0000000005a2', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-a2', now(), 'k-a2'),
          'already_bound', 'the same token again on the same session is idempotent');

select throws_ok(
  $$ update private.session_apps set app = 'meditation' where session_id = '0a855000-0000-0000-0000-0000000005b1' $$,
  '42501', 'session_apps_immutable', 'the trigger refuses a change of app');
select throws_ok(
  $$ update private.session_apps set evidence = 'asserted', verified_at = null
      where session_id = '0a855000-0000-0000-0000-0000000005b1' $$,
  '42501', 'session_apps_immutable', 'the trigger refuses a downgrade to asserted');
select throws_ok(
  $$ update private.session_apps set evidence = 'backfill' where session_id = '0a855000-0000-0000-0000-0000000005a1' $$,
  '42501', 'session_apps_immutable', 'the trigger refuses asserted -> backfill');
select throws_ok(
  $$ update private.session_apps set evidence = 'id_token_aud', verified_at = now(),
                                     user_id = '0a855000-0000-0000-0000-0000000000b1'
      where session_id = '0a855000-0000-0000-0000-0000000005a1' $$,
  '42501', 'session_apps_immutable', 'the trigger refuses an upgrade that also moves the user');
select throws_ok(
  $$ update private.session_apps set evidence = 'id_token_aud', verified_at = null
      where session_id = '0a855000-0000-0000-0000-0000000005a1' $$,
  '42501', 'session_apps_immutable', 'the trigger refuses an upgrade with no verified_at');
select throws_ok(
  $$ update private.session_apps set bound_at = now() - interval '1 day' where session_id = '0a855000-0000-0000-0000-0000000005b1' $$,
  '42501', 'session_apps_immutable', 'the trigger refuses rewriting bound_at');
select lives_ok(
  $$ update private.session_apps set evidence = 'app_attest', verified_at = now()
      where session_id = '0a855000-0000-0000-0000-0000000005a1' $$,
  'the trigger allows asserted -> app_attest on the same session and app');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005a1'), 'goodparts/app_attest/true', '... and it landed');
select throws_ok(
  $$ insert into private.session_apps (session_id, user_id, app, evidence)
     values ('0a855000-0000-0000-0000-0000000005c1', '0a855000-0000-0000-0000-0000000000c1', 'chatgpt', 'backfill') $$,
  '23514', null, 'the app CHECK refuses an app outside the registry');
select throws_ok(
  $$ insert into private.session_apps (session_id, user_id, app, evidence)
     values ('0a855000-0000-0000-0000-0000000005c1', '0a855000-0000-0000-0000-0000000000c1', 'goodparts', 'vibes') $$,
  '23514', null, 'the evidence CHECK refuses evidence outside the list');

-- ---- D. The replay ledger --------------------------------------------------------------------

select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b4', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-b1'),
          'replayed', 'replayed: the token b1''s session spent cannot bind b4, another of the same user''s sessions');
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005b4'), 'none', '... and b4 stays unbound');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b1', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-b1'),
          'already_bound', 'the same token on the session that spent it is idempotent, not replayed');
select is((select session_id::text || ' ' || (expires_at > now())::text from private.id_token_replay
            where replay_key = sha256(convert_to('k-b1', 'UTF8'))),
          '0a855000-0000-0000-0000-0000000005b1 true', 'the ledger holds the key against the session that spent it');

-- A sign-out deletes the session; its binding cascades away, its spent key does not.
delete from auth.sessions where id = '0a855000-0000-0000-0000-0000000005b1';
select is(pg_temp.row_of('0a855000-0000-0000-0000-0000000005b1'), 'none', 'deleting a session cascades its binding');
select is((select count(*)::int from private.id_token_replay where replay_key = sha256(convert_to('k-b1', 'UTF8'))),
          1, '... but the spent key outlives it');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b4', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-b1'),
          'replayed', 'so the token still cannot bind another session after a sign-out');

-- Expired keys: the bind prunes them, so a key past its expiry no longer blocks.
insert into private.id_token_replay (replay_key, session_id, expires_at) values
  (sha256(convert_to('k-expired', 'UTF8')), '0a855000-0000-0000-0000-00000000dead', now() - interval '1 second'),
  (sha256(convert_to('k-expired-2', 'UTF8')), '0a855000-0000-0000-0000-00000000dead', now() - interval '1 day'),
  (sha256(convert_to('k-live', 'UTF8')), '0a855000-0000-0000-0000-00000000dead', now() + interval '1 day');
select is(pg_temp.bind('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-0000000005b4', 'goodparts', 'id_token_aud',
                       'google', 'goo855-google-b', now(), 'k-expired'),
          'bound', 'an expired ledger entry is pruned and does not block');
select is((select count(*)::int from private.id_token_replay where expires_at < now()), 0,
          'the bind pruned every expired key');
select is((select session_id::text from private.id_token_replay where replay_key = sha256(convert_to('k-expired', 'UTF8'))),
          '0a855000-0000-0000-0000-0000000005b4', '... and recorded the key against the new session');
select ok((select expires_at >= now() + interval '1 minute' from private.id_token_replay
            where replay_key = sha256(convert_to('k-expired', 'UTF8'))),
          'a key is kept at least a minute');
insert into private.id_token_replay (replay_key, session_id, expires_at) values
  (sha256(convert_to('k-expired-3', 'UTF8')), '0a855000-0000-0000-0000-00000000dead', now() - interval '1 hour');
select is(private.purge_id_token_replay(), 1, 'purge_id_token_replay deletes expired keys and counts them');
select is((select count(*)::int from private.id_token_replay where replay_key = sha256(convert_to('k-live', 'UTF8'))),
          1, '... and keeps live ones');
select is(
  (select schedule || ' | ' || command from cron.job where jobname = 'purge-id-token-replay'),
  '23 * * * * |  select private.purge_id_token_replay() ',
  'pg_cron runs the purge hourly');

-- Deleting the user cascades every binding of theirs.
select is((select count(*)::int from private.session_apps where user_id = '0a855000-0000-0000-0000-0000000000a2'), 1,
          'a2 has one binding');
delete from auth.users where id = '0a855000-0000-0000-0000-0000000000a2';
select is((select count(*)::int from private.session_apps where user_id = '0a855000-0000-0000-0000-0000000000a2'), 0,
          'deleting the user cascades its bindings');

-- ---- E. The hook -----------------------------------------------------------------------------

insert into private.session_apps (session_id, user_id, app, evidence, verified_at) values
  ('0a855000-0000-0000-0000-000000000e01', '0a855000-0000-0000-0000-0000000000c1', 'goodparts', 'backfill', null),
  ('0a855000-0000-0000-0000-000000000e02', '0a855000-0000-0000-0000-0000000000c1', 'becomingone', 'backfill', null),
  ('0a855000-0000-0000-0000-000000000e03', '0a855000-0000-0000-0000-0000000000c1', 'meditation', 'id_token_aud', now()),
  ('0a855000-0000-0000-0000-000000000e04', '0a855000-0000-0000-0000-0000000000c1', 'simplerituals', 'client_id', null),
  ('0a855000-0000-0000-0000-000000000e05', '0a855000-0000-0000-0000-0000000000a1', 'becomingone', 'asserted', null),
  ('0a855000-0000-0000-0000-000000000e06', '0a855000-0000-0000-0000-0000000000c1', 'goodparts', 'asserted', null);

create temp table _e (name text primary key, event jsonb) on commit drop;
insert into _e values
  ('unbound',     pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-0000000005c1', 'false')),
  ('goodparts',   pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-000000000e01', 'false')),
  ('becomingone', pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-000000000e02', 'false')),
  ('meditation',      pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-000000000e03', 'false')),
  ('simplerituals', pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-000000000e04', 'false')),
  ('asserted_anon', pg_temp.event('0a855000-0000-0000-0000-0000000000a1', '0a855000-0000-0000-0000-000000000e05', 'true')),
  ('asserted_perm', pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-000000000e06', 'false')),
  ('asserted_noflag', pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-000000000e06', null)),
  ('asserted_strflag', pg_temp.event('0a855000-0000-0000-0000-0000000000c1', '0a855000-0000-0000-0000-000000000e06', '"true"')),
  ('wrong_sub',   pg_temp.event('0a855000-0000-0000-0000-0000000000b1', '0a855000-0000-0000-0000-000000000e01', 'false')),
  ('bad_session', pg_temp.event('0a855000-0000-0000-0000-0000000000c1', 'not-a-uuid', 'false')),
  ('no_session',  pg_temp.event('0a855000-0000-0000-0000-0000000000c1', null, 'false')),
  ('bad_sub',     pg_temp.event('0a855000-0000-0000-0000-0000000000c1; drop', '0a855000-0000-0000-0000-000000000e01', 'false')),
  ('no_claims',   '{"user_id":"0a855000-0000-0000-0000-0000000000c1"}'::jsonb),
  ('claims_array', '{"user_id":"0a855000-0000-0000-0000-0000000000c1","claims":[1,2]}'::jsonb);
-- Connector tokens. GoTrue's claims.client_id is auth.oauth_clients.id as a string. ...cc is
-- allowlisted for goodparts and ...cd for becomingone, both confidential clients that authenticate
-- with a secret. ...ce is a confidential client anyone could register dynamically, with no
-- allowlist row. ...cf is allowlisted but PUBLIC (PKCE, no secret: any app can run its flow);
-- ...d1 is allowlisted and confidential but deleted; ...d2 is allowlisted and confidential with
-- auth method 'none'; ...d3 is allowlisted with no auth.oauth_clients row at all. ...d4 is
-- allowlisted, PUBLIC, yet has a secret hash and auth method client_secret_basic: the table links
-- the two fields by no constraint, so only the client_type check refuses it.
insert into auth.oauth_clients (id, client_secret_hash, registration_type, redirect_uris, grant_types,
                                client_name, client_type, token_endpoint_auth_method, deleted_at)
values
  ('0a855000-0000-0000-0000-0000000000cc', 'goo855-hash', 'manual', 'https://goo855.test/cb',
   'authorization_code,refresh_token', 'goo855 cc', 'confidential', 'client_secret_basic', null),
  ('0a855000-0000-0000-0000-0000000000cd', 'goo855-hash', 'manual', 'https://goo855.test/cb',
   'authorization_code,refresh_token', 'goo855 cd', 'confidential', 'client_secret_post', null),
  ('0a855000-0000-0000-0000-0000000000ce', 'goo855-hash', 'dynamic', 'https://goo855.test/cb',
   'authorization_code,refresh_token', 'goo855 ce', 'confidential', 'client_secret_basic', null),
  ('0a855000-0000-0000-0000-0000000000cf', null, 'dynamic', 'https://goo855.test/cb',
   'authorization_code,refresh_token', 'goo855 cf', 'public', 'none', null),
  ('0a855000-0000-0000-0000-0000000000d1', 'goo855-hash', 'manual', 'https://goo855.test/cb',
   'authorization_code,refresh_token', 'goo855 d1', 'confidential', 'client_secret_basic', now()),
  ('0a855000-0000-0000-0000-0000000000d2', null, 'manual', 'https://goo855.test/cb',
   'authorization_code,refresh_token', 'goo855 d2', 'confidential', 'none', null),
  ('0a855000-0000-0000-0000-0000000000d4', 'goo855-hash', 'manual', 'https://goo855.test/cb',
   'authorization_code,refresh_token', 'goo855 d4', 'public', 'client_secret_basic', null);
insert into private.oauth_client_apps (client_id, app, approved_by, note) values
  ('0a855000-0000-0000-0000-0000000000cc', 'goodparts', 'goo855 test', 'synthetic connector'),
  ('0a855000-0000-0000-0000-0000000000cd', 'becomingone', 'goo855 test', 'synthetic connector'),
  ('0a855000-0000-0000-0000-0000000000cf', 'goodparts', 'goo855 test', 'synthetic public client'),
  ('0a855000-0000-0000-0000-0000000000d1', 'goodparts', 'goo855 test', 'synthetic deleted client'),
  ('0a855000-0000-0000-0000-0000000000d2', 'goodparts', 'goo855 test', 'synthetic secretless client'),
  ('0a855000-0000-0000-0000-0000000000d3', 'goodparts', 'goo855 test', 'synthetic missing client'),
  ('0a855000-0000-0000-0000-0000000000d4', 'goodparts', 'goo855 test', 'synthetic public client with a secret');
insert into _e
select 'connector_unbound',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000cc"') from _e where name = 'unbound';
insert into _e
select 'connector_bound_other',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000cc"') from _e where name = 'becomingone';
insert into _e
select 'connector_row_app',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000cd"') from _e where name = 'goodparts';
insert into _e
select 'connector_unknown',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000ce"') from _e where name = 'unbound';
insert into _e
select 'connector_unknown_bound',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000ce"') from _e where name = 'goodparts';
insert into _e
select 'connector_public',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000cf"') from _e where name = 'becomingone';
insert into _e
select 'connector_deleted',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000d1"') from _e where name = 'becomingone';
insert into _e
select 'connector_auth_none',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000d2"') from _e where name = 'becomingone';
insert into _e
select 'connector_no_client_row',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000d3"') from _e where name = 'becomingone';
insert into _e
select 'connector_public_secret',
       jsonb_set(event, '{claims,client_id}', '"0a855000-0000-0000-0000-0000000000d4"') from _e where name = 'becomingone';
insert into _e
select 'connector_not_uuid',
       jsonb_set(event, '{claims,client_id}', '"goo855-not-a-uuid"') from _e where name = 'unbound';
insert into _e
select 'connector_not_uuid_bound',
       jsonb_set(event, '{claims,client_id}', '"goo855-not-a-uuid"') from _e where name = 'becomingone';
insert into _e
select 'client_id_number', jsonb_set(event, '{claims,client_id}', '42') from _e where name = 'goodparts';
insert into _e
select 'client_id_array',
       jsonb_set(event, '{claims,client_id}', '["0a855000-0000-0000-0000-0000000000cc"]') from _e where name = 'goodparts';
insert into _e
select 'client_id_json_null', jsonb_set(event, '{claims,client_id}', 'null') from _e where name = 'unbound';
insert into _e
select 'client_id_json_null_bound', jsonb_set(event, '{claims,client_id}', 'null') from _e where name = 'goodparts';

select is(pg_temp.hook(event)::text, event::text, 'an unbound session passes through byte-identical')
  from _e where name = 'unbound';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'goodparts', 'a goodparts binding is stamped app=goodparts')
  from _e where name = 'goodparts';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'becomingone', 'a becomingone binding is stamped app=becomingone')
  from _e where name = 'becomingone';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'meditation', 'a meditation binding is stamped app=meditation')
  from _e where name = 'meditation';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'simplerituals', 'a simplerituals binding is stamped app=simplerituals')
  from _e where name = 'simplerituals';
select is(pg_temp.hook(event), jsonb_set(event, '{claims,app}', '"goodparts"'),
          'stamping adds the app claim and changes nothing else')
  from _e where name = 'goodparts';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'becomingone', 'an asserted binding is stamped while the token is anonymous')
  from _e where name = 'asserted_anon';
select is(pg_temp.hook(event)::text, event::text, 'an asserted binding is not stamped once the account is permanent')
  from _e where name = 'asserted_perm';
select is(pg_temp.hook(event)::text, event::text, 'an asserted binding is not stamped when is_anonymous is missing')
  from _e where name = 'asserted_noflag';
select is(pg_temp.hook(event)::text, event::text, 'an asserted binding is not stamped when is_anonymous is the string "true"')
  from _e where name = 'asserted_strflag';
select is(pg_temp.hook(event)::text, event::text, 'a sub that does not own the session gets nothing')
  from _e where name = 'wrong_sub';
select is(pg_temp.hook(event)::text, event::text, 'a malformed session_id passes through without a cast error')
  from _e where name = 'bad_session';
select is(pg_temp.hook(event)::text, event::text, 'a missing session_id passes through')
  from _e where name = 'no_session';
select is(pg_temp.hook(event)::text, event::text, 'a malformed sub passes through without a cast error')
  from _e where name = 'bad_sub';
select is(pg_temp.hook(event)::text, event::text, 'an event without claims passes through')
  from _e where name = 'no_claims';
select is(pg_temp.hook(event)::text, event::text, 'claims that are not an object pass through')
  from _e where name = 'claims_array';
select is(pg_temp.hook(event), jsonb_set(event, '{claims,app}', '"goodparts"'),
          'an allowlisted confidential client with a secret auth method is stamped with its row''s app and keeps its client_id')
  from _e where name = 'connector_unbound';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'goodparts',
          'client_id is checked before the binding: an allowlisted connector token gets its row''s app whatever the session holds')
  from _e where name = 'connector_bound_other';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'becomingone',
          'the app comes from the allowlist row, not a fixed goodparts')
  from _e where name = 'connector_row_app';
select is(pg_temp.hook(event)::text, event::text,
          'a confidential client with no allowlist row (dynamic registration) passes through unstamped')
  from _e where name = 'connector_unknown';
select is(pg_temp.hook(event)::text, event::text,
          'an unknown client_id is never stamped from session_apps, even on a bound session')
  from _e where name = 'connector_unknown_bound';
select is(pg_temp.hook(event)::text, event::text,
          'an allowlisted PUBLIC client is never stamped: any app can run a PKCE flow with its client_id')
  from _e where name = 'connector_public';
select is(pg_temp.hook(event)::text, event::text,
          'an allowlisted confidential client that is deleted is not stamped')
  from _e where name = 'connector_deleted';
select is(pg_temp.hook(event)::text, event::text,
          'an allowlisted confidential client whose token_endpoint_auth_method is none is not stamped')
  from _e where name = 'connector_auth_none';
select is(pg_temp.hook(event)::text, event::text,
          'an allowlisted client_id with no auth.oauth_clients row is not stamped')
  from _e where name = 'connector_no_client_row';
select is(pg_temp.hook(event)::text, event::text,
          'an allowlisted PUBLIC client is not stamped even with a secret auth method: client_type is checked on its own')
  from _e where name = 'connector_public_secret';
-- These two show only the outcome: unchanged, and never the session's app. The cast error the guard
-- prevents would also end in the handler's unchanged event, so the guard itself is pinned below.
select is(pg_temp.hook(event)::text, event::text,
          'a non-uuid client_id passes through unchanged')
  from _e where name = 'connector_not_uuid';
select is(pg_temp.hook(event)::text, event::text,
          'a non-uuid client_id is never stamped from session_apps, even on a bound session')
  from _e where name = 'connector_not_uuid_bound';
select ok(
  (select strpos(src, $g$(v_client #>> '{}') !~ c_uuid then$g$) between 1
            and strpos(src, $c$(v_client #>> '{}')::uuid$c$) - 1
     from (select regexp_replace(prosrc, '--[^\n]*', '', 'g') src
             from pg_proc where oid = 'private.custom_access_token_hook(jsonb)'::regprocedure) f),
  'the hook regex-checks client_id before its uuid cast, so a non-uuid client_id never reaches the warning path');
select throws_ok(
  $$ select 1 from auth.oauth_clients where id = ('"goo855-not-a-uuid"'::jsonb #>> '{}')::uuid $$,
  '22P02', null, '... a cast the guard keeps the hook from attempting would raise');
select is(pg_temp.hook(event)::text, event::text, 'a numeric client_id passes through unstamped, without the session''s binding')
  from _e where name = 'client_id_number';
select is(pg_temp.hook(event)::text, event::text, 'an array client_id passes through unstamped, even when it holds an allowlisted id')
  from _e where name = 'client_id_array';
select is(pg_temp.hook(event)::text, event::text, 'a JSON-null client_id counts as absent')
  from _e where name = 'client_id_json_null';
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'goodparts',
          'a JSON-null client_id on a bound session still gets the session''s binding')
  from _e where name = 'client_id_json_null_bound';
select ok(not (pg_temp.hook(event) -> 'claims' ? 'client_id'), 'a hooked app token carries no client_id')
  from _e where name = 'goodparts';
select ok(not exists (select 1 from _e where (pg_temp.hook(event) -> 'claims' -> 'app') = 'null'::jsonb
                                         or pg_temp.hook(event) ? 'error'),
          'no event comes back with app = null or an error key');

-- Never raises: break the table under it, and the hook returns the event with a warning.
alter table private.session_apps rename to session_apps_goo855_moved;
select is(pg_temp.hook(event)::text, event::text, 'an error inside the hook returns the event unchanged instead of raising')
  from _e where name = 'goodparts';
alter table private.session_apps_goo855_moved rename to session_apps;
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'goodparts', '... and stamps again once the table is back')
  from _e where name = 'goodparts';

-- Never raises on a cancel either. EXCEPTION WHEN OTHERS does not catch query_canceled (57014),
-- which GoTrue's own `set local statement_timeout` (2 s for Postgres hooks) raises. A view that
-- sleeps stands in for a stalled primary-key probe; the 200 ms timeout fires inside the hook.
-- Without the handler the whole statement, and this test, aborts.
alter table private.session_apps rename to session_apps_goo855_moved;
create view private.session_apps as
  select m.* from private.session_apps_goo855_moved m where pg_sleep(2) is not null;
set local statement_timeout = '200ms';
select is(pg_temp.hook(event)::text, event::text, 'a statement_timeout inside the hook returns the event unchanged instead of raising')
  from _e where name = 'goodparts';
set local statement_timeout = 0;
drop view private.session_apps;
alter table private.session_apps_goo855_moved rename to session_apps;
select is(pg_temp.hook(event) -> 'claims' ->> 'app', 'goodparts', '... and stamps again once the probe is fast')
  from _e where name = 'goodparts';

-- NOT HERE: a call as supabase_auth_admin. Its role memberships are reserved to superusers, so
-- this test role cannot `set role` to it (pgmq_retention_test.sql meets the same limit). What that
-- role needs is EXECUTE on the hook and USAGE on private (section A); the body runs as postgres.
-- The PR records the same hook called over a direct supabase_auth_admin login instead.

-- ---- F. The hook never changes amr (GOO-1042) -------------------------------------------------
-- The vault (GOO-1028, decision 031 item 6) refuses tokens by their amr methods; that is what keeps a
-- service-role-minted session (magiclink, otp, recovery) away from it. If this hook ever rewrote amr
-- it would silently defeat that allowlist, so every event above, and amr shapes with several and
-- denied methods, must come back with claims.amr byte-identical and nothing but claims.app changed.
insert into _e
select 'amr_multi_' || name,
       jsonb_set(event, '{claims,amr}',
         '[{"method":"password","timestamp":1791396000},{"method":"oauth","timestamp":1791396400}]')
  from _e where name in ('unbound', 'goodparts', 'asserted_anon', 'asserted_perm', 'connector_row_app');
insert into _e
select 'amr_odd_' || name,
       jsonb_set(event, '{claims,amr}', '[{"method":"magiclink","timestamp":1791396000,"provider":"x"},"otp",null]')
  from _e where name in ('goodparts', 'connector_row_app');

select is_empty(
  $$ select name from _e
      where jsonb_typeof(event -> 'claims') = 'object'
        and (pg_temp.hook(event) #> '{claims,amr}')::text is distinct from (event #> '{claims,amr}')::text $$,
  'the hook returns claims.amr byte-identical for every event: bound, unbound, asserted, connector, invalid');
select is_empty(
  $$ select name from _e
      where jsonb_typeof(event -> 'claims') = 'object'
        and ((pg_temp.hook(event) -> 'claims') - 'app') is distinct from ((event -> 'claims') - 'app') $$,
  'the hook changes no claim but app');
select is_empty(
  $$ select name from _e where (pg_temp.hook(event) - 'claims') is distinct from (event - 'claims') $$,
  'the hook changes nothing outside claims');

select ok(obj_description('private.custom_access_token_hook(jsonb)'::regprocedure, 'pg_proc') like '%never amr%',
          'the hook''s comment says it must never change amr');

select * from finish();
rollback;
