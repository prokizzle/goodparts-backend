-- Every reset of a pipeline job starts a NEW generation, enforced by the table (GOO-659).
--
-- The worker's terminal writes -- completeJob, failEntryAndJob, setJobStage -- are guarded
-- on pipeline_jobs.attempt: the generation the run claimed at. That guard is only worth
-- anything if a reset makes the number the stale run holds unusable. reanalyze_entry was
-- taught to advance it, but it is not the only path that resets a job:
--
--   * submit_audio_entry re-admits a failed audio entry (20260918000001, line 441)
--   * submit_entry re-admits a failed text entry (same file, line 228)
--
-- Both set attempt = 0. A worker still finishing under attempt 1 therefore matches the
-- fresh run's attempt 1 and can mark it terminal, after which claimJob skips the queued
-- retry and the entry sits unfinished with nothing left to drive it.
--
-- Fixing the two call sites would mean carrying two large function bodies forward verbatim,
-- which is exactly how the GOO-594 account lock got dropped in this very PR. And it would
-- not protect the NEXT reset path someone adds. So the invariant belongs to the table: any
-- transition INTO 'pending' advances the generation, whatever the writer passed. claimJob's
-- own increment is untouched -- it moves the row to 'running', not 'pending'.
--
-- The trigger is written to be idempotent with an explicit advance: reanalyze_entry sets
-- attempt = attempt + 1 itself, and the trigger computes the same value from OLD, so the
-- two agree rather than double-counting.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.pipeline_jobs_advance_generation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Only a TRANSITION into 'pending' is a reset. A row already pending that is updated for
  -- some other reason must not keep climbing, or the generation a live run holds would be
  -- invalidated by an unrelated write.
  if new.status = 'pending' and old.status is distinct from 'pending' then
    new.attempt := old.attempt + 1;
  end if;
  return new;
end;
$$;

revoke all on function public.pipeline_jobs_advance_generation() from public, anon, authenticated;

drop trigger if exists pipeline_jobs_advance_generation on public.pipeline_jobs;
create trigger pipeline_jobs_advance_generation
  before update on public.pipeline_jobs
  for each row
  execute function public.pipeline_jobs_advance_generation();

reset lock_timeout;
reset statement_timeout;
