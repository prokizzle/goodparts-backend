-- Recover an audio take whose worker died before it reached AssemblyAI (GOO-659).
--
-- This exists to make the transcription claim safe to tighten. processTranscription is
-- about to claim AT the generation its message carries, so that two workers holding the
-- same take -- a visibility-timeout redelivery, or a claim_anonymous_data handoff whose
-- replacement is visible while the original is still leased -- cannot both submit the same
-- audio and bill two transcriptions. Only the first claim wins; the other is refused.
--
-- That tightening has a cost, and this migration is the payment. Today a crashed run is
-- recovered by redelivery re-claiming permissively. Once the claim is generation-checked, a
-- worker that dies AFTER claiming but BEFORE submitting leaves a take that nothing can pick
-- up: the redelivered message names a generation the claim already advanced past.
--
-- Nor would the existing sweep catch it. reconcile_stuck_transcriptions only looks at
-- entries with transcript_provider_id IS NOT NULL -- submitted, webhook never arrived -- and
-- fails them. A take that never reached AssemblyAI has no provider id, so it falls through
-- and sits in 'transcribing' forever.
--
-- The two sweeps are deliberately disjoint on exactly that column:
--   provider id set   -> submitted, callback lost        -> fail the entry (the old sweep)
--   provider id null  -> never submitted, audio intact   -> retry it (this one)
--
-- Retrying is the right answer here precisely because nothing irreversible happened yet.
-- audio_path is cleared only by recordTranscriptionSubmission, as the last step of a
-- successful submission, and the storage object is deleted only after that -- so in this
-- window the upload is still there and still addressable. The user's recording is intact;
-- the only thing lost was the worker.
--
-- The reset transitions the job into 'pending', so the 20260920000014 trigger advances the
-- generation, and the replacement message carries the new number. The dead run's claim can
-- no longer match anything, which is the same property reconcile_abandoned_pipeline_jobs
-- relies on.
--
-- THE TIMEOUT HAS TO OUTLAST AN UPLOAD, and that is why it is 45 minutes rather than the 15
-- this shipped with. Unlike the entry pipeline, this path has no per-stage heartbeat:
-- processTranscription claims the job and then goes straight into openAudioStream and
-- submitTranscription, neither of which touches pipeline_jobs. updated_at therefore stops
-- advancing for the whole duration of the upload. A slow upload -- a long recording on a
-- poor connection -- could outlast a 15 minute window, and this sweep would reset and
-- re-enqueue a take whose first submission was still in flight, billing AssemblyAI twice
-- for it.
--
-- The generation bounds the damage even when that happens: the reset advances it, so the
-- original run's recordTranscriptionSubmission no longer matches and it neither installs
-- its provider id nor deletes the shared object. The cost is a duplicate transcription
-- bill, never a lost recording. 45 minutes makes even that unlikely rather than relying on
-- the guard to catch it.
--
-- The honest limit: this is a timeout, not a lease. Closing the window entirely means
-- heartbeating the job row during the upload, which neither openAudioStream nor
-- submitTranscription is structured to report progress from today.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.recover_unsubmitted_transcriptions(
  p_timeout interval default interval '45 minutes'
)
returns integer
language sql
security definer
set search_path = public
as $$
  with abandoned as (
    update public.pipeline_jobs j
      set status = 'pending',
          error = null
      from public.entries e
      where e.id = j.entry_id
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        and e.status = 'transcribing'
        -- Never submitted: the irreversible step has not happened.
        and e.transcript_provider_id is null
        -- And the upload is still addressable, so there is something to retry with.
        and e.audio_path is not null
      returning j.entry_id, j.user_id, j.attempt
  ), requeued as (
    -- Counted from this CTE, not from `abandoned`. Postgres runs a data-modifying CTE
    -- whether or not anything references it, but a plain SELECT CTE only when something
    -- reads it -- counting `abandoned` would leave these sends unevaluated and reset every
    -- take with nothing enqueued to drive it. Same trap as 20260920000015.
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
  select count(*)::int from requeued;
$$;

revoke all on function public.recover_unsubmitted_transcriptions(interval)
  from public, anon, authenticated;

-- Every 5 minutes, alongside the other two sweeps. See 20260724000004's header for why the
-- unschedule is guarded by an existence check rather than called unconditionally.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'recover-unsubmitted-transcriptions') then
    perform cron.unschedule('recover-unsubmitted-transcriptions');
  end if;
end;
$$;

select cron.schedule(
  'recover-unsubmitted-transcriptions',
  '*/5 * * * *',
  $$ select public.recover_unsubmitted_transcriptions() $$
);
