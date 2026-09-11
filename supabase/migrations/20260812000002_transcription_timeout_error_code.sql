-- GOO-430 — stop using a user-facing sentence as a machine join key.
--
-- `reconcile_stuck_transcriptions` writes 'Transcription timed out. Please try again.'
-- into entries.analysis_error, and worker/src/db.ts matched that same sentence
-- byte-for-byte to decide whether a late-but-valid AssemblyAI webhook may still recover
-- the transcript. The sentence was therefore two things at once: copy a user reads on the
-- entry screen, and a join key across the SQL/TypeScript boundary.
--
-- Rewording it — exactly the edit someone makes without thinking about backend logic,
-- because it reads as a user-facing string — silently broke recovery. The worker's WHERE
-- clause would stop matching, late webhooks would discard their transcript, the entry
-- would stay failed forever, and nothing would log an error, because from the worker's
-- side there was simply no row to update. Both halves were individually tested; nothing
-- tested that they still agreed.
--
-- So the two roles get separated. `analysis_error_code` is the machine-readable half and
-- is what the worker matches on; `analysis_error` goes back to being only a sentence, free
-- to be reworded, localised or rewritten without consulting anyone.
--
-- Same root cause as GOO-425, GOO-428, GOO-429 and GOO-431: a fact spelled in two places
-- with the obligation to keep them in sync recorded only in prose. The others were fixed
-- by removing the second copy. Here the second copy cannot be removed — two systems
-- genuinely need to agree — so instead the thing they agree on stops being the thing a
-- human edits.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Nullable with no default and no backfill: at the time of writing no row carries the
-- timeout sentence (the AssemblyAI path ships dark behind EXPO_PUBLIC_CLOUD_TRANSCRIBE),
-- so there is nothing to migrate. A pre-existing timeout row would simply have a null code
-- and not be recoverable by a late webhook — the same outcome as today if the sentence had
-- been reworded, and strictly better than the alternative of matching on either.
alter table public.entries add column if not exists analysis_error_code text;

comment on column public.entries.analysis_error_code is
  'Machine-readable classification of analysis_error, for code that must branch on WHY an '
  'entry failed. analysis_error is the human sentence and must never be matched on: it is '
  'user-facing copy and may be reworded at any time (GOO-430). Currently only '
  '''transcription_timeout'', written by reconcile_stuck_transcriptions and consumed by the '
  'worker''s transcription webhook (worker/src/util.ts).';

comment on column public.entries.analysis_error is
  'Human-readable failure text shown to the user. NOT a join key — branch on '
  'analysis_error_code instead (GOO-430).';

-- ---------------------------------------------------------------------------
-- reconcile_stuck_transcriptions — same body as 20260724000009, plus the code.
--
-- pg_cron registration is untouched: CREATE OR REPLACE FUNCTION redefines the body in
-- place and the job's registered command still names the same function and signature.
create or replace function public.reconcile_stuck_transcriptions(p_timeout interval default interval '20 minutes')
returns integer
language sql
security definer
set search_path = public
as $$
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
  select count(*)::int from stuck;
$$;

revoke all on function public.reconcile_stuck_transcriptions(interval) from public, anon;

-- ---------------------------------------------------------------------------
-- reanalyze_entry — same body as 20260621000003, clearing the code with the sentence.
--
-- Every place that clears analysis_error must clear analysis_error_code with it, or the
-- pair goes out of step: an entry retried after a timeout would keep saying
-- 'transcription_timeout' while carrying no error at all, and if it later failed for an
-- unrelated reason it would still be wearing a code that means "a late AssemblyAI webhook
-- may overwrite this".
--
-- That is not reachable today — canCompleteTranscription also requires transcript is null
-- and a matching transcript_provider_id, and reanalyze only runs on an entry that already
-- has a transcript — but relying on a second guard to cover an inconsistent first one is
-- the same implicit coupling this ticket is about.
--
-- The two admit RPCs clear analysis_error on their re-admit branch and are NOT restated
-- here. An earlier revision of this comment said 20260812000001 (GOO-429, open in #118)
-- covers them. It does not, and cannot: that migration runs BEFORE this one, so the
-- analysis_error_code column does not exist yet when it executes. It restates both
-- functions, but their re-admit branches clear only analysis_error (0001 lines 207, 411).
--
-- So once both land, a re-admit leaves a stale analysis_error_code behind. Unreachable
-- today for the same reason as above — re-admit nulls transcript_provider_id, and
-- canCompleteTranscription requires a match — but this ticket exists precisely to stop
-- resting on a second guard, so it is a gap rather than a non-issue.
--
-- It is not fixable from this branch: restating the RPCs here would need 0001's bodies,
-- which live on #118, and copying the pre-GOO-429 bodies from 20260808000002 would revert
-- that work when this migration applies after it. Whichever of #118/#120 merges second
-- should add the restatement, with both the subject logic and
-- `analysis_error_code = null`. Tracked on GOO-430.
create or replace function public.reanalyze_entry(p_entry_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  update public.entries
    set status = 'received', analysis_error = null, analysis_error_code = null, updated_at = now()
    where id = p_entry_id and user_id = v_uid;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- Reset the job so the worker's claim (status not in ('done')) re-processes it.
  insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
    values (p_entry_id, v_uid, 'received', 'pending', 0, null)
  on conflict (entry_id) do update
    set stage = 'received', status = 'pending', attempt = 0, error = null, updated_at = now();

  perform pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', p_entry_id, 'user_id', v_uid));
end;
$$;

revoke all     on function public.reanalyze_entry(uuid) from public, anon;
grant  execute on function public.reanalyze_entry(uuid) to authenticated;
