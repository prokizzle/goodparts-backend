-- The two recovery sweeps cap their requeues and fail the take (GOO-769).
--
-- recover_unsubmitted_transcriptions and reconcile_abandoned_pipeline_jobs used to requeue a
-- stalled take on every pass with no limit, so a take whose step failed the same way every time
-- looped for ever: never 'failed', no Retry card, and (since GOO-767) one of the five free-trial
-- places held for as long as it looped. 20260926000014 counts requeues per admission in
-- pipeline_jobs.recoveries. The fourth stall fails the entry and its job together, with a
-- sentence and code the app shows on the failed card; leaving 'done' or 'failed' resets the
-- count. Try again (reanalyze_entry) sends a take that was never transcribed, and whose
-- recording is still held, back to transcription rather than to entry_pipeline. The pipeline
-- sweep requeues, rather than fails, a job still at the transcribing stage: a transcribed take
-- waiting for its first entry_pipeline claim.
--
-- A WORKER CYCLE WITHOUT A WORKER. pg_temp.claim_and_stall does what one pass of the real loop
-- leaves behind: claimJob (status 'running', attempt + 1), then no write until the sweep's
-- timeout has passed. The heartbeat is aged past pipeline_jobs_updated_at, which rewrites
-- updated_at to now() on every UPDATE -- the property the sweeps rely on -- so the test reaches
-- around it rather than pretending a writer could forge an old heartbeat. The other two triggers
-- (the generation advance and the recoveries reset) stay on throughout.
--
-- Locked accounts are simulated with the seam recover_reads_gate_under_lock_test.sql uses: one
-- session cannot contend with itself for an advisory lock, so try_lock_account_for_write is
-- replaced, for the rest of this transaction, with one that refuses named accounts. It goes last.
begin;
select plan(62);

create function pg_temp.claim_and_stall(p_entry uuid, p_age interval) returns void
language plpgsql as $$
begin
  update public.pipeline_jobs
     set status = 'running', attempt = attempt + 1
   where entry_id = p_entry;
  alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
  update public.pipeline_jobs set updated_at = now() - p_age where entry_id = p_entry;
  alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
end;
$$;

create function pg_temp.job(p_entry uuid)
returns table (status text, attempt integer, recoveries integer, error text)
language sql as $$
  select status, attempt, recoveries, error from public.pipeline_jobs where entry_id = p_entry;
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select ('76900000-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'goo769-' || n || '@test.dev', now(), now()
  from generate_series(1, 11) n;

-- -01 is a never-subscribed account with four charged takes, so the looping take is its fifth.
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('76900000-0000-0000-0000-000000000001', null, 4)
on conflict (user_id) do update
  set subscription_status = excluded.subscription_status,
      trial_entries_used  = excluded.trial_entries_used;

-- -01: an audio take whose upload throws every time. -02: a text take whose worker dies every
-- time. Both as the admit RPCs leave them: job 'pending' at attempt 0.
insert into public.entries (id, user_id, status, transcript, audio_path, audio_object_key)
values
  ('76900000-0000-0000-0000-00000000e011', '76900000-0000-0000-0000-000000000001', 'transcribing',
   null, '76900000-0000-0000-0000-000000000001/gone.wav', '76900000-0000-0000-0000-000000000001/gone.wav'),
  ('76900000-0000-0000-0000-00000000e021', '76900000-0000-0000-0000-000000000002', 'received',
   'a take whose worker dies in every run', null, null);
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values
  ('76900000-0000-0000-0000-00000000e011', '76900000-0000-0000-0000-000000000001', 'transcribing', 'pending', 0),
  ('76900000-0000-0000-0000-00000000e021', '76900000-0000-0000-0000-000000000002', 'received', 'pending', 0);

-- ---------------------------------------------------------------------------
-- 1. recover_unsubmitted_transcriptions: three requeues, then the take is failed.
-- ---------------------------------------------------------------------------
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e011', interval '60 minutes');
select is(public.recover_unsubmitted_transcriptions(), 1, 'transcription stall 1 is requeued');
select is((select recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e011')), 1,
  'and counted');

-- The trial place is held while it loops: the fifth take counts, so a sixth is refused.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76900000-0000-0000-0000-000000000001","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('another take while the fifth is still looping', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'while the take loops it holds a trial place');
reset role;

select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e011', interval '60 minutes');
select is(public.recover_unsubmitted_transcriptions(), 1, 'transcription stall 2 is requeued');
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e011', interval '60 minutes');
select is(public.recover_unsubmitted_transcriptions(), 1, 'transcription stall 3 is requeued');
select results_eq(
  $$ select status, recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e011') $$,
  $$ values ('pending'::text, 3) $$,
  'three requeues leave the job pending at the cap');
select is(
  (select status::text from public.entries where id = '76900000-0000-0000-0000-00000000e011'),
  'transcribing', 'and the entry still transcribing');

-- The fourth stall. Three claims and three resets took attempt to 6; the fourth claim takes it to 7.
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e011', interval '60 minutes');
select is((select attempt from pg_temp.job('76900000-0000-0000-0000-00000000e011')), 7,
  'the fourth claim holds attempt 7');
select is(public.recover_unsubmitted_transcriptions(), 0, 'transcription stall 4 is not requeued');
select results_eq(
  $$ select status::text, analysis_error, analysis_error_code
       from public.entries where id = '76900000-0000-0000-0000-00000000e011' $$,
  $$ values ('failed'::text, 'Transcription failed repeatedly. Please try again.'::text,
             'transcription_retries_exhausted'::text) $$,
  'the entry is failed with the sentence the app shows and its code');
select results_eq(
  $$ select status, attempt, recoveries, error from pg_temp.job('76900000-0000-0000-0000-00000000e011') $$,
  $$ values ('failed'::text, 8, 3, 'transcription never submitted after 3 recoveries'::text) $$,
  'the job is failed with it, its generation advanced past the dead run''s');
select is(
  (select count(*)::int from pgmq.q_transcription
    where message->>'entry_id' = '76900000-0000-0000-0000-00000000e011'),
  3, 'no message is sent for the fourth stall');
select isnt(
  (select audio_path from public.entries where id = '76900000-0000-0000-0000-00000000e011'),
  null, 'the upload path is kept for a re-admit');

-- A run still uploading when the cap landed cannot record its submission: this is
-- recordTranscriptionSubmission (worker/src/db.ts) at the generation that run claimed.
with late as (
  update public.entries e
     set audio_path = null, transcript_provider_id = 'late-transcript'
    from public.pipeline_jobs j
   where e.id = '76900000-0000-0000-0000-00000000e011'
     and j.entry_id = e.id
     and e.audio_path = '76900000-0000-0000-0000-000000000001/gone.wav'
     and j.attempt = 7
  returning e.id
)
select is((select count(*)::int from late), 0,
  'a slow upload that finishes after the cap cannot clear the path or install its provider id');

-- The trial place is released: the take is 'failed', so it is not counted.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76900000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a fifth take once the looping one has failed', null, null, null) $$,
  'once failed, the take no longer holds a trial place');
reset role;

-- ---------------------------------------------------------------------------
-- 2. reconcile_abandoned_pipeline_jobs: three requeues, then the run is failed.
-- ---------------------------------------------------------------------------
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e021', interval '30 minutes');
select is(public.reconcile_abandoned_pipeline_jobs(), 1, 'pipeline stall 1 is requeued');
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e021', interval '30 minutes');
select is(public.reconcile_abandoned_pipeline_jobs(), 1, 'pipeline stall 2 is requeued');
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e021', interval '30 minutes');
select is(public.reconcile_abandoned_pipeline_jobs(), 1, 'pipeline stall 3 is requeued');
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e021', interval '30 minutes');
update public.entries set status = 'analyzing' where id = '76900000-0000-0000-0000-00000000e021';
select is(public.reconcile_abandoned_pipeline_jobs(), 0, 'pipeline stall 4 is not requeued');
select results_eq(
  $$ select status::text, analysis_error, analysis_error_code
       from public.entries where id = '76900000-0000-0000-0000-00000000e021' $$,
  $$ values ('failed'::text, 'Analysis failed repeatedly. Please try again.'::text,
             'pipeline_retries_exhausted'::text) $$,
  'the entry is failed with the sentence the app shows and its code');
select results_eq(
  $$ select status, attempt, recoveries, error from pg_temp.job('76900000-0000-0000-0000-00000000e021') $$,
  $$ values ('failed'::text, 8, 3, 'pipeline run abandoned after 3 recoveries'::text) $$,
  'the job is failed with it, its generation advanced past the dead run''s');
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = '76900000-0000-0000-0000-00000000e021'),
  3, 'no message is sent for the fourth stall');

-- ---------------------------------------------------------------------------
-- 3. Retry after the cap re-admits the take and the count starts again.
-- ---------------------------------------------------------------------------
-- The app's Try again is reanalyze_entry.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76900000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.reanalyze_entry('76900000-0000-0000-0000-00000000e021') $$,
  'Retry on the capped pipeline take is accepted');
reset role;
select results_eq(
  $$ select status, attempt, recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e021') $$,
  $$ values ('pending'::text, 9, 0) $$,
  'Retry puts the job back to pending at a new generation with the count at 0');
select results_eq(
  $$ select status::text, analysis_error, analysis_error_code
       from public.entries where id = '76900000-0000-0000-0000-00000000e021' $$,
  $$ values ('received'::text, null::text, null::text) $$,
  'and clears the sentence and the code together');
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e021', interval '30 minutes');
select is(public.reconcile_abandoned_pipeline_jobs(), 1,
  'the next stall after a Retry is requeued, not failed');
select results_eq(
  $$ select status, recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e021') $$,
  $$ values ('pending'::text, 1) $$,
  'and counted from 0');

-- The audio re-admit (submit_audio_entry on the same path) returns the take to transcription.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76900000-0000-0000-0000-000000000001","role":"authenticated"}';
select is(
  public.submit_audio_entry('76900000-0000-0000-0000-000000000001/gone.wav', 60),
  '76900000-0000-0000-0000-00000000e011'::uuid,
  'the audio re-admit of the capped take returns the same entry');
reset role;
select results_eq(
  $$ select status, recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e011') $$,
  $$ values ('pending'::text, 0) $$,
  'with the job pending and the count at 0');
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e011', interval '60 minutes');
select is(public.recover_unsubmitted_transcriptions(), 1,
  'the next transcription stall after the re-admit is requeued, not failed');
select is((select recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e011')), 1,
  'and counted from 0');

-- Try again on a take the TRANSCRIPTION sweep failed. It has no transcript and its audio is
-- still in Storage, so entry_pipeline could only fail it again ("transcript missing"):
-- reanalyze_entry sends it back to transcription instead.
insert into public.entries (id, user_id, status, transcript, audio_path, audio_object_key)
values ('76900000-0000-0000-0000-00000000e031', '76900000-0000-0000-0000-000000000003', 'transcribing',
        null, '76900000-0000-0000-0000-000000000003/take.wav', '76900000-0000-0000-0000-000000000003/take.wav');
-- GOO-1040: reanalyze_entry reads that it is (a removed recording starts at entry_pipeline).
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '76900000-0000-0000-0000-000000000003/take.wav', '76900000-0000-0000-0000-000000000003');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, recoveries)
values ('76900000-0000-0000-0000-00000000e031', '76900000-0000-0000-0000-000000000003', 'transcribing', 'running', 7, 3);
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
 where entry_id = '76900000-0000-0000-0000-00000000e031';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.recover_unsubmitted_transcriptions(), 0, 'a third account''s take at the cap is not requeued');
select is(
  (select analysis_error_code from public.entries where id = '76900000-0000-0000-0000-00000000e031'),
  'transcription_retries_exhausted', 'but failed');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76900000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok(
  $$ select public.reanalyze_entry('76900000-0000-0000-0000-00000000e031') $$,
  'Retry on the capped transcription is accepted');
reset role;
select results_eq(
  $$ select status::text, transcript, audio_path, transcript_provider_id, analysis_error, analysis_error_code
       from public.entries where id = '76900000-0000-0000-0000-00000000e031' $$,
  $$ values ('transcribing'::text, null::text, '76900000-0000-0000-0000-000000000003/take.wav'::text,
             null::text, null::text, null::text) $$,
  'Retry puts the untranscribed take back to transcribing, audio kept, sentence and code cleared');
select results_eq(
  $$ select j.status, j.stage, j.attempt, j.recoveries from public.pipeline_jobs j
      where j.entry_id = '76900000-0000-0000-0000-00000000e031' $$,
  $$ values ('pending'::text, 'transcribing'::text, 9, 0) $$,
  'with its job pending at the transcribing stage, a new generation and the count at 0');
select results_eq(
  $$ select (message->>'generation')::int from pgmq.q_transcription
      where message->>'entry_id' = '76900000-0000-0000-0000-00000000e031' $$,
  $$ values (9) $$,
  'and one transcription message naming that generation');
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = '76900000-0000-0000-0000-00000000e031'),
  0, 'and nothing on entry_pipeline, which would fail it for want of a transcript');
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e031', interval '60 minutes');
select is(public.recover_unsubmitted_transcriptions(), 1,
  'the next transcription stall after that Retry is requeued, not failed');
select is((select recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e031')), 1,
  'and counted from 0');

-- Only a take whose recording is still held goes back to transcription. One that AssemblyAI
-- already has (audio_path cleared, provider id kept, then timed out) and one whose upload was
-- found missing ("audio missing": no path, no provider id) have nothing to upload, and Retry
-- sends them through entry_pipeline exactly as before.
insert into public.entries (id, user_id, status, transcript, audio_path, transcript_provider_id,
                            analysis_error, analysis_error_code)
values ('76900000-0000-0000-0000-00000000e032', '76900000-0000-0000-0000-000000000003', 'failed',
        null, null, 'tid-769-timed-out', 'Transcription timed out. Please try again.',
        'transcription_timeout'),
       ('76900000-0000-0000-0000-00000000e033', '76900000-0000-0000-0000-000000000003', 'failed',
        null, null, null,
        'We couldn''t find the recording for this entry, so it couldn''t be analysed.',
        'audio_missing');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('76900000-0000-0000-0000-00000000e032', '76900000-0000-0000-0000-000000000003', 'transcribing', 'failed', 3),
       ('76900000-0000-0000-0000-00000000e033', '76900000-0000-0000-0000-000000000003', 'transcribing', 'failed', 3);
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76900000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok(
  $$ select public.reanalyze_entry('76900000-0000-0000-0000-00000000e032') $$,
  'Retry on a take AssemblyAI already holds is accepted');
select lives_ok(
  $$ select public.reanalyze_entry('76900000-0000-0000-0000-00000000e033') $$,
  'Retry on a take whose upload was missing is accepted');
reset role;
select results_eq(
  $$ select e.id, e.status::text, j.stage,
            (select count(*)::int from pgmq.q_entry_pipeline
              where message->>'entry_id' = e.id::text),
            (select count(*)::int from pgmq.q_transcription
              where message->>'entry_id' = e.id::text)
       from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
      where e.id in ('76900000-0000-0000-0000-00000000e032', '76900000-0000-0000-0000-00000000e033')
      order by e.id $$,
  $$ values ('76900000-0000-0000-0000-00000000e032'::uuid, 'received'::text, 'received'::text, 1, 0),
            ('76900000-0000-0000-0000-00000000e033'::uuid, 'received'::text, 'received'::text, 1, 0) $$,
  'and both go to entry_pipeline, not transcription, as before');

-- Leaving 'done' resets the count as well: a re-analysis of a finished take is a new admission.
insert into public.entries (id, user_id, status, transcript)
values ('76900000-0000-0000-0000-00000000e062', '76900000-0000-0000-0000-000000000006', 'enriched',
        'a finished take that once needed three recoveries');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, recoveries)
values ('76900000-0000-0000-0000-00000000e062', '76900000-0000-0000-0000-000000000006', 'suggest_prompts', 'done', 5, 3);
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76900000-0000-0000-0000-000000000006","role":"authenticated"}';
select lives_ok(
  $$ select public.reanalyze_entry('76900000-0000-0000-0000-00000000e062') $$,
  'a re-analysis of a done take is accepted');
reset role;
select results_eq(
  $$ select status, attempt, recoveries from pg_temp.job('76900000-0000-0000-0000-00000000e062') $$,
  $$ values ('pending'::text, 6, 0) $$,
  'and leaving done puts the count back to 0');
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = '76900000-0000-0000-0000-00000000e062'),
  1, 'a take that has its transcript is still re-analysed through entry_pipeline');

-- ---------------------------------------------------------------------------
-- 4. A take that is progressing is not failed, however many recoveries it has used.
--    Each account also has a stalled take, so the pass does lock it: what spares the
--    progressing take is the cap statement's own predicate, not the discovery loop.
-- ---------------------------------------------------------------------------
insert into public.entries (id, user_id, status, transcript, audio_path, transcript_provider_id)
values
  -- -04: a pipeline run at the cap whose stage writes keep the heartbeat fresh, and a run one
  -- stall short of the cap.
  ('76900000-0000-0000-0000-00000000e041', '76900000-0000-0000-0000-000000000004', 'mapping',
   'a slow run that is still writing its stages', null, null),
  ('76900000-0000-0000-0000-00000000e042', '76900000-0000-0000-0000-000000000004', 'analyzing',
   'a run one stall short of the cap', null, null),
  -- -05: an upload at the cap, stamped by its reservation less than 45 minutes ago; a take at
  -- the cap that reached AssemblyAI and awaits its webhook; and a take one stall short.
  ('76900000-0000-0000-0000-00000000e051', '76900000-0000-0000-0000-000000000005', 'transcribing',
   null, '76900000-0000-0000-0000-000000000005/slow.wav', null),
  ('76900000-0000-0000-0000-00000000e052', '76900000-0000-0000-0000-000000000005', 'transcribing',
   null, null, 'tid-769-submitted'),
  ('76900000-0000-0000-0000-00000000e053', '76900000-0000-0000-0000-000000000005', 'transcribing',
   null, '76900000-0000-0000-0000-000000000005/short.wav', null);
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, recoveries)
values
  ('76900000-0000-0000-0000-00000000e041', '76900000-0000-0000-0000-000000000004', 'map_relationships', 'running', 7, 3),
  ('76900000-0000-0000-0000-00000000e042', '76900000-0000-0000-0000-000000000004', 'analyze', 'running', 5, 2),
  ('76900000-0000-0000-0000-00000000e051', '76900000-0000-0000-0000-000000000005', 'transcribing', 'running', 7, 3),
  ('76900000-0000-0000-0000-00000000e052', '76900000-0000-0000-0000-000000000005', 'transcribing', 'running', 7, 3),
  ('76900000-0000-0000-0000-00000000e053', '76900000-0000-0000-0000-000000000005', 'transcribing', 'running', 5, 2);
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '30 minutes'
 where entry_id = '76900000-0000-0000-0000-00000000e042';
update public.pipeline_jobs set updated_at = now() - interval '20 minutes'
 where entry_id = '76900000-0000-0000-0000-00000000e051';
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
 where entry_id in ('76900000-0000-0000-0000-00000000e052', '76900000-0000-0000-0000-00000000e053');
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;

select is(public.reconcile_abandoned_pipeline_jobs(), 1, 'one pipeline run is requeued');
select results_eq(
  $$ select e.id, e.status::text, j.status, j.recoveries from public.entries e
       join public.pipeline_jobs j on j.entry_id = e.id
      where e.user_id = '76900000-0000-0000-0000-000000000004'
      order by e.id $$,
  $$ values ('76900000-0000-0000-0000-00000000e041'::uuid, 'mapping'::text, 'running'::text, 3),
            ('76900000-0000-0000-0000-00000000e042'::uuid, 'analyzing'::text, 'pending'::text, 3) $$,
  'a run at the cap with a fresh heartbeat is left running; one short of the cap is requeued');
select is(public.recover_unsubmitted_transcriptions(), 1, 'one transcription is requeued');
select results_eq(
  $$ select e.id, e.status::text, j.status, j.recoveries from public.entries e
       join public.pipeline_jobs j on j.entry_id = e.id
      where e.user_id = '76900000-0000-0000-0000-000000000005'
      order by e.id $$,
  $$ values ('76900000-0000-0000-0000-00000000e051'::uuid, 'transcribing'::text, 'running'::text, 3),
            ('76900000-0000-0000-0000-00000000e052'::uuid, 'transcribing'::text, 'running'::text, 3),
            ('76900000-0000-0000-0000-00000000e053'::uuid, 'transcribing'::text, 'pending'::text, 3) $$,
  'an upload inside its 45 minutes and a take that reached AssemblyAI are not failed at the cap');

-- A take whose transcription has just completed, after three transcription stalls, and that is
-- waiting for its first entry_pipeline claim. completeTranscription leaves the job 'running' at
-- the transcribing stage with the heartbeat the reservation wrote before the upload, so an
-- upload and transcription longer than the pipeline sweep's 15 minutes make it look stalled.
-- No pipeline stage has run, so this finding is requeued rather than counted against the cap.
insert into public.entries (id, user_id, status, transcript, audio_path)
values ('76900000-0000-0000-0000-00000000e061', '76900000-0000-0000-0000-000000000006', 'received',
        'words that took a long time to transcribe', null);
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, recoveries)
values ('76900000-0000-0000-0000-00000000e061', '76900000-0000-0000-0000-000000000006', 'transcribing', 'running', 7, 3);
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '20 minutes'
 where entry_id = '76900000-0000-0000-0000-00000000e061';
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
select is(public.reconcile_abandoned_pipeline_jobs(), 1,
  'a transcribed take waiting for its first pipeline claim is requeued at the cap');
select results_eq(
  $$ select e.status::text, e.analysis_error_code, j.status, j.stage, j.attempt, j.recoveries
       from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
      where e.id = '76900000-0000-0000-0000-00000000e061' $$,
  $$ values ('received'::text, null::text, 'pending'::text, 'received'::text, 8, 4) $$,
  'not failed: pending at the received stage, a new generation, the requeue counted');
-- The requeue moved the stage off 'transcribing', so the exemption is spent: a real stall of
-- the pipeline run it starts is failed.
select pg_temp.claim_and_stall('76900000-0000-0000-0000-00000000e061', interval '30 minutes');
select is(public.reconcile_abandoned_pipeline_jobs(), 0, 'the next stall of that take is not requeued');
select results_eq(
  $$ select e.status::text, e.analysis_error_code, j.status
       from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
      where e.id = '76900000-0000-0000-0000-00000000e061' $$,
  $$ values ('failed'::text, 'pipeline_retries_exhausted'::text, 'failed'::text) $$,
  'it is failed');

-- ---------------------------------------------------------------------------
-- 5. Withdrawn and locked accounts are left alone, as before.
-- ---------------------------------------------------------------------------
insert into public.entries (id, user_id, status, transcript, audio_path, transcript_provider_id)
values
  ('76900000-0000-0000-0000-00000000e071', '76900000-0000-0000-0000-000000000007', 'transcribing',
   null, '76900000-0000-0000-0000-000000000007/take.wav', null),
  ('76900000-0000-0000-0000-00000000e072', '76900000-0000-0000-0000-000000000007', 'analyzing',
   'a withdrawn account''s run at the cap', null, null),
  ('76900000-0000-0000-0000-00000000e081', '76900000-0000-0000-0000-000000000008', 'transcribing',
   null, '76900000-0000-0000-0000-000000000008/take.wav', null),
  ('76900000-0000-0000-0000-00000000e082', '76900000-0000-0000-0000-000000000008', 'analyzing',
   'a locked account''s run at the cap', null, null),
  ('76900000-0000-0000-0000-00000000e091', '76900000-0000-0000-0000-000000000009', 'transcribing',
   null, '76900000-0000-0000-0000-000000000009/take.wav', null),
  ('76900000-0000-0000-0000-00000000e092', '76900000-0000-0000-0000-000000000009', 'analyzing',
   'a free account''s run at the cap', null, null),
  -- -10 and -11 withdraw while the pass is taking its locks: -10 has only a transcription, so
  -- only the first sweep locks it, and -11 only a pipeline run, so only the second does.
  ('76900000-0000-0000-0000-00000000e101', '76900000-0000-0000-0000-000000000010', 'transcribing',
   null, '76900000-0000-0000-0000-000000000010/take.wav', null),
  ('76900000-0000-0000-0000-00000000e111', '76900000-0000-0000-0000-000000000011', 'analyzing',
   'a run at the cap whose account withdraws mid-pass', null, null);
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, recoveries)
select id, user_id, case when status = 'transcribing' then 'transcribing' else 'analyze' end,
       'running', 7, 3
  from public.entries
 where id in ('76900000-0000-0000-0000-00000000e071', '76900000-0000-0000-0000-00000000e072',
              '76900000-0000-0000-0000-00000000e081', '76900000-0000-0000-0000-00000000e082',
              '76900000-0000-0000-0000-00000000e091', '76900000-0000-0000-0000-00000000e092',
              '76900000-0000-0000-0000-00000000e101', '76900000-0000-0000-0000-00000000e111');
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
 where user_id in ('76900000-0000-0000-0000-000000000007', '76900000-0000-0000-0000-000000000008',
                   '76900000-0000-0000-0000-000000000009', '76900000-0000-0000-0000-000000000010',
                   '76900000-0000-0000-0000-000000000011');
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;
insert into public.processing_withdrawals (user_id, scope, requested_by)
values ('76900000-0000-0000-0000-000000000007', 'collection', 'operator');

-- -08: another writer (a claim, a submit, the confirming pass) holds this account's lock.
-- -10 and -11: withdraw while the pass is acquiring its locks, after the discovery snapshot and
-- before the statement that decides. Only the gate read in that statement can see it.
create or replace function public.try_lock_account_for_write(p_uid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $seam$
begin
  if p_uid = '76900000-0000-0000-0000-000000000008' then
    return false;
  end if;
  if not pg_try_advisory_xact_lock(hashtext('goodparts.account_write'), hashtext(p_uid::text)) then
    return false;
  end if;
  if p_uid in ('76900000-0000-0000-0000-000000000010', '76900000-0000-0000-0000-000000000011') then
    insert into public.processing_withdrawals (user_id, scope, requested_by)
    values (p_uid, 'collection', 'operator')
    on conflict do nothing;
  end if;
  return true;
end;
$seam$;

select is(public.recover_unsubmitted_transcriptions(), 0, 'the transcription pass requeues nothing');
select is(public.reconcile_abandoned_pipeline_jobs(), 0, 'the pipeline pass requeues nothing');
select results_eq(
  $$ select e.id, e.status::text, j.status from public.entries e
       join public.pipeline_jobs j on j.entry_id = e.id
      where e.user_id in ('76900000-0000-0000-0000-000000000007', '76900000-0000-0000-0000-000000000008')
      order by e.id $$,
  $$ values ('76900000-0000-0000-0000-00000000e071'::uuid, 'transcribing'::text, 'running'::text),
            ('76900000-0000-0000-0000-00000000e072'::uuid, 'analyzing'::text, 'running'::text),
            ('76900000-0000-0000-0000-00000000e081'::uuid, 'transcribing'::text, 'running'::text),
            ('76900000-0000-0000-0000-00000000e082'::uuid, 'analyzing'::text, 'running'::text) $$,
  'a withdrawn account and a locked account are neither failed nor requeued at the cap');
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory' and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid in (hashtext('76900000-0000-0000-0000-000000000007')::oid,
                    hashtext('76900000-0000-0000-0000-000000000008')::oid)),
  0, 'and neither sweep holds either account''s lock');
select results_eq(
  $$ select e.id, e.status::text, j.status from public.entries e
       join public.pipeline_jobs j on j.entry_id = e.id
      where e.user_id in ('76900000-0000-0000-0000-000000000010', '76900000-0000-0000-0000-000000000011')
      order by e.id $$,
  $$ values ('76900000-0000-0000-0000-00000000e101'::uuid, 'transcribing'::text, 'running'::text),
            ('76900000-0000-0000-0000-00000000e111'::uuid, 'analyzing'::text, 'running'::text) $$,
  'a withdrawal landing while the pass takes its locks is seen by the cap''s gate read');
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory' and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid in (hashtext('76900000-0000-0000-0000-000000000010')::oid,
                    hashtext('76900000-0000-0000-0000-000000000011')::oid)),
  2, 'which each sweep read under that account''s lock');
select results_eq(
  $$ select e.id, e.status::text, e.analysis_error_code, j.status from public.entries e
       join public.pipeline_jobs j on j.entry_id = e.id
      where e.user_id = '76900000-0000-0000-0000-000000000009'
      order by e.id $$,
  $$ values ('76900000-0000-0000-0000-00000000e091'::uuid, 'failed'::text,
             'transcription_retries_exhausted'::text, 'failed'::text),
            ('76900000-0000-0000-0000-00000000e092'::uuid, 'failed'::text,
             'pipeline_retries_exhausted'::text, 'failed'::text) $$,
  'the free account at the cap is failed in both sweeps');
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory' and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('76900000-0000-0000-0000-000000000009')::oid),
  1, 'under its own account lock');

select * from finish();
rollback;
