-- GOO-1125 (follow-up to GOO-1035, decision 031 step 14): the residue an account deletion reports
-- leaves out the content-key kinds.
--
-- WHY
--   delete_account_core returns the count of the account's outstanding deletion_register rows,
--   which delete_account() returns and operator_delete_account's receipt reports as 'residue'. Once
--   a worker admits content_key and claim_rekey (GOO-1035, CONTENT_SEALING_ENABLED), a claim
--   destination's pending claim_rekey rows and its content_key rows sit in the register under its
--   own id, and would inflate that count. Content-key shredding does not gate a delete's fulfilment
--   (Nick, 2026-10-16; GOO-654-LAUNCH.md excludes these kinds), so the residue follows the same
--   rule. The rows stay registered for the worker; only the count changes.
--
--   The filter names the two kinds it leaves out rather than the kinds it keeps, so a provider kind
--   added later is counted until someone decides otherwise. delete_app_data_goodparts already counts
--   an allowlist of GoodParts kinds; private.account_delete_provider_statuses reads only the
--   AssemblyAI kinds. Neither changes.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Today no content_key or claim_rekey row reaches deletion_register (they wait in
--   vendor_erasure_inbox until a worker admits them), so every count is unchanged until then. The
--   signature, grants and owner are kept: CREATE OR REPLACE keeps the ACL, and the revoke below
--   restates it (no client role and no service_role), as 20261002000010 left it.
--
-- Restated from pg_get_functiondef on a freshly reset database (after 20261016010000), with only
-- the residue count's filter changed. Safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.delete_account_core(p_uid uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth', 'storage', 'pgmq', 'extensions'
 SET statement_timeout TO '60s'
AS $function$
declare
  v_residue integer := 0;
begin
  -- Only the account itself (delete_account, which has pinned and locked it) or the operator.
  -- This holds whatever the grants say, so it also covers the instant between this function's
  -- creation and its revoke below.
  if auth.uid() is distinct from p_uid
     and (auth.uid() is not null
          or coalesce(auth.jwt() ->> 'role', 'service_role') <> 'service_role'
          or current_setting('role', true) in ('anon', 'authenticated')) then
    raise exception 'operator_only' using errcode = '42501';
  end if;

  perform public.lock_account_for_write(p_uid);

  -- Record what the deletion cannot reach, BEFORE the rows carrying the identifiers go, in the
  -- same transaction as the delete below.
  perform public.register_goodparts_residue(p_uid);

  -- llm_calls.user_id is a soft ref (no FK), so it is NOT reached by the auth.users
  -- cascade — purge it explicitly first so no per-user LLM telemetry is orphaned.
  delete from public.llm_calls where user_id = p_uid;

  -- Counted before the cascade, while the rows are still readable under this uid. The content-key
  -- kinds are not counted: their shredding does not gate a delete's fulfilment (GOO-1125).
  select count(*) into v_residue
    from public.deletion_register
   where user_id = p_uid and erased_at is null
     and artifact_kind not in ('content_key', 'claim_rekey');

  -- Every other user-owned table has an ON DELETE CASCADE FK to auth.users, so this
  -- single delete purges the rest; its BEFORE DELETE triggers register the vendor records.
  delete from auth.users where id = p_uid;

  return v_residue;
end;
$function$;

-- The ACL 20261002000010 set, restated: only delete_account and operator_delete_account call this.
revoke all on function public.delete_account_core(uuid)
  from public, anon, authenticated, service_role;

reset statement_timeout;
reset lock_timeout;
