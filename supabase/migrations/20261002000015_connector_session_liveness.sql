-- GOO-935: refuse a disconnected ChatGPT connector's token in RLS, not only at the MCP server.
--
-- SCOPE, PLAINLY: tables and storage objects only. SECURITY DEFINER RPCs bypass RLS, so a
-- disconnected connector token can still call them until its `exp`. That gap is GOO-937, which
-- gates re-enabling the connector (disabled today, GOO-862).
--
-- THE WINDOW. The connector's access token is an ordinary `authenticated` JWT for the user's own
-- uid, carrying `client_id` (the auth.oauth_clients id) and `session_id`. Disconnecting (GOO-901,
-- DELETE /auth/v1/user/oauth/grants) marks the consent revoked and DELETES that client's
-- auth.sessions row, with its refresh tokens. Auth then answers 403 session_not_found and the MCP
-- server refuses at once (apps/goodparts-web session-gate.ts). PostgREST checks only the
-- signature and `exp`, so the same token kept working there for up to 3600 s. Measured on a scratch
-- stack with a token minted through the real authorize -> consent -> /oauth/token flow, after the
-- revoke: 206 with every row on GET /rest/v1/entries, 200 on rpc/current_processing_withdrawals,
-- rpc/my_consents and rpc/list_visits.
--
-- WHERE IT WAS OPEN. Not on the four GOO-834 tables (20261002000004): their `_no_oauth_client`
-- policies refuse every connector token, live or not, and are left alone. It was open on every
-- other per-user table a client role reaches through a permissive policy, on the entry-audio
-- objects in storage, and on every client-callable SECURITY DEFINER RPC, which RLS never sees and
-- this migration leaves open (GOO-937, below). Catalog tables (chunks, courses, meditations and
-- their meditation_ twins) hold no personal data and are not covered.
--
-- THE SIGNAL IS THE SESSION ROW. A connector token is live only while auth.sessions holds the row
-- its `session_id` names, for the same uid and the same OAuth client, inside its not_after. That
-- one lookup covers a grant revoke, sign-out of that session, an admin session delete, and (both
-- foreign keys are ON DELETE CASCADE) deleting the client or the user. auth.oauth_consents adds
-- nothing a revoke does not already do to the session, so it is not read. The token's session_id
-- is in the signed JWT, so the caller cannot point it at another session; a token naming a
-- session of another uid, another client, or none (the user's app session) is refused anyway.
--
-- FAILS CLOSED. A connector token (any non-null `client_id`, even "") whose session_id is missing
-- or not a uuid is refused, without a cast error. If Supabase ever withdrew `postgres`'s read on
-- auth.sessions (it holds SELECT today; the owner is supabase_auth_admin), the helper would raise
-- and connector requests would fail, not open.
--
-- APP TOKENS PAY NO SESSION LOOKUP. App sessions (anonymous, password, Apple, Google, phone) carry no
-- client_id. The policy tests that inline first, `(select auth.jwt() ->> 'client_id') is null or
-- (select public.connector_session_live())`: both are uncorrelated scalar subselects, so the planner
-- makes each an InitPlan evaluated at most once per statement, and for an app token the second
-- shows "never executed" in EXPLAIN ANALYZE. For a connector token the helper runs once per
-- statement, one primary-key probe on auth.sessions (sessions_pkey, 3 buffers). Measured on a
-- scratch stack with ~20k sessions and ~42k entries, 2000 of them the caller's (PR description has
-- the table): the inline filter costs either token about 0.01 to 0.05 ms per statement; the live
-- connector's probe sits inside that range and is constant in the session count.
--
-- WHAT THIS COVERS: RLS. A RESTRICTIVE `<table>_connector_session_live` policy, FOR ALL TO
-- authenticated, USING and WITH CHECK, on each table below and on storage.objects (the pattern
-- 20261002000004 set). RLS is what PostgREST table reads and writes, Storage and Realtime all go
-- through. Edge functions need nothing: each calls auth.getUser(), which already refuses a deleted
-- session.
--
-- WHAT THIS DOES NOT COVER: SECURITY DEFINER RPCs. They run as their owner and bypass RLS, so a
-- disconnected connector token can still call every client-callable definer RPC through PostgREST
-- until the token's `exp` (up to 3600 s after the disconnect). That gap is GOO-937, and GOO-937
-- gates re-enabling the connector, which is disabled today (GOO-862).
--
-- LOCKS. CREATE POLICY takes an ACCESS EXCLUSIVE lock on its table. The public policies are made
-- in one DO block, so they land as one statement even though the CLI does not wrap a migration in
-- a transaction (20260724000008). The function first, then the policies, so no step names an
-- object that does not exist yet. Every statement is safe to re-run.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.connector_session_live()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_claims jsonb := auth.jwt();
  v_client text := v_claims ->> 'client_id';
  v_session text := v_claims ->> 'session_id';
begin
  -- An app session's token: nothing to look up.
  if v_client is null then
    return true;
  end if;
  -- A connector token must name its session as a uuid; anything else fails closed. Checked in
  -- its own branch, not in a SQL CASE: the planner may evaluate the subquery's index key (the
  -- uuid cast) before a CASE guard would run, measured as a 22P02 on 'not-a-uuid'.
  if v_session is null
     or v_session !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  return exists (
    select 1
      from auth.sessions s
     where s.id = v_session::uuid
       and s.user_id = auth.uid()
       and s.oauth_client_id::text = v_client
       and (s.not_after is null or s.not_after > now())
  );
end;
$$;

revoke all on function public.connector_session_live() from public, anon, authenticated;
grant execute on function public.connector_session_live() to authenticated;

comment on function public.connector_session_live() is
  'GOO-935: true for a token with no client_id (an app session); for a ChatGPT connector token, '
  'true only while auth.sessions holds its session_id for the same uid and OAuth client, inside '
  'not_after. A missing or malformed session_id is false. Read by the *_connector_session_live '
  'policies. SECURITY DEFINER RPCs bypass RLS, so a disconnected connector token can still call '
  'them until exp (GOO-937).';

do $$
declare t text;
begin
  foreach t in array array[
    'entries', 'entry_parts', 'entry_persons', 'forecasts', 'insight_entries', 'insight_parts',
    'insights', 'memory', 'part_merge_history', 'part_relationships',
    'part_suggestion_run_entries', 'part_suggestion_runs', 'part_suggestions', 'parts',
    'persons', 'profiles', 'prompts'
  ] loop
    execute format('drop policy if exists %1$I on public.%2$I', t || '_connector_session_live', t);
    execute format($f$
      create policy %1$I on public.%2$I
        as restrictive
        for all to authenticated
        using ((select auth.jwt() ->> 'client_id') is null or (select public.connector_session_live()))
        with check ((select auth.jwt() ->> 'client_id') is null or (select public.connector_session_live()));
    $f$, t || '_connector_session_live', t);
    execute format(
      'comment on policy %1$I on public.%2$I is %3$L',
      t || '_connector_session_live', t,
      'GOO-935: refuses a ChatGPT connector token whose OAuth session is gone (revoked, signed '
      || 'out, client or user deleted). App tokens (no client_id) never reach the helper. '
      || 'RESTRICTIVE, so no later permissive policy can widen it. SECURITY DEFINER RPCs bypass '
      || 'RLS, so a disconnected connector token can still call them until exp (GOO-937).'
    );
  end loop;
end $$;

drop policy if exists objects_connector_session_live on storage.objects;
create policy objects_connector_session_live on storage.objects
  as restrictive
  for all to authenticated
  using ((select auth.jwt() ->> 'client_id') is null or (select public.connector_session_live()))
  with check ((select auth.jwt() ->> 'client_id') is null or (select public.connector_session_live()));

-- postgres does not own storage.objects; commenting on its policy rests on supautils' policy_grants
-- COMMENT support, which no earlier migration has used. The comment is documentation, the policy
-- is the guard: if the platform refuses it, say so in the migration log and keep going.
do $$
begin
  comment on policy objects_connector_session_live on storage.objects is
    'GOO-935: refuses a ChatGPT connector token whose OAuth session is gone on every bucket '
    '(entry-audio holds the journal''s recordings). App tokens never reach the helper. SECURITY '
    'DEFINER RPCs bypass RLS, so a disconnected connector token can still call them until exp '
    '(GOO-937).';
exception when insufficient_privilege then
  raise warning 'GOO-935: could not comment on storage policy objects_connector_session_live (%); the policy itself is in place', sqlerrm;
end $$;

reset statement_timeout;
reset lock_timeout;
