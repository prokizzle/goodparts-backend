-- GOO-1040 PR 3: open begin_entry_delete to the app (decision 032, rollout).
--
-- MERGE ONLY ONCE THE PR 2 WORKER IS DEPLOYED AND VERIFIED. Merging applies this file to production
-- within minutes. An older worker ignores entries.deleting_at: it would keep running and writing a
-- stamped entry's pipeline while the delete is under way, and run a held post_enrichment delivery
-- that the PR 2 worker retires unrun (decision 032, "Post-enrichment after a cancel").
--
-- PR 1 (20261009001010_entry_delete_rpcs) revoked begin_entry_delete from public, anon,
-- authenticated and service_role, so no client could start a delete before that worker. This grant
-- is the switch. cancel_entry_delete, delete_entry and verify_entry_deleted already hold their
-- authenticated grant and act only on a delete already begun. service_role and anon get nothing:
-- the function takes the account from auth.uid(), and an anonymous session runs as authenticated.
--
-- App builds before PR 3 never call begin. PR 3's build treats the PR 1 refusal (42501 permission
-- denied for function begin_entry_delete) as the RPC being unavailable and hides the action, so a
-- build that ships before this migration merges shows no delete until it does.
--
-- Re-runnable: a repeated grant is a no-op.
--
-- Rollback: a new migration with `revoke execute on function public.begin_entry_delete(uuid) from
-- authenticated;` stops new deletes. A delete already begun can still be finished or cancelled.

set lock_timeout = '5s';
set statement_timeout = '30s';

grant execute on function public.begin_entry_delete(uuid) to authenticated;

reset statement_timeout;
reset lock_timeout;
