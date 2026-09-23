-- reconcile_stuck_transcriptions skips a contended account instead of waiting on it (GOO-685).
--
-- THE DEFECT, and this PR introduced it. 20260923000005 gave this sweep the account lock it
-- needed and ...000008 scoped its writes to the accounts it actually holds. Both are right. What
-- neither asked is what happens when the lock is NOT free, and the answer is: the pass blocks,
-- with nothing bounding the wait.
--
-- The `set lock_timeout` at the top of those two migrations bounds the MIGRATION SESSION that
-- replaces the function, not the pg_cron run that executes it. pg_cron arms no lock_timeout and
-- no statement_timeout of its own, and this schema sets neither on the role, so
-- pg_advisory_xact_lock inside the cron run waits exactly as long as the current holder's
-- transaction lasts, with no ceiling. Holders are ordinarily short -- submit_entry, withdraw,
-- reinstate, failTranscription, the confirming pass -- but the locks are taken SERIALLY in uid
-- order, so one pathological holder (an idle-in-transaction PostgREST connection, a slow
-- claim_anonymous_data) stalls the whole pass, including every account after it in the ordering
-- that nothing was contending for at all. The stalled pass sits on one of
-- cron.max_running_jobs' 32 slots, and the next */5 run queues up behind the same holder.
--
-- THE FIX. pg_try_advisory_xact_lock, through try_lock_account_for_write (20260923000009), the
-- shape ...000009 and ...000011 already use for the sibling sweeps. A contended account is
-- skipped and left for the next pass five minutes later; every uncontended account still makes
-- progress.
--
-- WHY NOT A lock_timeout INSIDE THE FUNCTION. It is the worse of the two repairs. A statement
-- that aborts on a lock wait aborts the WHOLE pass, rolling back every entry this pass had
-- already failed and every job row it had already settled, and surfacing as an error row in
-- cron.job_run_details rather than as partial progress. For a sweep whose entire contract is
-- "eventually", trading all of a pass's work for one contended account is backwards. Skipping
-- costs one account five minutes against a p_timeout that is already twenty.
--
-- CORRECTNESS IS UNCHANGED, because the invariant ...000008 established is "write only for the
-- accounts whose lock you hold". A skipped account is one this pass does not hold and does not
-- write for -- indistinguishable, to everything downstream, from an account that had not yet
-- crossed p_timeout. Starvation is the one property given up, and it is not a practical risk:
-- holders are short-lived, and under contention sustained enough to starve a try-lock the
-- blocking version does not do better, it blocks the entire pass instead of one account.
--
-- ...000008's SCOPING STAYS, and it is not redundant now. Try-lock narrows the window between
-- the discovery cursor's snapshot and the UPDATE's -- the loop no longer blocks on anything --
-- but it does not close it: the loop is still a sequence of statements, the UPDATE still takes a
-- fresh READ COMMITTED snapshot, and claim_anonymous_data can still commit a re-owned entry into
-- the gap. `= any(v_uids)` is what keeps the write set equal to the locked set; the try-lock only
-- changes how the locked set is arrived at. The uid ordering stays for the same reason: nothing
-- deadlocks on a try-lock, but the ordering is what the argument rests on if this is ever moved
-- back to a blocking acquire.
--
-- NO WITHDRAWAL GATE HERE, deliberately, and this is where this sweep parts company with the
-- other two. recover_unsubmitted_transcriptions and reconcile_abandoned_pipeline_jobs RESUME
-- collection -- they put audio back on the vendor's doorstep and restart analysis -- so a
-- withdrawn account must be skipped. This sweep does the opposite: it moves a stuck entry from
-- 'transcribing' to 'failed', and confirmEnforcedCollectionWithdrawals' backfill registers an
-- erasure task for exactly the entries that are 'failed' with a transcript_provider_id still
-- set. Gating this sweep on has_withdrawn_processing would strand a withdrawn account's entry
-- at 'transcribing' forever, its vendor transcript never placed on the deletion register, and
-- the episode never able to become effective. The gate would defeat enforcement here rather
-- than serve it. What this sweep owes the withdrawal is the LOCK -- so its new provider-id-
-- bearing 'failed' row cannot land between the confirming pass's readiness snapshot and its
-- stamp -- and that is what ...000005 gave it and what this migration keeps.
--
-- The body is otherwise ...000008's, carried over unchanged.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.reconcile_stuck_transcriptions(p_timeout interval default interval '20 minutes')
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid;
  -- The locked set, in acquisition order. Initialised to the empty array rather than left
  -- null so the predicate below is `= any('{}')` -- matches nothing -- on a pass that locked
  -- nothing, instead of `= any(null)` -- which is null, not false, and would take the whole
  -- statement's WHERE to unknown rather than to "no rows".
  v_uids uuid[] := '{}';
  v_count integer;
begin
  for v_uid in
    select distinct e.user_id
      from public.entries e
     where e.status = 'transcribing'
       and e.transcript_provider_id is not null
       and e.updated_at < now() - p_timeout
     order by 1
  loop
    -- Skip, do not wait. A false here means another account writer -- very often the
    -- withdrawal confirming pass itself -- is mid-flight on this account, which is precisely
    -- the party this sweep must not race. Deferring to it is the wanted behaviour, and the
    -- next pass is five minutes away.
    if public.try_lock_account_for_write(v_uid) then
      v_uids := v_uids || v_uid;
    end if;
  end loop;

  -- Re-selected under the locks, not carried over from the loop above: an account whose
  -- entry recovered while this pass was working must not be failed anyway. Scoped to v_uids
  -- as well, because the reverse is equally true -- an entry that became eligible after the
  -- loop's snapshot belongs to an account this pass is not holding.
  with stuck as (
    update public.entries
      set status = 'failed',
          -- Written as a PAIR. The worker matches the code; the sentence is only ever
          -- read by a human, so rewording it below is a safe edit.
          analysis_error = 'Transcription timed out. Please try again.',
          analysis_error_code = 'transcription_timeout'
      where user_id = any(v_uids)
        and status = 'transcribing'
        and transcript_provider_id is not null
        and updated_at < now() - p_timeout
      returning id
  ), failed_jobs as (
    -- Scoped by the join, and that is enough: `stuck` is already the locked set.
    update public.pipeline_jobs j
      set status = 'failed',
          error = 'transcription timed out',
          updated_at = now()
      from stuck
      where j.entry_id = stuck.id
      returning j.entry_id
  )
  select count(*)::int into v_count from stuck;

  return v_count;
end;
$$;

comment on function public.reconcile_stuck_transcriptions(interval) is
  'GOO-685: fail transcriptions whose AssemblyAI callback never arrived, for the accounts this '
  'pass holds the account lock on and no others. The lock is taken with try_lock_account_for_'
  'write: a contended account is skipped and left for the next pass rather than waited on, '
  'because pg_cron arms no lock_timeout and a blocking acquire would let one holder stall the '
  'whole sweep. No withdrawal gate on purpose -- failing a stuck entry is what lets the '
  'confirming pass register its vendor transcript for erasure.';

revoke all on function public.reconcile_stuck_transcriptions(interval) from public, anon;

reset lock_timeout;
reset statement_timeout;
