-- Recover an entry_pipeline run whose worker died mid-flight (GOO-659).
--
-- Until now the ONLY thing that recovered an abandoned run was pgmq redelivery: the
-- visibility timeout expires, the message comes back, and claimJob re-claims the job
-- because 'running' is deliberately still claimable. That works, and it is precisely why
-- a stale message cannot simply be archived when its generation no longer matches the
-- job row -- archiving would be correct for a message the reanalysis path replaced, and
-- catastrophic for one whose worker merely crashed, leaving the entry at 'running' with
-- nothing left to drive it.
--
-- The cost of leaning on redelivery is that a stale message and a live run can both be in
-- flight, and both execute the whole stage list. The residue is duplicate LLM spend on
-- narrow races. Removing it means being able to archive on a generation mismatch, and
-- that is only safe once something OTHER than redelivery recovers a crashed run.
--
-- This is that something, modelled on reconcile_stuck_transcriptions (20260724000004,
-- refined by ...000007 and ...000009), which has covered the same shape for the
-- transcription queue since Phase 4.
--
-- The heartbeat is pipeline_jobs.updated_at. Every write to the row bumps it through the
-- pipeline_jobs_updated_at trigger, and setJobStage writes once per stage, so a live run
-- refreshes it on each stage boundary while an abandoned one stops refreshing entirely.
-- p_timeout therefore has to exceed the longest plausible SINGLE stage, not the longest
-- whole run: 15 minutes against LLM stages that take seconds to low minutes.
--
-- The reset transitions the job INTO 'pending', so the trigger added by
-- 20260920000014 advances attempt for us. That is the point: the generation the dead run
-- held becomes unusable, its terminal writes can no longer match, and the replacement
-- message below carries the new generation instead.
--
-- Entries already terminal are left alone. 'enriched' and 'failed' are settled states the
-- user has been shown, and resurrecting one would re-run a pipeline whose result is
-- already on screen. 'transcribing' belongs to reconcile_stuck_transcriptions; two sweeps
-- competing over the same row would each think the other's reset was an abandoned run.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.reconcile_abandoned_pipeline_jobs(
  p_timeout interval default interval '15 minutes'
)
returns integer
language sql
security definer
set search_path = public
as $$
  with abandoned as (
    update public.pipeline_jobs j
      set status = 'pending',
          stage = 'received',
          error = null
      from public.entries e
      where e.id = j.entry_id
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        and e.status not in ('enriched', 'failed', 'transcribing')
      returning j.entry_id, j.user_id, j.attempt
  ), requeued as (
    -- One replacement per recovered job, carrying the generation the reset just produced.
    -- A worker that reads this message claims at exactly this attempt; anything still
    -- running under the older number can no longer write a terminal row.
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
  -- anything references it, but a plain SELECT CTE is only evaluated when something reads
  -- it -- so counting `abandoned` here would leave `requeued` unreferenced and the sends
  -- could simply never happen, resetting every abandoned job and enqueuing nothing for it.
  -- One row per send, so the count still means "runs recovered".
  select count(*)::int from requeued;
$$;

revoke all on function public.reconcile_abandoned_pipeline_jobs(interval)
  from public, anon, authenticated;

-- Every 5 minutes, matching reconcile-stuck-transcriptions. See the header of
-- 20260724000004 for why the unschedule is guarded by an existence check rather than
-- called unconditionally.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'reconcile-abandoned-pipeline-jobs') then
    perform cron.unschedule('reconcile-abandoned-pipeline-jobs');
  end if;
end;
$$;

select cron.schedule(
  'reconcile-abandoned-pipeline-jobs',
  '*/5 * * * *',
  $$ select public.reconcile_abandoned_pipeline_jobs() $$
);
