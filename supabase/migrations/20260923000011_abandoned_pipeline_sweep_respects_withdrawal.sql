-- reconcile_abandoned_pipeline_jobs takes the account lock and honours the withdrawal (GOO-685).
--
-- THE DEFECT, and it is the largest remaining hole in "every writer that can affect withdrawal
-- enforcement takes lock_account_for_write". 20260920000015 predates processing_withdrawals by
-- five migrations. It resets a stale pipeline_jobs row to 'pending' and sends a fresh
-- entry_pipeline message, and it does both with NO account lock and NO withdrawal check at all
-- -- neither the gate 20260922000002 added to the sibling sweep nor the lock ...000005 added to
-- reconcile_stuck_transcriptions.
--
-- So it can re-queue a full entry_pipeline run for an account whose collection withdrawal the
-- database already reports as fully enforced:
--
--   t0  the sweep's single statement takes its snapshot. It has no idea the account exists as
--       anything but the owner of a stale job.
--   t1  withdraw_account_processing commits; the drain parks the account's work and archives
--       its messages.
--   t2  confirmOneCollectionWithdrawal takes lock_account_for_write -- free, this sweep holds
--       nothing -- sees q_entry_pipeline empty because the sweep has not committed, and stamps
--       effective_at with unerased_vendor_copies = 0.
--   t3  the sweep commits: pipeline_jobs back to 'pending' at 'received', and a new
--       entry_pipeline message for an account that is supposed to have stopped being processed.
--
-- Within five minutes of the stamp, on a */5 schedule, and the episode is never re-examined --
-- record_withdrawal_effective refuses a second stamp -- so the record is permanently false.
-- Worse than the sibling sweep's version of the same bug: that one resubmits audio already
-- collected, this one starts the analysis and enrichment stages over.
--
-- THE FIX. Both halves, in the shape 20260923000005 and ...000008 settled for
-- reconcile_stuck_transcriptions and ...000009 applied to recover_unsubmitted_transcriptions:
--
--   * the account lock, taken before any write, for every account this pass might touch, with
--     both writes scoped to the accounts actually locked rather than to the loop's predicate --
--     which is a different set, because each statement in READ COMMITTED takes a fresh snapshot
--     and claim_anonymous_data can re-own an entry between them;
--   * the collection gate, read under that lock, so this sweep cannot revive a pipeline for an
--     account that has withdrawn. 'collection' is the scope that parks the pipeline;
--     optional_sharing does not (20260922000002's header), so it is not consulted here.
--
-- The uid is taken from entries, not from pipeline_jobs: the withdrawal and the vendor copies
-- belong to the entry's owner. claim_anonymous_data rewrites entries.user_id and
-- pipeline_jobs.user_id in one transaction, holding the anonymous account's lock, so no
-- observer outside it sees the two disagree.
--
-- Entries already terminal are still left alone, for the reasons in 20260920000015's header:
-- 'enriched' and 'failed' are settled states the user has been shown, and 'transcribing'
-- belongs to the other two sweeps.
--
-- WHY TRY-LOCK RATHER THAN A BLOCKING WAIT. The full argument is in 20260923000009's header and
-- applies here unchanged: pg_cron arms no lock_timeout and no statement_timeout, locks are
-- acquired serially, so a blocking acquire lets one pathological holder stall an entire pass
-- and hold a cron.max_running_jobs slot; a lock_timeout inside the function would instead abort
-- the whole pass and roll back the recoveries it had already made. An idempotent sweep that
-- runs again in five minutes should skip a contended account, not wait on it -- and skipping is
-- indistinguishable downstream from the account not yet being eligible, against a recovery
-- latency that is already 15 minutes by construction.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.reconcile_abandoned_pipeline_jobs(
  p_timeout interval default interval '15 minutes'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid;
  -- Empty array rather than null, so `= any(v_uids)` matches nothing on a pass that locked
  -- nothing instead of taking the whole WHERE to unknown.
  v_uids uuid[] := '{}';
  v_count integer;
begin
  -- Ordered by uid, so this pass and either sibling sweep cannot take the same pair of accounts
  -- in opposite orders. With try-lock there is nothing to deadlock; the ordering is kept so the
  -- argument survives a later change back to a blocking acquire.
  for v_uid in
    select distinct e.user_id
      from public.pipeline_jobs j
      join public.entries e on e.id = j.entry_id
     where j.status = 'running'
       and j.updated_at < now() - p_timeout
       and e.status not in ('enriched', 'failed', 'transcribing')
       -- Pre-filter only, not the decision: it keeps the pass off the locks of accounts it
       -- could not write for, which matters because every lock taken here is held until this
       -- transaction commits and blocks the confirming pass for that account meanwhile.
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
          stage = 'received',
          error = null
      from public.entries e
      where e.id = j.entry_id
        -- Only what this pass holds the lock on. An account that became eligible after the
        -- loop's snapshot -- claim_anonymous_data moving a stale job to a destination account,
        -- or a run that crossed p_timeout while the loop was running -- is left for the next
        -- pass, which locks it first like any other.
        and e.user_id = any(v_uids)
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        and e.status not in ('enriched', 'failed', 'transcribing')
        -- THE gate read: a fresh statement snapshot taken with the lock held. Every writer of
        -- processing_withdrawals takes this same lock, so no withdrawal can commit for these
        -- accounts between this read and this transaction's end.
        and not public.has_withdrawn_processing(e.user_id, 'collection')
      returning j.entry_id, j.user_id, j.attempt
  ), requeued as (
    -- One replacement per recovered job, carrying the generation the reset just produced (the
    -- 20260920000014 trigger advances attempt on the transition into 'pending'). A worker that
    -- reads this message claims at exactly this attempt; anything still running under the older
    -- number can no longer write a terminal row.
    select pgmq.send(
      'entry_pipeline',
      jsonb_build_object(
        'entry_id', a.entry_id,
        'user_id', a.user_id,
        'generation', a.attempt
      )
    ) as msg_id
    from abandoned a
  )
  -- Counted from `requeued`, NOT from `abandoned`, and that is load-bearing rather than a
  -- stylistic choice. Postgres executes a data-modifying CTE exactly once whether or not
  -- anything references it, but a plain SELECT CTE is only evaluated when something reads it --
  -- so counting `abandoned` here would leave `requeued` unreferenced and the sends could simply
  -- never happen, resetting every abandoned job and enqueuing nothing for it. One row per send,
  -- so the count still means "runs recovered".
  select count(*)::int into v_count from requeued;

  return v_count;
end;
$$;

comment on function public.reconcile_abandoned_pipeline_jobs(interval) is
  'GOO-685: recover entry_pipeline runs whose worker died, for the accounts this pass holds the '
  'account lock on and no others, and never for an account withdrawn from collection. Both are '
  'read under the lock the withdrawal confirming pass holds across its readiness snapshot and '
  'its stamp, so this sweep cannot enqueue work for an episode already recorded as enforced.';

revoke all on function public.reconcile_abandoned_pipeline_jobs(interval)
  from public, anon, authenticated;

reset lock_timeout;
reset statement_timeout;
