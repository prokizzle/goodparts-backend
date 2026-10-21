-- GOO-1157 — drop reconcile_person's 10-argument overload (decision 031, GOO-1155 follow-up).
--
-- WHY
--   GOO-1155's migration (model_outputs_sealed_only) gave public.reconcile_person a 12-argument
--   overload, adding p_context_enc and p_key_version, so detect-persons can write a mention's
--   context sealed-only in shadow mode. The 10-argument function stayed for the worker deployed
--   before it, which called reconcile_person positionally with 10 arguments. That worker is gone:
--   main 9e519e969 (GOO-1155's reconcileV1 passes 12 arguments) deployed on 2026-10-21 06:42Z as
--   goodparts-worker@sha256:14b11adf (coordinator on GOO-1132), and no edge function, script or
--   SQL body calls the 10-argument form. Two overloads mean every later body patch has to patch
--   both, or silently patch one.
--
-- WHAT THIS DOES
--   * Drops public.reconcile_person(uuid, text, mention_kind, text, numeric, numeric, numeric,
--     uuid, text, text[]). The 12-argument overload is untouched, with its grants as they are:
--     no role at all (GOO-1155 revoked public, anon, authenticated and service_role); the owner,
--     postgres, which the worker connects as, calls it.
--   * Refuses to apply unless the 12-argument overload exists, so an out-of-order apply cannot
--     leave the worker with no reconcile_person at all.
--
-- SAFE TO MERGE AFTER THE WORKER DEPLOY ONLY
--   A worker still calling the 10-argument form would fail every mention it writes. The gate
--   above is met; GOO-1157 records it.

set lock_timeout = '5s';
set statement_timeout = '60s';

do $$
begin
  if to_regprocedure('public.reconcile_person(uuid, text, mention_kind, text, numeric, numeric, numeric, uuid, text, text[], bytea, integer)') is null then
    raise exception 'GOO-1157 needs GOO-1155''s 12-argument reconcile_person (model_outputs_sealed_only) applied first';
  end if;
end
$$;

drop function public.reconcile_person(uuid, text, mention_kind, text, numeric, numeric, numeric, uuid, text, text[]);

reset statement_timeout;
reset lock_timeout;
