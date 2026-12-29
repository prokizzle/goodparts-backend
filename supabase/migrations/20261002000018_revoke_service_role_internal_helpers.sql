-- Take service_role off the internal helpers no service-key caller uses (GOO-926).
--
-- Supabase's default privileges grant service_role EXECUTE on every function created in
-- schema public. For most functions that is harmless. For these it was never needed:
--
--   * Helpers that act on a user id passed as an argument and are called only by SECURITY
--     DEFINER functions, which run as their owner and so need no grant of their own. A leaked
--     service key could aim any of them at any account: register residue rows, empty an app's
--     data, purge a user's queue messages, or take the account write lock.
--   * revoke_connector_sharing(text) and connector_session_live(), which act only on the
--     caller's own auth.uid(). service_role has no auth.uid(), so a grant to it does nothing
--     useful. authenticated keeps both: the app calls the first, and the RESTRICTIVE policies
--     added by GOO-935 evaluate the second as the querying role.
--
-- Defence in depth, not a boundary: a leaked service key still bypasses RLS and can read or
-- delete table rows directly. What this removes is the one-call way to run the deletion and
-- lock machinery against an arbitrary account.
--
-- Who still calls these, and as whom (checked 2026-10-02):
--   * the worker connects through Supavisor as postgres, the owner, not as service_role;
--   * pg_cron runs as postgres; operators run operator_* SQL as postgres;
--   * only two functions are called with a service key, and both keep their grant:
--     has_withdrawn_processing(uuid, text) from the recall-answer edge function, and
--     admin_operations_snapshot() from goodparts-web's adminSupabase();
--   * every other definer caller (delete_app_data, delete_account_core, export_account_data,
--     submit_entry, submit_letter_entry, rename_person, the parts rename trigger, the reconcile
--     jobs) runs as its owner and keeps working.
--
-- has_withdrawn_processing(uuid, text) is granted explicitly below. Production's grant came from
-- the platform's default privileges, which a CI stack does not apply the same way, so no migration
-- recorded that the recall-answer edge function depends on it. admin_operations_snapshot() already
-- has its grant in a migration.
--
-- CREATE OR REPLACE keeps an existing ACL, so a later edit to any of these keeps this revoke;
-- a DROP + CREATE would restore Supabase's default grant.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

revoke execute on function public.register_goodparts_residue(uuid) from service_role;
revoke execute on function public.delete_app_data_goodparts(uuid) from service_role;
revoke execute on function public.delete_app_data_becomingone(uuid) from service_role;
revoke execute on function public.delete_app_data_meditation(uuid) from service_role;
revoke execute on function public.delete_app_data_simplerituals(uuid) from service_role;
revoke execute on function public.export_account_data_simplerituals(uuid) from service_role;
revoke execute on function public.purge_pgmq_for_user(uuid) from service_role;
revoke execute on function public.assert_subject_owned(text, uuid, uuid, boolean) from service_role;
revoke execute on function public.assert_letter_addressee(text, uuid, uuid, text, uuid) from service_role;
revoke execute on function public.expire_insights_naming(uuid, text) from service_role;
revoke execute on function public.propagate_person_rename(uuid, uuid, text, text) from service_role;
revoke execute on function public.lock_account_for_write(uuid) from service_role;
revoke execute on function public.try_lock_account_for_write(uuid) from service_role;
revoke execute on function public.revoke_connector_sharing(text) from service_role;
revoke execute on function public.connector_session_live() from service_role;

-- Kept, and now recorded: the recall-answer edge function calls it with the service key.
grant execute on function public.has_withdrawn_processing(uuid, text) to service_role;
