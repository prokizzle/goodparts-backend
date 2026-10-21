-- GOO-1152 — service_role loses its default EXECUTE on the name functions GOO-1134 left.
--
-- WHY
--   Supabase's default privileges grant EXECUTE on new public functions to service_role. GOO-1134
--   (20261018000200_name_function_grants.sql) revoked it from the name helpers and three client
--   RPCs; these five kept it. Nothing uses it, checked 2026-10-20:
--   * the worker connects as postgres (production pg_stat_activity: Supavisor as postgres), which
--     owns them and needs no grant;
--   * the app calls undo_merge, rename_part and rename_person as authenticated, and they act only
--     on auth.uid(); no edge function, goodparts-web code or script calls any of them;
--   * reconcile_part v1 is called only by confirm_part_suggestion, a SECURITY DEFINER function
--     that runs as its owner;
--   * reconcile_person and reconcile_person_sealed (added at the coordinator's request) are called
--     only by the worker (detect-persons, through names/reconcile-person); every other mention in
--     SQL is a comment.
--   Production held exactly these grants (service_role on all seven, authenticated on the three
--   client RPCs), the same as the local stack. authenticated keeps its grant on the three client
--   RPCs; the four reconcile functions are left with no role but their owner.
--
-- Grants only: no function body changes. Every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

revoke execute on function public.undo_merge(uuid) from service_role;
revoke execute on function public.rename_part(uuid, text) from service_role;
revoke execute on function public.rename_person(uuid, text) from service_role;
revoke execute on function public.reconcile_part(uuid, uuid, text, public.role_category, text, numeric, text, text)
  from service_role;
revoke execute on function public.reconcile_part_v2(uuid, uuid, text, public.role_category, text, numeric, text, text,
                                                    integer, bytea, bytea[], bytea, bytea, bytea)
  from service_role;

-- Every overload of the two person reconcilers, whatever their signatures are when this applies.
do $$
declare
  v_fn regprocedure;
begin
  for v_fn in select p.oid::regprocedure from pg_proc p
               where p.proname in ('reconcile_person', 'reconcile_person_sealed')
                 and p.pronamespace = 'public'::regnamespace loop
    execute format('revoke execute on function %s from service_role', v_fn);
  end loop;
end
$$;

reset statement_timeout;
reset lock_timeout;
