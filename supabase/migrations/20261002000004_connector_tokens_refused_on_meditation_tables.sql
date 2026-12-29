-- GOO-834 (ADR 021 D4): refuse the ChatGPT connector's token on BecomingOne and Meditation history.
--
-- THE DEFECT. The connector's credential is an ordinary `authenticated` JWT for the user's own
-- uid, minted by Supabase's OAuth server. The four per-user tables below carry one policy each,
-- `<table>_owner_all`, FOR ALL TO authenticated USING/WITH CHECK user_id = auth.uid(). That
-- predicate cannot tell the user's app session from a third-party client acting for the same
-- user, so for a uid shared across apps the connector could read, insert, update and delete the
-- user's reflections and meditation sessions. The MCP consent screen never offered meditation
-- history. Measured on a scratch stack (PR description has the table), with a connector token
-- minted through the real authorize -> consent -> /oauth/token flow: all four operations
-- succeeded on all four tables.
--
-- THE FIX READS THE TOKEN. Supabase's OAuth server puts `client_id` in every access token it
-- mints; direct user sessions (anonymous, password, Apple, Google) carry none. That is the same
-- signal 20260918000001 (GOO-651) reads inside submit_entry, and Supabase documents exactly this
-- test for RLS (auth/oauth-server/token-security: "(auth.jwt() ->> 'client_id') IS NULL -- Only
-- direct user sessions"). It sits inside the signed JWT, so the caller can neither forge nor strip
-- it. Measured on the same stack: the app session carries no client_id, the connector's does.
--
-- WHY RESTRICTIVE, AND THE PATTERN IT SETS. These are the first RESTRICTIVE policies in the repo.
-- Postgres ORs every PERMISSIVE policy for a command and ANDs every RESTRICTIVE one on top, so a
-- row is visible or writable only when some permissive policy admits it AND every restrictive one
-- does. Editing owner_all's predicate would have worked too, but it would bury a cross-cutting
-- rule ("not through a third-party client") inside an ownership rule, and the next permissive
-- policy added to one of these tables would silently reopen the hole. A restrictive policy cannot
-- be widened by a later permissive one. The pattern for future use:
--   * name it `<table>_<what it refuses>`, here `<table>_no_oauth_client`;
--   * FOR ALL, so SELECT, INSERT, UPDATE and DELETE are all covered by one policy;
--   * TO authenticated, the only client role holding DML on these tables (anon holds nothing,
--     service_role bypasses RLS, and the worker never touches them);
--   * both USING and WITH CHECK, so the token can neither see an existing row nor write a new one;
--   * the claim read through a scalar subselect, `(select auth.jwt() ->> 'client_id')`, so the
--     planner evaluates it once per statement (Supabase RLS performance guidance), as owner_all
--     already does for auth.uid().
-- A restrictive policy on its own admits nothing; without owner_all it would deny every row. That
-- is the intent: it narrows, it never grants.
--
-- WHAT IS NOT COVERED HERE. RLS does not apply to SECURITY DEFINER functions. Exactly one function
-- body references these tables, claim_anonymous_data, which moves an anonymous account's rows onto
-- the caller only on presentation of a merge-claim token that account minted; it reads nothing
-- back to the caller. It does not check client_id today. Every client-callable SECURITY DEFINER
-- RPC is to be guarded per app under ADR 022 (GOO-857), which covers it with the rest, so it is
-- not re-defined here.
--
-- THE APPS ARE UNAFFECTED. BecomingOne, Meditation and GoodParts all sign in with user sessions, which
-- carry no client_id, so `client_id is null` holds for every request they make. No custom access
-- token hook exists (supabase/config.toml) that could stamp one on. Known edge, failing closed: if
-- such a hook were ever added and stamped client_id onto session tokens, these four tables would go
-- dark for the apps, which is loud and safe rather than silent and open.
--
-- LOCKS. CREATE POLICY takes an ACCESS EXCLUSIVE lock on its table. All four are created in one DO
-- block, so the change is a single statement and lands atomically even though the CLI does not
-- run a migration file in a transaction (20260724000008). Session-level timeouts, reset at the
-- end, so a busy table fails the migration fast rather than queueing reads behind it.

set lock_timeout = '5s';
set statement_timeout = '30s';

do $$
declare t text;
begin
  foreach t in array array[
    'reflections', 'meditation_sessions', 'meditation_reflections', 'meditation_meditation_sessions'
  ] loop
    execute format($f$
      create policy %1$I on public.%2$I
        as restrictive
        for all to authenticated
        using ((select auth.jwt() ->> 'client_id') is null)
        with check ((select auth.jwt() ->> 'client_id') is null);
    $f$, t || '_no_oauth_client', t);
    execute format(
      'comment on policy %1$I on public.%2$I is %3$L',
      t || '_no_oauth_client', t,
      'GOO-834 / ADR 021 D4: refuses tokens minted by the Supabase OAuth server (the ChatGPT '
      || 'connector). RESTRICTIVE, so it is ANDed with the owner policy and no later permissive '
      || 'policy can widen it.'
    );
  end loop;
end $$;

reset lock_timeout;
reset statement_timeout;
