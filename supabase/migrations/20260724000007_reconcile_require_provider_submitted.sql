-- Fix: reconcile_stuck_transcriptions (20260724000004) fails EVERY entry sitting in
-- 'transcribing' past the timeout, regardless of whether the worker has actually
-- submitted it to AssemblyAI yet. entries.transcript_provider_id is null from the
-- moment submit_audio_entry admits the entry (status = 'transcribing') until
-- processTranscription (worker/src/pipeline.ts) submits the audio and persists the
-- provider id in the SAME update that clears audio_path — see
-- 20260724000001_transcription_schema.sql for the column and pipeline.ts for the
-- write.
--
-- During a worker outage (or backlog) longer than p_timeout, entries can sit in
-- 'transcribing' with a still-null transcript_provider_id while their pgmq message
-- is simply waiting in q_transcription for a worker to pick it up — nothing has gone
-- wrong yet. The old WHERE clause treats those exactly like a genuinely stuck entry
-- (submitted to AssemblyAI, webhook never arrived) and fails them. When the worker
-- recovers, it processes the still-queued message anyway: downloads the (still
-- present) audio, pays AssemblyAI to transcribe it, deletes the Storage object — and
-- the eventual webhook is then rejected by handleTranscriptionWebhook's
-- `status <> 'transcribing'` guard, since the sweep already flipped the entry to
-- 'failed'. Net result of a mere backlog: the entry is permanently failed, the
-- user's audio is destroyed, AssemblyAI is billed, and the transcript it produced is
-- discarded — for an entry that was never actually stuck.
--
-- Fix: only an entry that has ALREADY been submitted to AssemblyAI (transcript_
-- provider_id is not null) can time out here. An entry still awaiting its first
-- worker pickup keeps waiting — either the worker eventually drains
-- q_transcription and submits it (transcript_provider_id becomes non-null, and if
-- IT then never gets a webhook, THIS sweep correctly catches it on a later tick), or
-- it becomes genuinely stuck and is caught once submitted. This does trade away the
-- sweep's ability to time out an entry whose message was somehow lost from
-- q_transcription entirely (no worker will ever pick it up, and
-- transcript_provider_id will never be set) — that failure mode has no user-facing
-- backstop after this change. It is accepted here as strictly better than the
-- status quo (mass false-failure on every worker outage): a lost-message entry is
-- presumed rare (pgmq does not silently drop messages in normal operation) versus a
-- worker outage/backlog, which is an expected, recoverable operational event this
-- feature must survive.
--
-- Race safety vs. the webhook is unchanged from 20260724000004: both the webhook's
-- completed and failed branches move entries.status off 'transcribing' as part of
-- the same write that would otherwise race this sweep (index.ts:161 and :196), so
-- `where status = 'transcribing'` remains race-safe on its own. The new
-- `transcript_provider_id is not null` conjunct only narrows which 'transcribing'
-- rows are eligible; it does not change or weaken that existing race argument.
--
-- Everything else is carried over verbatim from 20260724000004: the p_timeout
-- parameter and its default, the returned integer count, `security definer`,
-- `set search_path = public`, and the revoke. The cron.schedule registration itself
-- is untouched — CREATE OR REPLACE FUNCTION redefines the function body in place;
-- the pg_cron job still just calls `select public.reconcile_stuck_transcriptions()`
-- and needs no changes.
--
-- lock_timeout/statement_timeout (Squawk require-timeout-settings): the original
-- 20260724000004 migration omitted these before its CREATE OR REPLACE FUNCTION;
-- adding them here follows the convention used elsewhere in this repo for the same
-- rule (e.g. 20260709000002_expire_stale_insights.sql, 20260704000002_rename_part_retry.sql).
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
  )
  select count(*)::int from stuck;
$$;

revoke all on function public.reconcile_stuck_transcriptions(interval) from public, anon;
