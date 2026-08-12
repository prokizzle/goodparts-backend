-- reconcile_stuck_transcriptions: the pg_cron backstop for missed AssemblyAI webhooks
-- (be-task-7, pgTAP; extended by 20260724000007 to require transcript_provider_id).
-- Proves the sweep fails a genuinely stuck 'transcribing' entry past the timeout,
-- leaves a fresh 'transcribing' entry alone, never touches entries already past the
-- transcribing stage ('received' / 'enriched') regardless of age, LEAVES AN ENTRY
-- ALONE NO MATTER HOW OLD WHEN THE WORKER HAS NOT YET SUBMITTED IT TO ASSEMBLYAI
-- (transcript_provider_id still null — e.g. it is simply waiting in q_transcription
-- during a worker outage/backlog, not actually stuck), is safe to re-run (idempotent
-- — it does not re-count/re-fail what it already failed), honors a custom p_timeout,
-- and is not directly callable by client roles (authenticated / anon) — only the
-- cron job (running as the function owner) can invoke it. The cron.schedule
-- registration itself is verified separately via a direct psql spot-check against
-- cron.job (see be-task-7-report.md), since pgTAP assertions run inside a
-- rolled-back transaction and cron.job is cluster-shared state that a migration-time
-- `select cron.schedule(...)` already wrote outside of this test's transaction.
begin;
select plan(21);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('f1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'stuck-user@test.dev', now(), now());

-- Five entries covering the decision matrix: (status, age, transcript_provider_id) x
-- whether the sweep should touch it. Inserted directly (as the privileged
-- migration/test role) with a backdated updated_at — INSERT does not fire the
-- `entries_updated_at` BEFORE UPDATE trigger, so the explicit value sticks.
insert into public.entries (id, user_id, transcript, status, updated_at, transcript_provider_id) values
  -- Genuinely stuck: submitted to AssemblyAI, 'transcribing' for 25 minutes, well
  -- past the 20-minute default, webhook never arrived.
  ('a0000000-0000-0000-0000-00000000000a', 'f1111111-1111-1111-1111-111111111111',
   null, 'transcribing', now() - interval '25 minutes', 't_submitted_a'),
  -- Still in flight: submitted, 'transcribing' for only 2 minutes — the worker/webhook
  -- still has time; the sweep must not fail this out from under them.
  ('a0000000-0000-0000-0000-00000000000b', 'f1111111-1111-1111-1111-111111111111',
   null, 'transcribing', now() - interval '2 minutes', 't_submitted_b'),
  -- The webhook already completed this one 25 minutes ago (status moved off
  -- 'transcribing') — must be left alone no matter how old.
  ('a0000000-0000-0000-0000-00000000000c', 'f1111111-1111-1111-1111-111111111111',
   'the transcript', 'received', now() - interval '25 minutes', null),
  -- Long enriched — must also be left alone.
  ('a0000000-0000-0000-0000-00000000000d', 'f1111111-1111-1111-1111-111111111111',
   'the transcript', 'enriched', now() - interval '25 minutes', null),
  -- Worker outage / backlog, NOT a genuine stuck-in-flight entry: admitted 25 minutes
  -- ago (well past the default timeout) but the worker has never picked up its
  -- q_transcription message, so transcript_provider_id is still null. Must be left
  -- alone at ANY timeout — failing this one is exactly the defect this migration
  -- fixes (the old sweep would fail it, and the worker would later download, submit,
  -- and delete audio for an entry already marked failed, discarding the transcript).
  ('a0000000-0000-0000-0000-00000000000e', 'f1111111-1111-1111-1111-111111111111',
   null, 'transcribing', now() - interval '25 minutes', null);

-- Job rows as processTranscription leaves them once it has claimed the work: 'running'.
-- 20260724000009 makes the sweep fail these alongside the entry. Only the two
-- in-flight entries have one; the completed/enriched ones are past this stage.
insert into public.pipeline_jobs (entry_id, user_id, stage, status) values
  ('a0000000-0000-0000-0000-00000000000a', 'f1111111-1111-1111-1111-111111111111',
   'transcribing', 'running'),
  ('a0000000-0000-0000-0000-00000000000b', 'f1111111-1111-1111-1111-111111111111',
   'transcribing', 'running');

-- ---------------------------------------------------------------------------
-- First sweep (default 20-minute timeout): only the genuinely stuck entry is failed.
-- ---------------------------------------------------------------------------
select is(
  (select public.reconcile_stuck_transcriptions()),
  1,
  'the sweep fails exactly one entry (the one stuck past the default 20-minute timeout)'
);

select is(
  (select status::text from public.entries where id = 'a0000000-0000-0000-0000-00000000000a'),
  'failed',
  'the stuck entry is moved to failed'
);
select is(
  (select analysis_error from public.entries where id = 'a0000000-0000-0000-0000-00000000000a'),
  'Transcription timed out. Please try again.',
  'the stuck entry gets a user-facing timeout message'
);

-- GOO-430. The code is the half the worker matches on, and the ONLY half it may match
-- on: worker/src/util.ts keys recovery of a late AssemblyAI webhook off
-- analysis_error_code, so if this assertion fails, late-but-valid transcripts are being
-- discarded and nothing logs it — the worker simply finds no row to update. The sentence
-- asserted above is user-facing copy and may be reworded freely; this value may not.
select is(
  (select analysis_error_code from public.entries where id = 'a0000000-0000-0000-0000-00000000000a'),
  'transcription_timeout',
  'the stuck entry is tagged with the machine code the worker recovers on'
);

-- 20260724000009: the entry and its job row must reach a terminal state TOGETHER.
-- Leaving the job 'running' behind a failed entry breaks job observability, and
-- because claimJob keys off pipeline_jobs.status it would also leave a redelivered
-- message claimable — letting the worker resume an entry already declared failed.
select is(
  (select status from public.pipeline_jobs where entry_id = 'a0000000-0000-0000-0000-00000000000a'),
  'failed',
  'the stuck entry''s pipeline job is failed alongside it, not left running'
);
select is(
  (select status from public.pipeline_jobs where entry_id = 'a0000000-0000-0000-0000-00000000000b'),
  'running',
  'the still-in-flight entry''s pipeline job is untouched — the sweep only fails what it timed out'
);

select is(
  (select status::text from public.entries where id = 'a0000000-0000-0000-0000-00000000000b'),
  'transcribing',
  'a fresh (2-minute-old) transcribing entry is left alone'
);
select is(
  (select analysis_error from public.entries where id = 'a0000000-0000-0000-0000-00000000000b'),
  null,
  'the fresh entry gets no analysis_error'
);

select is(
  (select status::text from public.entries where id = 'a0000000-0000-0000-0000-00000000000c'),
  'received',
  'an entry the webhook already completed (status moved off transcribing) is not touched, however old'
);
select is(
  (select status::text from public.entries where id = 'a0000000-0000-0000-0000-00000000000d'),
  'enriched',
  'a fully enriched entry is not touched'
);

select is(
  (select status::text from public.entries where id = 'a0000000-0000-0000-0000-00000000000e'),
  'transcribing',
  'a 25-minute-old transcribing entry the worker has not yet submitted (transcript_provider_id null) is NOT failed'
);
select is(
  (select analysis_error from public.entries where id = 'a0000000-0000-0000-0000-00000000000e'),
  null,
  'the not-yet-submitted entry gets no analysis_error'
);

-- ---------------------------------------------------------------------------
-- Idempotency: re-running immediately with the same default timeout must not
-- re-count/re-touch the entry it already failed, and must still leave the fresh one
-- (still only ~2 minutes old) alone.
-- ---------------------------------------------------------------------------
select is(
  (select public.reconcile_stuck_transcriptions()),
  0,
  'an immediate re-run fails zero entries (already-failed entry is not status=transcribing anymore; the fresh one is still under timeout)'
);

-- ---------------------------------------------------------------------------
-- Custom p_timeout: tightening the timeout to 1 minute now catches the previously
-- "fresh" (2-minute-old) entry, proving the parameter is honored rather than the
-- 20-minute default being hardcoded into the WHERE clause.
-- ---------------------------------------------------------------------------
select is(
  (select public.reconcile_stuck_transcriptions(interval '1 minute')),
  1,
  'a tighter custom timeout catches the previously-fresh entry'
);
select is(
  (select status::text from public.entries where id = 'a0000000-0000-0000-0000-00000000000b'),
  'failed',
  'the previously-fresh entry is now failed under the tighter custom timeout'
);
select is(
  (select status::text from public.entries where id = 'a0000000-0000-0000-0000-00000000000e'),
  'transcribing',
  'even a 1-minute custom timeout never fails the not-yet-submitted entry (transcript_provider_id null)'
);

-- ---------------------------------------------------------------------------
-- Only the function owner (the cron job's role) may execute this — it is not a
-- client-facing RPC. Mirrors the anon/authenticated execute-grant guard pattern used
-- for other internal-only maintenance functions in this repo.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"f1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$ select public.reconcile_stuck_transcriptions() $$,
  '42501', null,
  'authenticated cannot execute reconcile_stuck_transcriptions directly (admin-only, cron-invoked)'
);

set local role anon;
reset "request.jwt.claims";
select throws_ok(
  $$ select public.reconcile_stuck_transcriptions() $$,
  '42501', null,
  'anon cannot execute reconcile_stuck_transcriptions directly'
);

-- ---------------------------------------------------------------------------
-- GOO-430: the code is cleared with the sentence, not left behind.
--
-- Every site that clears analysis_error must clear analysis_error_code too, or a retried
-- entry keeps claiming 'transcription_timeout' while carrying no error — and if it later
-- failed for an unrelated reason it would still wear a code meaning "a late AssemblyAI
-- webhook may overwrite this". Entry ...000a was failed by the sweep at the top of this
-- file, so reanalysing it is the exact round trip.
-- ---------------------------------------------------------------------------
-- Back to postgres first: the assertions above leave the session as anon.
set local role postgres;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"f1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.reanalyze_entry('a0000000-0000-0000-0000-00000000000a') $$,
  'the owner can reanalyse the entry the sweep failed'
);

set local role postgres;
select is(
  (select analysis_error_code from public.entries where id = 'a0000000-0000-0000-0000-00000000000a'),
  null,
  'reanalyse clears the timeout code, so the pair never goes out of step'
);
select is(
  (select analysis_error from public.entries where id = 'a0000000-0000-0000-0000-00000000000a'),
  null,
  'and clears the sentence alongside it'
);

select * from finish();
rollback;
