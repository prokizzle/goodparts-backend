-- reconcile_stuck_transcriptions takes the account lock before it fails anything (GOO-685).
--
-- THE DEFECT. The worker's confirming pass (withdrawalGate.ts) decides a collection
-- withdrawal is enforced by asking two questions in order: are this account's queues empty,
-- and is every in-flight vendor transcript already on the deletion register. It then calls
-- record_withdrawal_effective. This sweep can commit between those two steps. It moves an
-- entry from 'transcribing' to 'failed' with its transcript_provider_id still set, and the
-- confirming pass's backfill — the thing that puts such a provider id on the register — has
-- already run. The episode is stamped effective_at while a transcript AssemblyAI still holds
-- has no erasure task behind it, which is exactly the swallowed-success failure the
-- two-timestamp design in 20260920000020 exists to prevent.
--
-- THE FIX. Take lock_account_for_write for every account this pass is about to touch, the
-- same lock the confirming pass now holds across its backfill, its readiness snapshot and its
-- stamp (and that withdraw/reinstate, the claim, delete_account and failTranscription all
-- take). The two orderings become the only two possible ones: the sweep commits before the
-- snapshot and its provider id is backfilled, or after the stamp and the NEXT pass backfills
-- it — never invisibly in between.
--
-- Locking is per account rather than one global lock because this sweep is global: an
-- account-wide lock would be the wrong key, and a single sweep-wide key would not serialise
-- against the confirming pass at all, which only ever locks one account.
--
-- Acquired in a deterministic order (by uid) before any write, so two concurrent sweeps — a
-- cron overlap, or a manual call alongside the schedule — cannot take the same pair of
-- accounts in opposite orders and deadlock. The confirming pass holds exactly one account
-- lock at a time and waits on nothing else, so it cannot close a cycle with this.
--
-- The body is otherwise the live definition from 20260812000002, carried over unchanged;
-- language changes from sql to plpgsql only because the lock loop needs it. pg_cron's
-- registration is untouched: the name and signature are the same.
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
    perform public.lock_account_for_write(v_uid);
  end loop;

  -- Re-selected under the locks, not carried over from the loop above: an account whose
  -- entry recovered while this pass was waiting for its lock must not be failed anyway.
  with stuck as (
    update public.entries
      set status = 'failed',
          -- Written as a PAIR. The worker matches the code; the sentence is only ever
          -- read by a human, so rewording it below is a safe edit.
          analysis_error = 'Transcription timed out. Please try again.',
          analysis_error_code = 'transcription_timeout'
      where status = 'transcribing'
        and transcript_provider_id is not null
        and updated_at < now() - p_timeout
      returning id
  ), failed_jobs as (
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
  'GOO-685: fail transcriptions whose AssemblyAI callback never arrived. Takes '
  'lock_account_for_write per affected account so it cannot commit a new unregistered '
  'provider id between the withdrawal confirming pass''s readiness snapshot and its stamp.';

revoke all on function public.reconcile_stuck_transcriptions(interval) from public, anon;

reset lock_timeout;
reset statement_timeout;
