-- resolve_prompt — let a user retire one of their own open prompts.
--
-- Clients can only SELECT their prompts (20260627000003_prompts_lock_status.sql
-- revoked the direct status UPDATE); every write goes through the worker or a
-- SECURITY DEFINER RPC. The disambiguate (duplicate-part) suggestions need a
-- client-driven close-out: "Merge" answers the prompt, "Not now" dismisses it.
-- This is the owner-scoped, auth-gated RPC that performs that transition.
--
-- Only an OPEN prompt owned by the caller may move, and only to 'answered' or
-- 'dismissed' (never back to open / expired), so this can't resurrect or forge
-- prompt state. Returns the number of rows changed (0 = not found / not owned /
-- not open) so the client can distinguish a no-op from success without leaking
-- another user's prompt existence.
--
-- Function-only migration (CREATE FUNCTION + REVOKE/GRANT, no DDL locks); squawk
-- still flags require-timeout-settings on the CREATE, and migration-lint fails on
-- that warning, so bound the transaction like the part_mutations migration. SET
-- LOCAL reverts both at COMMIT so they never leak onto the pooled connection.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.resolve_prompt(p_prompt_id uuid, p_status text)
returns integer
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid    uuid := auth.uid();
  v_count  integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Only user-driven terminal states are allowed. 'expired' is worker-only and
  -- 'open' would un-retire a prompt, so both are rejected.
  if p_status is null or p_status not in ('answered', 'dismissed') then
    raise exception 'invalid_prompt_status' using errcode = '22023';
  end if;

  -- Owner-scoped and open-only: a caller can never touch another user's prompt,
  -- and a prompt already answered/dismissed/expired stays put (idempotent no-op).
  update public.prompts
     set status = p_status::public.prompt_status,
         updated_at = now()
   where id = p_prompt_id
     and user_id = v_uid
     and status = 'open';

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all     on function public.resolve_prompt(uuid, text) from public, anon;
grant  execute on function public.resolve_prompt(uuid, text) to authenticated;
