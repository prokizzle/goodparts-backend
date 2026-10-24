-- GOO-1031, decision 031 step 10: every writer of persons, entry_persons and person_delete_fences
-- takes the account lock, so the worker's apply mode (reconcile_person_sealed), which decides on
-- the roster it opened under that lock, can only be made stale by a writer on the list below.
--
-- Asserted structurally over prosrc, like the admit RPCs (admit_withdrawn_collection_test.sql): a
-- function writes the table when its source has insert into / update / delete from it. The writers
-- that do not lock, each for a reason:
--   * reconcile_person: the worker holds the lock around it (writeUnderEntryOwner); v1 is frozen;
--   * propagate_person_rename and delete_app_data_goodparts: internal, reached only from a caller
--     that locks (rename_person, delete_app_data), asserted below;
--   * private.purge_person_delete_fences: the cron purge of in-flight fences older than a day.
--   * private.claim_fold_persons: the claim's person fold (GOO-1132), reached only from
--     claim_anonymous_data, which locks both accounts first, asserted below.
-- update_person_relationship was an exception until GOO-1140: the apply mode decides on the whole
-- roster (the one holder of a relationship class), which no per-row updated_at check protects.
-- A new writer that does not lock fails the first assertion; so does an exception that starts
-- locking, so this list stays the true one.
begin;
select plan(8);

create temp view writers as
select n.nspname || '.' || p.proname as fn, p.prosrc,
       position('lock_account_for_write' in p.prosrc) as lock_at,
       regexp_instr(p.prosrc, '(insert\s+into|update|delete\s+from)\s+(public\.)?(persons|entry_persons|person_delete_fences)\M', 1, 1, 0, 'i') as write_at
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname in ('public', 'private')
   and p.prosrc ~* '(insert\s+into|update|delete\s+from)\s+(public\.)?(persons|entry_persons|person_delete_fences)\M';

select is(
  (select array_agg(distinct fn order by fn) from writers where lock_at = 0),
  array['private.claim_fold_persons', 'private.purge_person_delete_fences', 'public.delete_app_data_goodparts',
        'public.propagate_person_rename', 'public.reconcile_person'],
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
  array['public.delete_app_data', 'public.rename_person_sealed'],
  'propagate_person_rename and delete_app_data_goodparts are called from delete_app_data and rename_person_sealed only '
  '(rename_person''s one body, GOO-1145)');
select is(
  (select count(*)::int from pg_proc
    where pronamespace = 'public'::regnamespace and proname in ('delete_app_data', 'rename_person_sealed')
      and position('lock_account_for_write' in prosrc) > 0
      and position('lock_account_for_write' in prosrc)
          < least(nullif(position('propagate_person_rename(' in prosrc), 0),
                  nullif(position('delete_app_data_goodparts(' in prosrc), 0))),
  2, 'and both of those take the account lock before calling them');

-- The claim's person fold: called from claim_anonymous_data alone, after it locks both accounts.
select is(
  (select array_agg(distinct n.nspname || '.' || p.proname order by n.nspname || '.' || p.proname)
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private')
      and p.prosrc ~ 'claim_fold_persons\s*\('),
  -- GOO-1132: and from the worker's fold after the rekey, which locks the destination first.
  array['private.claim_fold_after_rekey', 'public.claim_anonymous_data'],
  'claim_fold_persons is called from claim_anonymous_data and the fold after the rekey only');
select ok(
  (select position('lock_account_for_write(p_dest)' in prosrc) > 0
          and position('lock_account_for_write(p_dest)' in prosrc) < position('claim_fold_persons(' in prosrc)
     from pg_proc
    where oid = 'private.claim_fold_after_rekey(uuid, uuid, jsonb, jsonb, jsonb, jsonb, jsonb)'::regprocedure),
  'and the fold after the rekey locks the destination before it folds persons');
select ok(
  (select position('lock_account_for_write(v_anon)' in prosrc) > 0
          and position('lock_account_for_write(v_uid)' in prosrc) > 0
          and greatest(position('lock_account_for_write(v_anon)' in prosrc),
                       position('lock_account_for_write(v_uid)' in prosrc))
              < position('claim_fold_persons(' in prosrc)
     from pg_proc where oid = 'public.claim_anonymous_data(uuid)'::regprocedure),
  'and the claim locks both accounts before it folds persons');

select * from finish();
rollback;
