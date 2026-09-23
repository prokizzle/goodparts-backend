-- reconcile_stuck_transcriptions fails only the accounts it actually locked (GOO-685).
--
-- THE DEFECT, and it is the one 20260923000005 set out to close. That migration takes
-- lock_account_for_write for every account the loop found, and then fails entries with a
-- statement that repeats the loop's predicate instead of naming the accounts the loop
-- locked. The two are not the same set. Each statement in a READ COMMITTED transaction
-- takes a FRESH snapshot, and the loop can sit for a long time: it blocks on every account
-- lock in turn, and the parties it is waiting for -- reinstate_account_processing,
-- failTranscription, the withdrawal confirming pass -- hold theirs across their own work.
-- Anything committed in that window is invisible to the loop's snapshot and visible to the
-- UPDATE's:
--
--   * claim_anonymous_data moves an entry that was 'transcribing' and already past
--     p_timeout from the anonymous account to the destination account. The loop locked the
--     source; the UPDATE fails the row under the destination, whose lock was never taken.
--   * a submit that timed out under an account the loop had no eligible entry for at all
--     commits while the loop waits, and is failed the same way.
--
-- Either way the sweep writes a `failed` entry still holding its transcript_provider_id,
-- for an account it is not serialised against -- which is exactly the interleaving
-- 20260923000005 exists to make impossible, reached through the half of the function that
-- was left keyed on the predicate rather than on the lock. The confirming pass can then
-- take that account's lock, see a provider id its backfill already passed over, and stamp
-- effective_at over an AssemblyAI transcript nobody has asked to erase.
--
-- THE FIX. The loop collects the uids it locked, and both writes are scoped to that array.
-- An account that becomes eligible after the loop's snapshot is simply left for the next
-- pass five minutes later, which locks it first like any other. Nothing else about the
-- body changes -- the re-selection under the locks stays, because it is answering the
-- opposite question (an account whose entry RECOVERED while this pass waited must not be
-- failed anyway), and the two halves are now both true at once: only locked accounts, and
-- only entries still stuck when the locks were held.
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
  -- null so the predicate below is `= any('{}')` -- matches nothing -- on a pass that found
  -- no stuck entry, instead of `= any(null)` -- which is null, not false, and would fail
  -- the whole statement's WHERE into unknown rather than into "no rows".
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
    perform public.lock_account_for_write(v_uid);
    v_uids := v_uids || v_uid;
  end loop;

  -- Re-selected under the locks, not carried over from the loop above: an account whose
  -- entry recovered while this pass was waiting for its lock must not be failed anyway.
  -- Scoped to v_uids as well, because the reverse is equally true -- an entry that became
  -- eligible while this pass was waiting belongs to an account this pass is not holding.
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
  'GOO-685: fail transcriptions whose AssemblyAI callback never arrived, for the accounts '
  'this pass holds lock_account_for_write on and no others. An account that became eligible '
  'after the lock loop''s snapshot is left for the next pass rather than failed unserialised '
  'against the withdrawal confirming pass.';

revoke all on function public.reconcile_stuck_transcriptions(interval) from public, anon;

reset lock_timeout;
reset statement_timeout;
