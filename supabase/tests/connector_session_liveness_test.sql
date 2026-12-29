-- GOO-935: a ChatGPT connector token whose OAuth session is gone is refused at once, not at `exp`.
--
-- The connector's access token is an ordinary `authenticated` JWT carrying `client_id` and
-- `session_id`. Disconnecting (GOO-901: DELETE /auth/v1/user/oauth/grants) deletes that client's
-- auth.sessions row; Auth then answers 403 session_not_found, but PostgREST checked only the
-- signature and `exp`, so the token kept reading the journal for up to 3600 s. 20261002000015 adds:
--   * public.connector_session_live(), true for an app token (no client_id) and, for a connector
--     token, only while auth.sessions holds its session for the same uid and the same client;
--   * a RESTRICTIVE `<table>_connector_session_live` policy on every per-user table a connector
--     token can reach through RLS, and on storage.objects.
-- SECURITY DEFINER RPCs bypass RLS; GOO-937 closed that path with refuse_dead_connector() in every
-- client-callable definer function (section 5 here, every function in
-- connector_definer_liveness_test).
--
-- Fixtures write auth.sessions and auth.oauth_clients directly, in the shape measured on a scratch
-- stack after a real authorize -> consent -> /oauth/token flow, so a GoTrue schema change that
-- moves those columns breaks this file loudly.
begin;
select plan(75);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('0a935000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo935-alice@test.dev', now(), now()),
  ('0a935000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo935-bob@test.dev', now(), now());

insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values
  ('0a935000-0000-0000-0000-0000000000c1', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect',
   'authorization_code,refresh_token', 'ChatGPT', 'public', 'none'),
  ('0a935000-0000-0000-0000-0000000000c2', 'dynamic', 'https://example.test/callback',
   'authorization_code,refresh_token', 'Another client', 'public', 'none');

-- 5a1 alice's live connector session; 5a2 alice's app session; 5a3 a connector session past
-- not_after; 5a4 one with not_after ahead; 5a5 alice's session for the other client; 5b1 bob's
-- connector session.
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values
  ('0a935000-0000-0000-0000-0000000005a1', '0a935000-0000-0000-0000-0000000000a1', now(), now(), '0a935000-0000-0000-0000-0000000000c1', null),
  ('0a935000-0000-0000-0000-0000000005a2', '0a935000-0000-0000-0000-0000000000a1', now(), now(), null, null),
  ('0a935000-0000-0000-0000-0000000005a3', '0a935000-0000-0000-0000-0000000000a1', now(), now(), '0a935000-0000-0000-0000-0000000000c1', now() - interval '1 hour'),
  ('0a935000-0000-0000-0000-0000000005a4', '0a935000-0000-0000-0000-0000000000a1', now(), now(), '0a935000-0000-0000-0000-0000000000c1', now() + interval '1 hour'),
  ('0a935000-0000-0000-0000-0000000005a5', '0a935000-0000-0000-0000-0000000000a1', now(), now(), '0a935000-0000-0000-0000-0000000000c2', null),
  ('0a935000-0000-0000-0000-0000000005b1', '0a935000-0000-0000-0000-0000000000b1', now(), now(), '0a935000-0000-0000-0000-0000000000c1', null);

insert into public.entries (id, user_id, transcript) values
  ('0a935000-0000-0000-0000-00000000e0a1', '0a935000-0000-0000-0000-0000000000a1', 'alice entry'),
  ('0a935000-0000-0000-0000-00000000e0b1', '0a935000-0000-0000-0000-0000000000b1', 'bob entry');
insert into public.parts (id, user_id, name, canonical_name)
values ('0a935000-0000-0000-0000-00000000f0a1', '0a935000-0000-0000-0000-0000000000a1', 'Critic', 'critic');
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('0a935000-0000-0000-0000-00000000d0a1', '0a935000-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person');
insert into public.insights (id, user_id, type, title, body)
values ('0a935000-0000-0000-0000-00000000c0a1', '0a935000-0000-0000-0000-0000000000a1', 'pattern', 'a title', 'a body');
insert into public.prompts (id, user_id, type, text)
values ('0a935000-0000-0000-0000-00000000b0a1', '0a935000-0000-0000-0000-0000000000a1', 'reflect', 'what did you notice?');
insert into public.profiles (user_id, display_name) values ('0a935000-0000-0000-0000-0000000000a1', 'alice');
insert into public.memory (user_id, summary) values ('0a935000-0000-0000-0000-0000000000a1', 'alice memory');
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a935000-0000-0000-0000-0000000000a1/take.wav', '0a935000-0000-0000-0000-0000000000a1');

-- Rows a DML statement touched, run with the caller's role and claims (SECURITY INVOKER), so an
-- UPDATE or DELETE that RLS filters to nothing reads as 0. Rolled back with the transaction.
create function public.goo935_rows_touched(p_dml text) returns integer
language plpgsql security invoker set search_path = public as $fn$
declare n integer;
begin
  execute format('with t as (%s returning 1) select count(*)::integer from t', p_dml) into n;
  return n;
end $fn$;
grant execute on function public.goo935_rows_touched(text) to authenticated;

-- The text of an EXPLAIN ANALYZE, run as the caller.
create function public.goo935_plan(p_query text) returns text
language plpgsql security invoker set search_path = public as $fn$
declare line text; acc text := '';
begin
  for line in execute 'explain (analyze, costs off, timing off, summary off) ' || p_query loop
    acc := acc || line || E'\n';
  end loop;
  return acc;
end $fn$;
grant execute on function public.goo935_plan(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. The helper: its shape, then its answer for every claim shape.
-- ---------------------------------------------------------------------------
select ok(
  (select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=""']
     from pg_proc p where p.oid = 'public.connector_session_live()'::regprocedure),
  'connector_session_live is STABLE SECURITY DEFINER with an empty search_path');
select ok(has_function_privilege('authenticated', 'public.connector_session_live()', 'execute'),
  'authenticated can execute connector_session_live');
select ok(not has_function_privilege('anon', 'public.connector_session_live()', 'execute'),
  'anon cannot execute connector_session_live');

set local role authenticated;

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a1","client_id":"0a935000-0000-0000-0000-0000000000c1","scope":"openid"}';
select is(public.connector_session_live(), true, 'a connector token whose session is live is live');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a4","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), true, 'a connector session whose not_after is ahead is live');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector token with no session_id fails closed');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"not-a-uuid","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector token with a malformed session_id fails closed, without a cast error');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":12345,"client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector token with a numeric session_id fails closed');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a2","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector token naming the user''s app session (no client) is refused');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a5","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector token naming the same user''s session for another client is refused');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005b1","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector token naming another user''s session is refused');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a3","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector session past its not_after is refused');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a1","client_id":""}';
select is(public.connector_session_live(), false, 'an empty client_id is still a connector token, and matches no session');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-000000000999","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'a connector token whose session row does not exist is refused');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a2"}';
select is(public.connector_session_live(), true, 'an app token (no client_id) is live without a lookup');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select is(public.connector_session_live(), true, 'an app token with no session_id is live too');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a1","client_id":null}';
select is(public.connector_session_live(), true, 'a JSON null client_id is no client_id, as in GOO-834');

reset role;

-- ---------------------------------------------------------------------------
-- 2. The policies: on exactly these tables, RESTRICTIVE FOR ALL TO authenticated, both clauses.
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select schemaname::text, tablename::text from pg_policies
      where policyname = tablename || '_connector_session_live'
        and permissive = 'RESTRICTIVE' and cmd = 'ALL' and roles = array['authenticated']::name[] $$,
  $$ values
       ('public', 'entries'), ('public', 'entry_parts'), ('public', 'entry_persons'),
       ('public', 'forecasts'), ('public', 'insight_entries'), ('public', 'insight_parts'),
       ('public', 'insights'), ('public', 'memory'), ('public', 'part_merge_history'),
       ('public', 'part_relationships'), ('public', 'part_relationship_evidence'), ('public', 'part_suggestion_run_entries'),
       ('public', 'part_suggestion_runs'), ('public', 'part_suggestions'), ('public', 'parts'),
       ('public', 'persons'), ('public', 'profiles'), ('public', 'prompts'),
       ('storage', 'objects') $$,
  'every per-user table a connector token reaches through RLS carries the liveness policy'
);

select is_empty(
  $$ select tablename from pg_policies
      where policyname like '%\_connector\_session\_live'
        and not (qual ilike '%client_id%' and qual ilike '%connector_session_live()%'
                 and with_check ilike '%client_id%' and with_check ilike '%connector_session_live()%') $$,
  'each liveness policy tests client_id inline, then the helper, in both USING and WITH CHECK'
);

-- The guard for the next table: any table, in any schema a client role can reach, with a
-- permissive policy that is not a plain `true` catalog read must carry either GOO-834's refusal or
-- this liveness check. storage is in scope (objects carries the check). Excluded: Supabase's own
-- schemas, whose policies gate platform roles, not a user's data (cron's are `username =
-- CURRENT_USER`). app_simplerituals.{rituals,completions,profile} (adopted by 20261007000020)
-- carry permissive owner policies TO public and GOO-834's `<table>_no_oauth_client`, so they pass
-- by refusal, not liveness: the connector's consent never offered Simple Rituals data.
select is_empty(
  $$ select distinct p.schemaname::text || '.' || p.tablename::text from pg_policies p
      where p.schemaname not in ('auth', 'cron', 'realtime', 'vault', 'extensions', 'graphql',
                                 'graphql_public', 'net', 'pgsodium', 'pgbouncer',
                                 'supabase_functions', 'supabase_migrations', 'pg_catalog',
                                 'information_schema')
        and p.permissive = 'PERMISSIVE'
        and coalesce(p.qual, '') <> 'true'
        and not exists (select 1 from pg_policies r
                         where r.schemaname = p.schemaname and r.tablename = p.tablename
                           and r.permissive = 'RESTRICTIVE'
                           and r.policyname in (p.tablename || '_no_oauth_client',
                                                p.tablename || '_connector_session_live')) $$,
  'no per-user table in any client-reachable schema admits a connector token without a liveness or refusal policy'
);

-- The guard has to be able to fail: cron's own permissive policies are outside its scope above, so
-- they show what it would report if a schema's per-user table lacked the check.
select isnt_empty(
  $$ select distinct p.schemaname::text || '.' || p.tablename::text from pg_policies p
      where p.schemaname = 'cron' and p.permissive = 'PERMISSIVE'
        and coalesce(p.qual, '') <> 'true'
        and not exists (select 1 from pg_policies r
                         where r.schemaname = p.schemaname and r.tablename = p.tablename
                           and r.permissive = 'RESTRICTIVE'
                           and r.policyname in (p.tablename || '_no_oauth_client',
                                                p.tablename || '_connector_session_live')) $$,
  'the guard''s predicate does report a table with only permissive policies'
);

-- Liveness rests on two GoTrue foreign keys: deleting the OAuth client or the user deletes the
-- session row (prod has both, ON DELETE CASCADE). If a GoTrue upgrade changed either, a deleted
-- client's or user's connector token would stay live; this fails first.
select set_eq(
  $$ select pg_get_constraintdef(c.oid) from pg_constraint c
      where c.conrelid = 'auth.sessions'::regclass and c.contype = 'f' $$,
  $$ values
       ('FOREIGN KEY (oauth_client_id) REFERENCES auth.oauth_clients(id) ON DELETE CASCADE'),
       ('FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE') $$,
  'auth.sessions cascades from its OAuth client and its user'
);

select is_empty(
  $$ select tablename from pg_policies
      where schemaname = 'public' and policyname like '%\_connector\_session\_live'
        and tablename in ('reflections', 'meditation_sessions', 'meditation_reflections', 'meditation_meditation_sessions') $$,
  'the four GOO-834 tables keep their outright refusal and gain nothing'
);

-- ---------------------------------------------------------------------------
-- 3. Behaviour. The app token, then a live connector, then the same connector after a revoke.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a2"}';

select is((select count(*)::integer from public.entries), 1, 'app token reads its entry');
select is((select count(*)::integer from public.parts), 1, 'app token reads its part');
select is((select count(*)::integer from public.persons), 1, 'app token reads its person');
select is((select count(*)::integer from public.insights), 1, 'app token reads its insight');
select is((select count(*)::integer from public.prompts), 1, 'app token reads its prompt');
select is((select count(*)::integer from public.profiles), 1, 'app token reads its profile');
select is((select count(*)::integer from public.memory), 1, 'app token reads its memory');
select is((select count(*)::integer from storage.objects), 1, 'app token reads its audio object');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a1","client_id":"0a935000-0000-0000-0000-0000000000c1","scope":"openid"}';

select is((select count(*)::integer from public.entries), 1, 'live connector reads the user''s entry');
select is((select count(*)::integer from public.parts), 1, 'live connector reads the user''s part');
select is((select count(*)::integer from public.persons), 1, 'live connector reads the user''s person');
select is((select count(*)::integer from public.insights), 1, 'live connector reads the user''s insight');
select is((select count(*)::integer from public.prompts), 1, 'live connector reads the user''s prompt');
select is((select count(*)::integer from public.profiles), 1, 'live connector reads the user''s profile');
select is((select count(*)::integer from public.memory), 1, 'live connector reads the user''s memory');
select is((select count(*)::integer from storage.objects), 1, 'live connector reads the user''s audio object');
select is(public.goo935_rows_touched($$ update public.profiles set display_name = 'via live connector' $$), 1,
  'live connector updates the user''s profile as before');
select is(public.goo935_rows_touched($$ update public.insights set is_read = true $$), 1,
  'live connector marks the user''s insight read as before');
select lives_ok(
  $$ insert into storage.objects (bucket_id, name, owner)
     values ('entry-audio', '0a935000-0000-0000-0000-0000000000a1/live.wav', '0a935000-0000-0000-0000-0000000000a1') $$,
  'live connector can still upload under the user''s prefix');
-- GOO-1040: objects_entry_audio_update_no_connector refuses every connector update of entry audio
-- (a move or an overwrite would destroy a recording), live session or not.
select is(public.goo935_rows_touched($$ update storage.objects set metadata = '{"by":"live"}' where name like '%/live.wav' $$), 0,
  'live connector cannot update entry audio (GOO-1040: no move or overwrite)');

-- What a revoke does to the session (measured: Auth deletes the row and its refresh tokens).
reset role;
delete from auth.sessions where id = '0a935000-0000-0000-0000-0000000005a1';
set local role authenticated;

select is((select count(*)::integer from public.entries), 0, 'revoked connector reads no entries while unexpired');
select is((select count(*)::integer from public.parts), 0, 'revoked connector reads no parts');
select is((select count(*)::integer from public.persons), 0, 'revoked connector reads no persons');
select is((select count(*)::integer from public.insights), 0, 'revoked connector reads no insights');
select is((select count(*)::integer from public.prompts), 0, 'revoked connector reads no prompts');
select is((select count(*)::integer from public.profiles), 0, 'revoked connector reads no profile');
select is((select count(*)::integer from public.memory), 0, 'revoked connector reads no memory');
select is((select count(*)::integer from storage.objects), 0, 'revoked connector reads no audio objects');
select is(public.goo935_rows_touched($$ update public.profiles set display_name = 'via revoked connector' $$), 0,
  'revoked connector updates no profile');
select is(public.goo935_rows_touched($$ update public.insights set is_read = false $$), 0,
  'revoked connector updates no insight');
select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner)
     values ('entry-audio', '0a935000-0000-0000-0000-0000000000a1/dead.wav', '0a935000-0000-0000-0000-0000000000a1') $$,
  '42501', null, 'revoked connector cannot upload under the user''s prefix');
select is(public.goo935_rows_touched($$ update storage.objects set metadata = '{"by":"dead"}' $$), 0,
  'revoked connector updates no audio object');
set local storage.allow_delete_query = 'true';
select is(public.goo935_rows_touched($$ delete from storage.objects $$), 0,
  'revoked connector deletes no audio object');
-- Bare statements with no WHERE or RETURNING: only the UPDATE USING clause can stop them.
select lives_ok($$ update public.profiles set display_name = 'bare revoked' $$,
  'a bare profile update by the revoked connector runs');
select lives_ok($$ update storage.objects set metadata = '{"by":"bare"}' $$,
  'a bare audio update by the revoked connector runs');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is((select count(*)::integer from public.entries), 0, 'a connector token with no session_id reads no entries');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a3","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is((select count(*)::integer from public.entries), 0, 'a connector session past not_after reads no entries');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005b1","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is((select count(*)::integer from public.entries), 0, 'a connector token naming bob''s live session reads none of alice''s entries');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a2","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is((select count(*)::integer from public.entries), 0, 'a connector token naming the app session reads no entries');

reset role;
select is((select display_name from public.profiles where user_id = '0a935000-0000-0000-0000-0000000000a1'),
  'via live connector', 'the revoked connector changed nothing the live one had written');
select is((select count(*)::integer from storage.objects where metadata ->> 'by' in ('dead', 'bare')), 0,
  'and no audio object carries the revoked connector''s writes');

-- The app session is unaffected even with its own session row gone: app tokens are never looked up.
delete from auth.sessions where id = '0a935000-0000-0000-0000-0000000005a2';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a2"}';
select is((select count(*)::integer from public.entries), 1, 'an app token whose session row is gone still reads (unchanged)');
select is(public.goo935_rows_touched($$ update public.profiles set display_name = 'via app' $$), 1,
  'and still updates its profile');
select is((select count(*)::integer from public.entries where user_id = '0a935000-0000-0000-0000-0000000000b1'), 0,
  'and the owner policy still applies: no other user''s entries');

-- ---------------------------------------------------------------------------
-- 4. Cost shape: the helper is an InitPlan, run once per statement for a connector and never
--    for an app token.
-- ---------------------------------------------------------------------------
-- Counted, not matched: GOO-854's entries_app_scope adds a short-circuited `app = 'goodparts'`
-- InitPlan that is never executed for a token without an app claim, so a bare match would pass
-- even if the helper started running. Two: the helper's and that comparison's.
select is(
  (select count(*)::integer
     from regexp_matches(public.goo935_plan('select count(*) from public.entries'), 'never executed', 'g')),
  2, 'app token: the helper InitPlan and the short-circuited app comparison are never executed');

set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a4","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
-- GOO-854's entries_app_scope adds two InitPlans, `app is null` and `app = 'goodparts'`. A
-- connector token carries no app claim, so the first is true and the OR never runs the second:
-- that one, and only that one, is never executed. The helper's InitPlan runs.
select is(
  (select count(*)::integer
     from regexp_matches(public.goo935_plan('select count(*) from public.entries'), 'never executed', 'g')),
  1, 'live connector: every InitPlan runs but the short-circuited app-claim comparison');
select ok(public.goo935_plan('select count(*) from public.entries') !~ 'loops=[2-9]',
  'live connector: no node runs more than once, so the check is per statement, not per row');
select is((select count(*)::integer from public.entries), 1, 'live connector (not_after ahead) reads the entry');

reset role;

-- ---------------------------------------------------------------------------
-- 5. The former known gap: SECURITY DEFINER RPCs bypass RLS, so a revoked connector could still
--    call them (measured: current_processing_withdrawals answered 200) until `exp`. GOO-937 closed
--    it with refuse_dead_connector() in every client-callable definer function.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a1","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select throws_ok($$ select public.current_processing_withdrawals() $$, '42501', 'connector_session_revoked',
  'GOO-937: a definer RPC refuses the revoked connector too (connector_definer_liveness_test covers every one)');

reset role;

-- ---------------------------------------------------------------------------
-- 6. Deleting the client or the user removes the session, so the connector goes dark with it.
-- ---------------------------------------------------------------------------
delete from auth.oauth_clients where id = '0a935000-0000-0000-0000-0000000000c1';
select is((select count(*)::integer from auth.sessions where oauth_client_id = '0a935000-0000-0000-0000-0000000000c1'), 0,
  'deleting the OAuth client cascades to its sessions');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a935000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a935000-0000-0000-0000-0000000005a4","client_id":"0a935000-0000-0000-0000-0000000000c1"}';
select is(public.connector_session_live(), false, 'so a token for a deleted client is refused');
select is((select count(*)::integer from public.entries), 0, 'and reads no entries');
reset role;

select * from finish();
rollback;
