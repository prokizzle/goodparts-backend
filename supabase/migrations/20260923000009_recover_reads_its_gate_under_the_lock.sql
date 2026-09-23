-- recover_unsubmitted_transcriptions reads its withdrawal gate under the account lock (GOO-685).
--
-- THE DEFECT. 20260922000002 gave this sweep the gate its own header says it needs -- it must
-- not put a parked take back on q_transcription for an account that has withdrawn from
-- collection -- and then read that gate with no lock held. has_withdrawn_processing is STABLE,
-- so it answers from the snapshot of the statement that calls it, and that statement is the
-- same one that resets pipeline_jobs and sends to pgmq.q_transcription. The gate read and the
-- writes therefore straddle the confirming pass's lock window instead of sitting inside it:
--
--   t0  the sweep's single statement takes its snapshot. The account is not withdrawn in it,
--       so the gate answers false and the reset and the send are both going to happen.
--   t1  withdraw_account_processing commits. Invisible to the snapshot taken at t0.
--   t2  confirmOneCollectionWithdrawal (withdrawalGate.ts) takes lock_account_for_write --
--       free, because this sweep holds nothing -- backfills the deletion register, finds
--       q_transcription empty because the sweep has not committed yet, and stamps
--       effective_at with unerased_vendor_copies = 0.
--   t3  the sweep commits. A transcription-submit message for that account lands in
--       q_transcription AFTER the database has recorded, in a column an auditor reads, that
--       this account's queues were drained and no vendor copy was outstanding.
--
-- That is the outcome 20260922000002's own header names as the thing it exists to prevent, and
-- 20260920000020's two-timestamp design exists to make impossible. Nothing re-examines the
-- episode: record_withdrawal_effective refuses a second stamp, so the row stays permanently
-- wrong while the worker goes on to submit the audio to AssemblyAI.
--
-- THE FIX, and it is the exercise 20260923000005 and ...000008 already did for
-- reconcile_stuck_transcriptions. Take the account lock first, for every account this pass
-- might write for; then do the gate read and the writes under it, scoped to the accounts
-- actually locked. The confirming pass holds that same lock across its backfill, its readiness
-- snapshot and its stamp, so only two orderings survive: the sweep commits before the
-- confirming pass acquires the lock, and its message is visible to the readiness snapshot,
-- which then refuses to stamp; or the confirming pass commits first, and the sweep's gate read
-- -- a later statement, in READ COMMITTED, with a fresh snapshot -- sees the withdrawal and
-- writes nothing.
--
-- THE GATE APPEARS TWICE, and only the second one is load-bearing. The copy in the discovery
-- loop is a pre-filter: it keeps the pass from taking a lock on an account it could never write
-- for, which matters because every lock this pass takes is held until it commits and would
-- block the confirming pass for that whole time. The copy in the UPDATE is the decision, and it
-- is the one under the lock. Dropping the pre-filter would cost lock traffic; dropping the
-- UPDATE's copy would restore the defect.
--
-- WHY TRY-LOCK RATHER THAN A BLOCKING WAIT. pg_cron gives this function no lock_timeout and no
-- statement_timeout -- the `set` lines below bound the migration session that replaces the
-- function, not the cron run that executes it -- so a blocking pg_advisory_xact_lock here waits
-- with no bound but the holder's own transaction. Holders are ordinarily short (submit_entry,
-- withdraw, reinstate, failTranscription, the confirming pass), but the locks are acquired
-- serially in uid order, so ONE pathological holder -- an idle-in-transaction PostgREST
-- connection, a slow claim_anonymous_data -- stalls the entire pass, including every account
-- after it in the ordering, and the stalled pass sits on one of cron.max_running_jobs' 32 slots
-- while the next scheduled run queues up behind the same holder five minutes later.
--
-- A lock_timeout inside the function is the worse of the two repairs: it aborts the WHOLE pass
-- on the first contended account, rolling back every recovery already done in it and reporting
-- a failure row in cron.job_run_details rather than partial progress.
-- pg_try_advisory_xact_lock is the right shape for a sweep that is idempotent and runs again in
-- five minutes. A contended account is skipped, not waited on; every uncontended account still
-- makes progress; and skipping is indistinguishable, to everything downstream, from the account
-- not having been eligible yet -- recovery latency here is already 45 minutes by construction.
-- Correctness is untouched, because the invariant ...000008 established is "write only for
-- accounts whose lock you hold", and a skipped account is one we do not hold and do not write
-- for. Starvation is the one thing given up, and it is not a practical risk: holders are short,
-- and under the sustained contention that would starve a try-lock the blocking version does not
-- do better, it blocks the whole pass instead of one account.
--
-- reconcile_stuck_transcriptions still blocks. Converting it is a fourth rewrite of the same
-- function in one PR and belongs in its own change; the shape above is what it should become.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- The non-blocking form of the shared key.
-- ---------------------------------------------------------------------------
-- Deliberately a sibling of lock_account_for_write rather than a parameter on it: the two-int
-- key is the contract 20260917000001 created that helper to keep in one place, so the key
-- expression below is a verbatim copy and the pgTAP suite asserts the two land on the same
-- (classid, objid) pair in pg_locks rather than trusting that they read alike.
--
-- Internal only. The sweeps that call it are security definer and owned by the migration role;
-- no client role has any business skipping an account lock.
create or replace function public.try_lock_account_for_write(p_uid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $trylock$
begin
  return pg_try_advisory_xact_lock(hashtext('goodparts.account_write'), hashtext(p_uid::text));
end;
$trylock$;

comment on function public.try_lock_account_for_write(uuid) is
  'GOO-685: lock_account_for_write''s non-blocking form, on the same key. False means another '
  'writer holds this account right now; a cron sweep that gets false must skip the account, not '
  'wait on it, and must not write for it.';

revoke all on function public.try_lock_account_for_write(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The sweep. Body carried over from 20260922000002; language sql -> plpgsql only because
-- the lock loop needs it. pg_cron's registration is untouched: same name, same signature.
-- ---------------------------------------------------------------------------
create or replace function public.recover_unsubmitted_transcriptions(
  p_timeout interval default interval '45 minutes'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid;
  -- The locked set, in acquisition order. Empty array rather than null so the predicate below
  -- is `= any('{}')` -- matches nothing -- on a pass that locked nothing, instead of
  -- `= any(null)`, which is null rather than false and would take the whole WHERE to unknown.
  v_uids uuid[] := '{}';
  v_count integer;
begin
  -- Ordered by uid so two passes of this sweep, or this one and reconcile_stuck_transcriptions,
  -- cannot take the same pair of accounts in opposite orders. With try-lock there is no wait to
  -- deadlock, but the ordering is kept: it is what makes the argument hold if a later change
  -- ever moves this back to a blocking acquire.
  for v_uid in
    select distinct e.user_id
      from public.pipeline_jobs j
      join public.entries e on e.id = j.entry_id
     where j.status = 'running'
       and j.updated_at < now() - p_timeout
       and e.status = 'transcribing'
       and e.transcript_provider_id is null
       and e.audio_path is not null
       -- Pre-filter only. See the header: this keeps the pass off the locks of accounts it
       -- could not write for anyway. The decision is made again below, under the lock.
       and not public.has_withdrawn_processing(e.user_id, 'collection')
     order by 1
  loop
    if public.try_lock_account_for_write(v_uid) then
      v_uids := v_uids || v_uid;
    end if;
  end loop;

  with abandoned as (
    update public.pipeline_jobs j
      set status = 'pending',
          error = null
      from public.entries e
      where e.id = j.entry_id
        -- Only accounts this pass holds the lock on. An account that became eligible after the
        -- loop's snapshot, or whose lock another writer held, is left for the next pass.
        and e.user_id = any(v_uids)
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        and e.status = 'transcribing'
        and e.transcript_provider_id is null
        and e.audio_path is not null
        -- THE gate read. A fresh statement snapshot, taken with the account lock held, so a
        -- withdrawal that commits from here until this transaction ends cannot exist: every
        -- writer of processing_withdrawals takes this same lock first.
        and not public.has_withdrawn_processing(e.user_id, 'collection')
      returning j.entry_id, j.user_id, j.attempt
  ), requeued as (
    select pgmq.send(
      'transcription',
      jsonb_build_object(
        'entry_id', a.entry_id,
        'user_id', a.user_id,
        'generation', a.attempt
      )
    ) as msg_id
    from abandoned a
  )
  -- Counted from `requeued`, not from `abandoned`, and that is load-bearing: a plain SELECT CTE
  -- is only evaluated when something reads it, so counting `abandoned` would leave the sends
  -- unreferenced and reset every job with nothing enqueued to drive it.
  select count(*)::int into v_count from requeued;

  return v_count;
end;
$$;

comment on function public.recover_unsubmitted_transcriptions(interval) is
  'GOO-685: retry audio takes whose worker died before AssemblyAI, for the accounts this pass '
  'holds the account lock on and no others. The withdrawal gate is read under that lock, so a '
  'submit message can never appear after the confirming pass has recorded the account''s queues '
  'as drained. Contended accounts are skipped, not waited on.';

revoke all on function public.recover_unsubmitted_transcriptions(interval)
  from public, anon, authenticated;

reset lock_timeout;
reset statement_timeout;
