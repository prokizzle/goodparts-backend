-- The RPCs that must outlive the role's statement_timeout still declare their own (GOO-581).
--
-- WHY THIS GUARD EXISTS. `authenticated` carries statement_timeout=8s, and a merge of a whole
-- anonymous journal runs longer than that. claim_anonymous_data and delete_account therefore
-- declare `set statement_timeout = '60s'` in their own proconfig, and the app's 75s client abort
-- (MERGE_CLAIM_RPC_TIMEOUT_MS in apps/goodparts/src/supabase/auth.ts) is sized on the assumption
-- that the 60s is what actually applies.
--
-- GOO-581 verified that assumption empirically against the local stack, through the REST gateway
-- rather than by reading the declaration: a probe declaring 15s and sleeping 30s was cancelled at
-- exactly 15s with SQLSTATE 57014, while an otherwise identical probe with no proconfig entry was
-- cancelled at the role's 8s. So the function-level value governs on the PostgREST path, which is
-- the only path the app uses (apps/goodparts/src/supabase/journal.ts calls supabase.rpc).
--
-- WHAT THIS TEST CANNOT SEE, and why it is a declaration check rather than a behaviour one:
-- pgTAP runs on a direct libpq connection, and on THAT path the function-level value does not
-- take effect at all — every shape tried cancelled at the session's 8s. The override is a
-- property of how PostgREST issues the call, so a behavioural assertion here would test the
-- wrong path and fail for the wrong reason. This asserts the declaration, which is the part a
-- future migration could silently drop; the behaviour is recorded on GOO-581.
--
-- A TRAP worth recording: `current_setting('statement_timeout')` INSIDE such a function reads
-- '1min' even on the path where the timer was never re-armed. Reading the setting is not evidence
-- the timeout is in force.
begin;
select plan(4);

select is(
  (select array_to_string(proconfig, ',') from pg_proc
    where proname = 'claim_anonymous_data' and pronamespace = 'public'::regnamespace) ~ 'statement_timeout=60s',
  true,
  'claim_anonymous_data still declares statement_timeout=60s');

select is(
  (select array_to_string(proconfig, ',') from pg_proc
    where proname = 'delete_account' and pronargs = 0 and pronamespace = 'public'::regnamespace) ~ 'statement_timeout=60s',
  true,
  'delete_account still declares statement_timeout=60s');

-- Both are SECURITY DEFINER; a proconfig entry on an invoker-rights function would be a
-- different thing entirely, so pin that too.
select is(
  (select prosecdef from pg_proc where proname = 'claim_anonymous_data' and pronamespace = 'public'::regnamespace),
  true,
  'claim_anonymous_data is SECURITY DEFINER');

-- The premise: the role really is lower than the function's declaration, so the declaration is
-- load-bearing rather than decorative. If the role's timeout is ever raised above 60s this test
-- should be revisited along with the client's 75s bound.
select ok(
  (select array_to_string(rolconfig, ',') from pg_roles where rolname = 'authenticated') ~ 'statement_timeout=',
  'the authenticated role sets a statement_timeout of its own, which the function must override');

select * from finish();
rollback;
