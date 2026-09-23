-- reconcile_stuck_transcriptions skips a contended account rather than waiting on it (GOO-685).
--
-- 20260923000005 gave this sweep a BLOCKING lock_account_for_write and ...000008 scoped its
-- writes to the accounts it holds. Neither asked what happens when the lock is NOT free, and
-- pg_cron arms no lock_timeout and no statement_timeout, so the answer was: the pass waits, for
-- as long as the holder's transaction lasts, and -- because the locks are taken serially in uid
-- order -- every account after the contended one waits with it, contended or not.
-- 20260923000012 moves the acquisition to try_lock_account_for_write.
--
-- Two halves, and the shape has to satisfy both at once:
--   * an account whose lock another writer holds is SKIPPED -- not written for, and not even
--     locked, because taking the lock is the thing being refused;
--   * the pass still fails everything it did lock. A guard that stops the sweep working is not
--     a fix, and it is what the other candidate repair -- a lock_timeout inside the function --
--     would have produced: an abort on the first contended account, rolling back every entry
--     the pass had already settled.
--
-- The latecomer half of the contract -- an account that becomes eligible after the discovery
-- cursor's snapshot is still left alone, because try-lock narrows that window but does not
-- close it -- stays in reconcile_locked_accounts_only_test.sql, whose seam moved to the same
-- function for the same reason.
--
-- HOW THIS IS REPRODUCED WITHOUT A SECOND SESSION. pgTAP runs the file in one transaction, so
-- there is no concurrent committer to hold a lock. try_lock_account_for_write is the seam:
-- replaced here for the length of this transaction with one that refuses one nominated account
-- outright, which is exactly what another writer holding that account's lock looks like to a
-- try-lock, and takes the real advisory lock for every other.
--
-- Entries are INSERTed with an explicit old updated_at rather than backdated by UPDATE: the
-- entries_updated_at BEFORE UPDATE trigger would rewrite it to now() and the row would no longer
-- be past p_timeout. INSERT does not fire it, so the explicit value sticks.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('f1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'stuck-lock-granted@test.dev', now(), now()),
  ('f2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'stuck-lock-refused@test.dev', now(), now());

-- F1 and F2 are identical in everything the sweep's predicate can see: submitted to AssemblyAI,
-- still 'transcribing', 25 minutes past their last write. The only difference between them is
-- whether the account lock is available, which is the whole point of this file.
insert into public.entries (id, user_id, transcript, status, updated_at, transcript_provider_id) values
  ('f0000000-0000-0000-0000-00000000000a', 'f1111111-1111-1111-1111-111111111111',
   null, 'transcribing', now() - interval '25 minutes', 't_granted_a'),
  ('f0000000-0000-0000-0000-00000000000b', 'f2222222-2222-2222-2222-222222222222',
   null, 'transcribing', now() - interval '25 minutes', 't_refused_b');

insert into public.pipeline_jobs (entry_id, user_id, stage, status) values
  ('f0000000-0000-0000-0000-00000000000a', 'f1111111-1111-1111-1111-111111111111',
   'transcribing', 'running'),
  ('f0000000-0000-0000-0000-00000000000b', 'f2222222-2222-2222-2222-222222222222',
   'transcribing', 'running');

-- ---------------------------------------------------------------------------
-- The seam. One account somebody else is holding; the real lock for the rest.
-- ---------------------------------------------------------------------------
create or replace function public.try_lock_account_for_write(p_uid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $seam$
begin
  -- F2: the confirming pass, a submit, a claim -- somebody holds this account right now. A
  -- try-lock reports that as false without taking anything, and the sweep must move on.
  if p_uid = 'f2222222-2222-2222-2222-222222222222' then
    return false;
  end if;
  return pg_try_advisory_xact_lock(hashtext('goodparts.account_write'), hashtext(p_uid::text));
end;
$seam$;

-- ---------------------------------------------------------------------------
-- One pass. It may fail only what it locked, and it must still fail that.
-- ---------------------------------------------------------------------------
select is(
  (select public.reconcile_stuck_transcriptions()),
  1,
  'the pass fails only the account whose lock it was granted'
);

-- A lock_timeout inside the function -- the repair this shape was chosen over -- would have
-- aborted the pass on F2 and rolled every one of these back.
select is(
  (select status::text from public.entries where id = 'f0000000-0000-0000-0000-00000000000a'),
  'failed',
  'the account it locked is still failed -- skipping the contended one costs it nothing'
);
select is(
  (select analysis_error_code from public.entries where id = 'f0000000-0000-0000-0000-00000000000a'),
  'transcription_timeout',
  'and still carries the machine code the worker recovers a late webhook on'
);
select is(
  (select status from public.pipeline_jobs where entry_id = 'f0000000-0000-0000-0000-00000000000a'),
  'failed',
  'its job row reaches the terminal state alongside it'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('f1111111-1111-1111-1111-111111111111')::oid),
  1,
  'and the pass holds that account''s lock, which is why it was allowed to write for it'
);

-- The assertions this file exists for. Under the blocking shape F2 was not skipped: the pass
-- stopped and waited on it for as long as the holder's transaction lasted, then failed it.
select is(
  (select status::text from public.entries where id = 'f0000000-0000-0000-0000-00000000000b'),
  'transcribing',
  'an account whose lock another writer holds is left for the next pass'
);
select is(
  (select analysis_error_code from public.entries where id = 'f0000000-0000-0000-0000-00000000000b'),
  null,
  'and is not tagged as timed out by a pass that never serialised against it'
);
select is(
  (select status from public.pipeline_jobs where entry_id = 'f0000000-0000-0000-0000-00000000000b'),
  'running',
  'its job row is untouched too'
);
-- Said in terms of the lock itself rather than of the row, because "skipped, not waited on" is a
-- claim about the lock. pg_advisory_xact_lock is transaction scoped and pgTAP holds one
-- transaction open for the whole file, so whatever the pass took is still held here and
-- countable. Zero is the difference between the two shapes: the blocking version would be
-- holding this by now, having queued for it.
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('f2222222-2222-2222-2222-222222222222')::oid),
  0,
  'and the pass holds nothing for it -- it asked once and moved on rather than queueing'
);

select * from finish();
rollback;
