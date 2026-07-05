-- delete_account — user-initiated, in-app account deletion (Apple Guideline
-- 5.1.1(v): an app that creates accounts must let the user delete theirs in-app).
--
-- Deletes the caller's own auth.users row. Every user-owned table EXCEPT llm_calls
-- has an ON DELETE CASCADE FK to auth.users (entries, parts, persons, entry_parts,
-- entry_persons, part_relationships, insights, forecasts, memory,
-- parts_knowledge_base, rate_limits, rc_webhook_events, pipeline_jobs, prompts,
-- profiles, becomingone_*), so the cascade purges them. llm_calls uses a soft
-- (FK-less) user_id, so it is purged explicitly first. Rows with a NULL user_id
-- (shared corpus) are untouched. SECURITY DEFINER + auth.uid()-gated, so a caller
-- can only ever delete THEIR OWN account, never another user's.
--
-- Function-only migration; bound the transaction like the sibling RPC migrations
-- so squawk's require-timeout-settings is satisfied.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.delete_account()
returns void
language plpgsql
security definer
set search_path = public, auth, pgmq, extensions
-- Function-level (RUNTIME) statement_timeout: the migration's SET LOCAL only
-- applies while the migration runs, so at call time the cascade delete would
-- otherwise inherit the caller's (authenticated) timeout, which can be too short
-- for a large account and abort the deletion. Raise the ceiling to 60s here so a
-- big cascade completes, while still bounding a runaway.
set statement_timeout = '60s'
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- llm_calls.user_id is a soft ref (no FK), so it is NOT reached by the auth.users
  -- cascade — purge it explicitly first so no per-user LLM telemetry is orphaned.
  delete from public.llm_calls where user_id = v_uid;

  -- Every other user-owned table has an ON DELETE CASCADE FK to auth.users, so this
  -- single delete purges the rest. The caller's JWT is invalid after this returns,
  -- so the client signs out locally.
  delete from auth.users where id = v_uid;
end;
$$;

revoke all     on function public.delete_account() from public, anon;
grant  execute on function public.delete_account() to authenticated;
