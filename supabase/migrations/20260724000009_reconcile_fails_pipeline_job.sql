-- Consistency fix: reconcile_stuck_transcriptions (live definition
-- 20260724000007_reconcile_require_provider_submitted.sql) times out a stuck audio
-- entry by setting entries.status = 'failed', but left the entry's pipeline_jobs row
-- exactly as processTranscription claimed it: status = 'running'. The job row then
-- stays 'running' forever behind a terminally failed entry.
--
-- That is the same inconsistency every other terminal-failure path in this codebase
-- deliberately avoids by failing BOTH rows together: processEntry's catch block and
-- processTranscription's audio-missing branch (worker/src/pipeline.ts), the webhook's
-- terminal branch (worker/src/index.ts, via failTranscription), and worker.ts's
-- poison-message guard. This sweep was the one writer that failed the entry alone.
--
-- Why it matters beyond tidiness: pipeline_jobs.status is the job-observability
-- surface, and it is also what claimJob keys off. With the job row stuck 'running' a
-- redelivered message is still claimable, so the worker can pick an entry back up
-- that the sweep already declared failed to the user.
--
-- WHAT CHANGED: one added data-modifying CTE that fails the pipeline_jobs rows
-- belonging to the entries this sweep just timed out. Everything else is carried over
-- VERBATIM from 20260724000007: the p_timeout parameter and its default, the
-- `status = 'transcribing' and transcript_provider_id is not null and updated_at <
-- now() - p_timeout` predicate (and the whole race-safety argument documented at
-- length in that migration's header, which is unaffected — this adds a write to a
-- DIFFERENT table for rows already selected), the returned integer count, `language
-- sql`, `security definer`, `set search_path = public`, and the trailing revoke. The
-- pg_cron registration is untouched; CREATE OR REPLACE FUNCTION redefines the body in
-- place and the scheduled job still just calls the function.
--
-- The `failed_jobs` CTE is not referenced by the final SELECT. That is correct and not
-- an oversight: Postgres always executes data-modifying CTEs exactly once, referenced
-- or not. Both CTEs also run against the same snapshot, so `failed_jobs` sees exactly
-- the ids `stuck` returned — no row can be failed in one table but missed in the
-- other. The count returned is still the number of ENTRIES timed out, unchanged, so
-- the pg_cron job's logged value keeps its existing meaning.
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings, matching
-- the idiom used across this repo's migrations and the sibling 20260724000007. Note
-- these are no-ops at apply time under the Supabase CLI, which does not wrap migration
-- files in a transaction — see the header of 20260724000008 for the measurement. They
-- are kept because they are the repo-wide convention and satisfy the static lint.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.reconcile_stuck_transcriptions(p_timeout interval default interval '20 minutes')
returns integer
language sql
security definer
set search_path = public
as $$
  with stuck as (
    update public.entries
      set status = 'failed',
          analysis_error = 'Transcription timed out. Please try again.'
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
  select count(*)::int from stuck;
$$;

revoke all on function public.reconcile_stuck_transcriptions(interval) from public, anon;
