-- GOO-1031, decision 031 step 10: every writer of persons, entry_persons and person_delete_fences
-- takes the account lock, so the worker's apply mode (reconcile_person_sealed), which decides on
-- the roster it opened under that lock, can only be made stale by a writer on the list below.
--
-- Asserted structurally over prosrc, like the admit RPCs (admit_withdrawn_collection_test.sql): a
-- function writes the table when its source has insert into / update / delete from it. The writers
-- that do not lock, each for a reason:
--   * reconcile_person: the worker holds the lock around it (writeUnderEntryOwner); v1 is frozen;
--   * update_person_relationship: the GOO-1121 exception, one atomic UPDATE from the app. It is
--     the concurrent writer the apply mode's updated_at check exists for;
--   * propagate_person_rename and delete_app_data_goodparts: internal, reached only from a caller
--     that locks (rename_person, delete_app_data), asserted below;
--   * private.purge_person_delete_fences: the cron purge of in-flight fences older than a day.
-- A new writer that does not lock fails the first assertion; so does an exception that starts
-- locking, so this list stays the true one.
begin;
select plan(5);

create temp view writers as
select n.nspname || '.' || p.proname as fn, p.prosrc,
       position('lock_account_for_write' in p.prosrc) as lock_at,
       regexp_instr(p.prosrc, '(insert\s+into|update|delete\s+from)\s+(public\.)?(persons|entry_persons|person_delete_fences)\M', 1, 1, 0, 'i') as write_at
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname in ('public', 'private')
   and p.prosrc ~* '(insert\s+into|update|delete\s+from)\s+(public\.)?(persons|entry_persons|person_delete_fences)\M';

select is(
  (select array_agg(distinct fn order by fn) from writers where lock_at = 0),
  array['private.purge_person_delete_fences', 'public.delete_app_data_goodparts', 'public.propagate_person_rename',
        'public.reconcile_person', 'public.update_person_relationship'],
  'the persons writers that take no account lock are exactly the listed exceptions');

select is(
  (select array_agg(distinct fn order by fn) from writers where lock_at > 0 and lock_at > write_at),
  null::text[],
  'every writer that locks takes the lock before its first persons write');

select ok(
  exists (select 1 from writers where fn = 'public.reconcile_person_sealed' and lock_at > 0),
  'reconcile_person_sealed, the apply-mode writer, locks the account itself');

-- The internal exceptions: every function that calls them locks.
select is(
  (select array_agg(distinct n.nspname || '.' || p.proname order by n.nspname || '.' || p.proname)
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private')
      and p.proname not in ('propagate_person_rename', 'delete_app_data_goodparts')
      and p.prosrc ~ '(propagate_person_rename|delete_app_data_goodparts)\s*\('),
  array['public.delete_app_data', 'public.rename_person'],
  'propagate_person_rename and delete_app_data_goodparts are called from delete_app_data and rename_person only');
select is(
  (select count(*)::int from pg_proc
    where pronamespace = 'public'::regnamespace and proname in ('delete_app_data', 'rename_person')
      and position('lock_account_for_write' in prosrc) > 0
      and position('lock_account_for_write' in prosrc)
          < least(nullif(position('propagate_person_rename(' in prosrc), 0),
                  nullif(position('delete_app_data_goodparts(' in prosrc), 0))),
  2, 'and both of those take the account lock before calling them');

select * from finish();
rollback;
