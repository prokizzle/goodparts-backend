-- Phase 4 long-audio async transcription: a pre-enrichment "transcribing" state.
-- An audio-first entry is admitted before its transcript exists (the worker fills
-- it in from AssemblyAI via webhook), so transcript must be nullable and the entry
-- carries the Storage object path the worker will download + delete.
--
-- Bound the DDL locks taken below (squawk require-timeout-settings, which
-- migration-lint fails on), matching the idiom used across this repo's migrations
-- (e.g. 20260709000004_person_valence.sql). SET LOCAL scopes both to this
-- migration's transaction.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- New status. Appended (not ordered) — display order is controlled client-side by
-- ENTRY_STAGES, so the enum's physical order is irrelevant. IF NOT EXISTS makes the
-- migration idempotent under `supabase db reset`.
--
-- require-enum-value-ordering wants BEFORE/AFTER so the new value lands in a
-- meaningful sort position. entry_status is never ordered or compared relationally
-- anywhere (no ORDER BY status, no `status > ...`) — it is only ever tested for
-- equality, and the user-facing stage order lives client-side in ENTRY_STAGES.
-- Pinning a physical position here would buy nothing and would change the meaning of
-- a migration already applied locally.
-- squawk-ignore require-enum-value-ordering
alter type public.entry_status add value if not exists 'transcribing';

-- Transcript is not available at insert for an audio-first entry.
--
-- ban-drop-not-null flags exactly this statement, but the drop IS the feature: an
-- audio-first entry is admitted by submit_audio_entry in 'transcribing' with no
-- transcript at all, and the AssemblyAI completion webhook writes it minutes later.
-- The rule's real concern — clients that assume the column is non-null — is handled
-- on the reading side rather than suppressed: worker/src/db.ts EntryRow types
-- transcript as `string | null`, and both processEntry and processPostEnrichment
-- (worker/src/pipeline.ts) explicitly handle the null case instead of feeding it to
-- the enrichment stages.
-- squawk-ignore ban-drop-not-null
alter table public.entries alter column transcript drop not null;

-- The private Storage object key (entry-audio/{uid}/{jobId}.wav) the worker reads
-- then deletes. Null for text-submitted (short/on-device) entries.
alter table public.entries add column if not exists audio_path text;

-- The AssemblyAI transcript id for an in-flight async transcription. Written when
-- the worker submits, read by the completion webhook and the reconciliation sweep
-- to correlate a callback back to its entry. A dedicated column (rather than
-- overloading pipeline_jobs.stage, which the enrichment machinery owns).
alter table public.entries add column if not exists transcript_provider_id text;

-- Durable queue for the transcription stage, mirroring the other three queues.
select pgmq.create('transcription');
