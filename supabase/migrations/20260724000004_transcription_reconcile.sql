-- Reconciliation backstop for missed AssemblyAI webhooks (be-task-7, Step 1 only —
-- the optional pg_net grace-window poll in the brief's Step 3 is explicitly deferred).
--
-- An entry admitted via submit_audio_entry sits in 'transcribing' until
-- handleTranscriptionWebhook (worker/src/index.ts) either clears
-- transcript_provider_id and moves it to 'received' (success), or moves it straight
-- to 'failed' (AssemblyAI reported a non-completed status). If that webhook never
-- arrives at all — dropped by AssemblyAI, a wedged/misconfigured secret, a worker
-- outage, DNS, whatever — the entry (and its card in the client) would hang in
-- 'transcribing' forever, since nothing else ever revisits it. This scheduled sweep
-- fails any entry that has sat in 'transcribing' past a hard timeout so the UI
-- always resolves one way or the other.
--
-- Race safety vs. the webhook: the webhook's completed AND failed branches both move
-- entries.status off 'transcribing' as part of the same write that would otherwise
-- race this sweep (see index.ts:161 and :196 — the failed branch sets status =
-- 'failed' directly; the completed branch sets status = 'received' and clears
-- transcript_provider_id). So `where status = 'transcribing'` alone is race-safe: an
-- entry the webhook has already resolved is never a candidate here, no matter how the
-- cron tick and the webhook interleave. No extra transcript_provider_id / advisory
-- lock is needed on top of that.
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings (which
-- migration-lint fails on), matching the idiom used across this repo's migrations
-- (e.g. 20260709000002_expire_stale_insights.sql). SET LOCAL scopes both to this
-- migration's transaction.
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
        and updated_at < now() - p_timeout
      returning id
  )
  select count(*)::int from stuck;
$$;

-- Maintenance-only function: no client ever calls this directly (it is invoked by the
-- pg_cron job below, which runs as the job's owning role and — as that role also owns
-- this function — needs no explicit grant). Mirrors the
-- expire_insights_naming / public,anon revoke idiom in
-- 20260709000002_expire_stale_insights.sql.
revoke all on function public.reconcile_stuck_transcriptions(interval) from public, anon;

-- Run every 5 minutes.
--
-- Idempotency under repeated `supabase db reset` / redeploy: cron.job has a `unique
-- (jobname, username)` constraint (pg_cron >=1.5; confirmed installed version 1.6.4
-- locally), and cron.schedule() itself upserts on that key — calling it again with the
-- same jobname from the same role updates the existing row in place rather than
-- erroring or duplicating (verified empirically against this project's local
-- instance). This DO block additionally unschedules any pre-existing job with this
-- name first, so the outcome does not depend on that upsert behavior holding on every
-- pg_cron version this migration might ever run against — cron.unschedule(name) raises
-- if no such job exists, hence the existence check rather than an unconditional call
-- (which would fail on the very first apply, when no job yet exists).
do $$
begin
  if exists (select 1 from cron.job where jobname = 'reconcile-stuck-transcriptions') then
    perform cron.unschedule('reconcile-stuck-transcriptions');
  end if;
end;
$$;

select cron.schedule(
  'reconcile-stuck-transcriptions',
  '*/5 * * * *',
  $$ select public.reconcile_stuck_transcriptions() $$
);
