-- The two recovery sweeps stop requeuing a take after three recoveries, and fail it. Retry sends
-- a take that was never transcribed back to transcription (GOO-769).
--
-- THE LOOP. recover_unsubmitted_transcriptions (20260920000018, live body 20260923000009) puts a
-- transcription back on q_transcription once its job has sat 'running' for 45 minutes with no
-- provider id. reconcile_abandoned_pipeline_jobs (20260920000015, live body 20260923000011) puts
-- an entry_pipeline run back on q_entry_pipeline once its job has gone 15 minutes without a stage
-- write. Neither counted. A take whose step fails the same way every time, for example a
-- transcription whose Storage object is gone so that openAudioStream throws on every attempt,
-- went round for ever:
--
--   sweep resets the job to 'pending' (the 20260920000014 trigger advances attempt) and sends
--   a message at that generation -> a worker claims it (claimJob advances attempt again) ->
--   the step throws -> the redelivery names the older generation, claimJob refuses it, and the
--   drain archives it -> the job sits 'running' until the next sweep.
--
-- The drain's own ceiling (readCt > maxAttempts, worker.ts) never fires, because every cycle
-- starts a fresh message. reconcile_stuck_transcriptions fails only a take already submitted to
-- AssemblyAI. So the entry stayed 'transcribing' or mid-pipeline, the app never showed the failed
-- card that carries Retry, and since 20260926000013 the take held one of the five free-trial
-- places for as long as it looped.
--
-- WHY A NEW COUNTER AND NOT pipeline_jobs.attempt. attempt is a generation, not a retry count. It
-- advances on every claim, every reset, every re-admit and every re-analysis, and nothing lowers
-- it: the 20260920000014 trigger turns the re-admit RPCs' `attempt = 0` into old + 1, and
-- reanalyze_entry adds one explicitly. A cap on attempt would fail a retried take at its first
-- stall. recoveries counts only what the cap is about, the times a sweep put this job back on its
-- queue, and goes back to 0 whenever the job leaves 'done' or 'failed' -- a Retry, a
-- re-analysis, a re-admit, or a late webhook recovering a timed-out transcription. A trigger
-- does the reset, for the reason 20260920000014 gives: the invariant belongs to the table, not
-- to each of the five writers that can take a job out of a terminal state.
--
-- ONE BUDGET PER ADMISSION. Both sweeps read and advance the same column. The transcription phase
-- ends without a job reset (completeTranscription leaves the job 'running', still at the
-- 'transcribing' stage, and the entry_pipeline claim takes it from there), so recoveries spent
-- before AssemblyAI accepted the audio still count once the pipeline starts. The cap bounds how
-- long one admission can sit in flight without an outcome, and that is the unit the user and the
-- trial gate see.
--
-- WHY THREE. A live entry_pipeline run writes pipeline_jobs at every stage boundary, so the
-- 15-minute sweep finds a run that died or a stage that hung past the whole budget; the reset run
-- cannot complete either way, because its generation is superseded. For transcription there is no
-- heartbeat during the upload, but reserveTranscriptionSubmission stamps the job just before it,
-- so the 45 minutes run from the start of the upload, and an upload that outlives them is reset
-- and discarded today too. Each recovery is one such stall. Three lets a take ride out three
-- independent ones -- a deploy, an instance recycle, one oversized upload -- and still complete.
-- The fourth stall fails it: about 3 h 20 min after the first claim for a transcription
-- (4 x (45 + up to 5) minutes), about 80 minutes for a pipeline run. In the loop above that is
-- four submission attempts, which is enough to call a missing object missing. Each sweep carries
-- the number as a constant, not a parameter: pg_cron calls both with no arguments, and a new
-- parameter would create an overload rather than replace them.
--
-- ONE FINDING THAT IS NOT A STALL. Between completeTranscription and the first entry_pipeline
-- claim, the job stays 'running' at the 'transcribing' stage with the heartbeat the reservation
-- wrote before the upload. When the upload and the transcription took longer than 15 minutes, the
-- pipeline sweep finds a take that is only waiting for its claim, and requeues it, as it did
-- before this change. It still does at the cap: the pipeline sweep's cap skips a job at the
-- 'transcribing' stage, and its requeue takes such a job whatever its count. The requeue moves the
-- stage to 'received', so this happens at most once per admission, and it still adds to the count.
-- The same exemption covers a pipeline run that died after its claim and before its first stage
-- write, which also leaves the stage at 'transcribing'; it too can use it only once.
--
-- THE FAILURE. The entry goes to 'failed' with a sentence and a code written as a pair, as
-- reconcile_stuck_transcriptions writes its own (GOO-430), and the job goes to 'failed' with an
-- operator message, in the same statement. Entries are locked first and jobs second, the order
-- reconcile_stuck_transcriptions and the worker's failEntryAndJob use. The job's attempt advances
-- as well. The sweep cannot tell a dead run from a live one that is slow, and a live one must not
-- land a write after the cap. The worker's writes are guarded on attempt (setJobStage on attempt
-- alone, not status), so the advance stops every such write that starts after the sweep commits.
-- Without it a slow upload finishing after the cap would clear audio_path, install its provider
-- id on a failed entry and delete the recording, and the webhook would then discard the transcript
-- because the entry is no longer awaiting it. A write that started before, and waited on the entry
-- row the cap had locked, is different: READ COMMITTED re-checks it against the entry row as the
-- cap left it but against the pipeline_jobs row it joined as that row was before the cap, so
-- attempt alone does not stop it. The worker's two entry writes that join the job therefore also
-- test the entry's own status, which the re-check does read (worker/src/db.ts, in this change):
-- recordTranscriptionSubmission requires 'transcribing' and updateEntryForGeneration refuses
-- 'failed'.
--
-- The codes are new, one per sweep, because neither existing value fits. transcription_timeout
-- means "a late AssemblyAI webhook may still complete this entry" (canCompleteTranscription and
-- withholdCompletedTranscription match on it), and a take that never reached AssemblyAI has no
-- webhook to wait for. Nothing branches on the new codes. The app shows the sentence on the failed
-- card and offers Try again, which is reanalyze_entry; the worker's canCompleteTranscription
-- returns false for both (no provider id on the one, a transcript on the other).
--
-- RETRY. reanalyze_entry sent every take to entry_pipeline, and processEntry fails a take that
-- has no transcript at once ("transcript missing"). So Try again could not recover a take the
-- transcription sweep failed, though its recording is still in Storage. reanalyze_entry now sends
-- a take with no transcript, no provider id and a stored recording back to transcription, the way
-- submit_audio_entry re-admits one: the entry to 'transcribing', the job to 'pending' at the
-- 'transcribing' stage, and one q_transcription message carrying the new generation. Every other
-- take goes to entry_pipeline as before, including one whose recording is already gone. The body
-- is restated from pg_get_functiondef on main (20260921000001); the account lock, the withdrawal
-- refusal, the ownership read, the daily allowance and the grants are unchanged.
--
-- THE LOCK AND THE WITHDRAWAL, UNCHANGED. The cap writes only for accounts in v_uids, the set
-- this pass holds lock_account_for_write's key on through try_lock_account_for_write, and reads
-- has_withdrawn_processing under that lock in the same statement, exactly as the requeue does
-- (20260923000009, 20260923000011). A withdrawn account is left alone: its in-flight work belongs
-- to the park and reinstatement protocol, and the discovery loop never locks it. The requeue also
-- gains `recoveries < c_max_recoveries`, as defence in depth rather than for a race: now() is
-- fixed for the transaction, updated_at only moves forward, and every writer that could make a
-- row newly match between the two statements either takes the account lock this pass holds or
-- refreshes updated_at. So the cap statement has already failed every job at the cap that the
-- requeue would find, and the term only keeps a later change to either statement from requeuing
-- past the cap.
--
-- The sweeps' bodies are restated from pg_get_functiondef on main (20260923000009 and
-- 20260923000011). The constant, the cap statement, the requeue's recoveries terms and the
-- pipeline sweep's two stage terms are the only changes. Signatures, SECURITY DEFINER,
-- search_path, the cron registrations and the return value (runs requeued) are unchanged. Every
-- statement can be re-run.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- Constant default on PostgreSQL 17: a catalog change, no table rewrite.
alter table public.pipeline_jobs
  add column if not exists recoveries integer not null default 0;

comment on column public.pipeline_jobs.recoveries is
  'GOO-769: how many times recover_unsubmitted_transcriptions or reconcile_abandoned_pipeline_jobs '
  'has put this job back on its queue since it last left ''done'' or ''failed''. At 3 the next '
  'sweep that finds the job stalled fails the entry and the job instead. Reset to 0 by the '
  'pipeline_jobs_restart_recoveries trigger. Not a generation: attempt is.';

create or replace function public.pipeline_jobs_restart_recoveries()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Only called when the job leaves a terminal state (the trigger's WHEN clause): a Retry, a
  -- re-analysis, a re-admit or a late webhook recovering a timed-out transcription. Each is a
  -- new admission of the take, and the cap counts per admission.
  new.recoveries := 0;
  return new;
end;
$$;

revoke all on function public.pipeline_jobs_restart_recoveries() from public, anon, authenticated;

drop trigger if exists pipeline_jobs_restart_recoveries on public.pipeline_jobs;
create trigger pipeline_jobs_restart_recoveries
  before update on public.pipeline_jobs
  for each row
  when (old.status in ('done', 'failed') and new.status not in ('done', 'failed'))
  execute function public.pipeline_jobs_restart_recoveries();

-- ---------------------------------------------------------------------------
-- recover_unsubmitted_transcriptions. Live body: 20260923000009.
-- ---------------------------------------------------------------------------
create or replace function public.recover_unsubmitted_transcriptions(
  p_timeout interval default interval '45 minutes'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid;
  -- The locked set, in acquisition order. Empty array rather than null so the predicate below
  -- is `= any('{}')` -- matches nothing -- on a pass that locked nothing, instead of
  -- `= any(null)`, which is null rather than false and would take the whole WHERE to unknown.
  v_uids uuid[] := '{}';
  v_count integer;
  -- GOO-769: requeues allowed per admission. The next stall after the last one fails the take.
  c_max_recoveries constant integer := 3;
begin
  -- Ordered by uid so two passes of this sweep, or this one and reconcile_stuck_transcriptions,
  -- cannot take the same pair of accounts in opposite orders. With try-lock there is no wait to
  -- deadlock, but the ordering is kept: it is what makes the argument hold if a later change
  -- ever moves this back to a blocking acquire.
  for v_uid in
    select distinct e.user_id
      from public.pipeline_jobs j
      join public.entries e on e.id = j.entry_id
     where j.status = 'running'
       and j.updated_at < now() - p_timeout
       and e.status = 'transcribing'
       and e.transcript_provider_id is null
       and e.audio_path is not null
       -- Pre-filter only. See the header: this keeps the pass off the locks of accounts it
       -- could not write for anyway. The decision is made again below, under the lock.
       and not public.has_withdrawn_processing(e.user_id, 'collection')
     order by 1
  loop
    if public.try_lock_account_for_write(v_uid) then
      v_uids := v_uids || v_uid;
    end if;
  end loop;

  -- GOO-769: a take already requeued c_max_recoveries times is failed, not requeued again. Same
  -- predicate as the requeue below, under the same locks and the same gate read. Entries first,
  -- then jobs, the order failEntryAndJob and reconcile_stuck_transcriptions lock in. The job
  -- half is keyed on the entry alone so the pair cannot split, and it advances attempt so that
  -- a run still uploading cannot record its submission on a failed entry and delete the audio.
  with capped as (
    update public.entries e
      set status = 'failed',
          -- Written as a PAIR. Nothing matches the code today; the sentence is what the app
          -- shows on the failed card, and rewording it is a safe edit.
          analysis_error = 'Transcription failed repeatedly. Please try again.',
          analysis_error_code = 'transcription_retries_exhausted'
      from public.pipeline_jobs j
      where j.entry_id = e.id
        and e.user_id = any(v_uids)
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        and j.recoveries >= c_max_recoveries
        and e.status = 'transcribing'
        and e.transcript_provider_id is null
        and e.audio_path is not null
        and not public.has_withdrawn_processing(e.user_id, 'collection')
      returning e.id
  )
  update public.pipeline_jobs j
     set status = 'failed',
         error = format('transcription never submitted after %s recoveries', c_max_recoveries),
         attempt = j.attempt + 1
    from capped
   where j.entry_id = capped.id;

  with abandoned as (
    update public.pipeline_jobs j
      set status = 'pending',
          error = null,
          recoveries = j.recoveries + 1
      from public.entries e
      where e.id = j.entry_id
        -- Only accounts this pass holds the lock on. An account that became eligible after the
        -- loop's snapshot, or whose lock another writer held, is left for the next pass.
        and e.user_id = any(v_uids)
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        -- GOO-769: under the cap. Defence in depth: the cap statement above has already failed
        -- every job at the cap that this predicate would find (see the migration header).
        and j.recoveries < c_max_recoveries
        and e.status = 'transcribing'
        and e.transcript_provider_id is null
        and e.audio_path is not null
        -- THE gate read. A fresh statement snapshot, taken with the account lock held, so a
        -- withdrawal that commits from here until this transaction ends cannot exist: every
        -- writer of processing_withdrawals takes this same lock first.
        and not public.has_withdrawn_processing(e.user_id, 'collection')
      returning j.entry_id, j.user_id, j.attempt
  ), requeued as (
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
  -- Counted from `requeued`, not from `abandoned`, and that is load-bearing: a plain SELECT CTE
  -- is only evaluated when something reads it, so counting `abandoned` would leave the sends
  -- unreferenced and reset every job with nothing enqueued to drive it.
  select count(*)::int into v_count from requeued;

  return v_count;
end;
$$;

comment on function public.recover_unsubmitted_transcriptions(interval) is
  'GOO-685: retry audio takes whose worker died before AssemblyAI, for the accounts this pass '
  'holds the account lock on and no others. The withdrawal gate is read under that lock, so a '
  'submit message can never appear after the confirming pass has recorded the account''s queues '
  'as drained. Contended accounts are skipped, not waited on. GOO-769: a take already requeued '
  'three times since its admission is failed (transcription_retries_exhausted) instead.';

revoke all on function public.recover_unsubmitted_transcriptions(interval)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- reconcile_abandoned_pipeline_jobs. Live body: 20260923000011.
-- ---------------------------------------------------------------------------
create or replace function public.reconcile_abandoned_pipeline_jobs(
  p_timeout interval default interval '15 minutes'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid;
  -- Empty array rather than null, so `= any(v_uids)` matches nothing on a pass that locked
  -- nothing instead of taking the whole WHERE to unknown.
  v_uids uuid[] := '{}';
  v_count integer;
  -- GOO-769: requeues allowed per admission. The next stall after the last one fails the take.
  c_max_recoveries constant integer := 3;
begin
  -- Ordered by uid, so this pass and either sibling sweep cannot take the same pair of accounts
  -- in opposite orders. With try-lock there is nothing to deadlock; the ordering is kept so the
  -- argument survives a later change back to a blocking acquire.
  for v_uid in
    select distinct e.user_id
      from public.pipeline_jobs j
      join public.entries e on e.id = j.entry_id
     where j.status = 'running'
       and j.updated_at < now() - p_timeout
       and e.status not in ('enriched', 'failed', 'transcribing')
       -- Pre-filter only, not the decision: it keeps the pass off the locks of accounts it
       -- could not write for, which matters because every lock taken here is held until this
       -- transaction commits and blocks the confirming pass for that account meanwhile.
       and not public.has_withdrawn_processing(e.user_id, 'collection')
     order by 1
  loop
    if public.try_lock_account_for_write(v_uid) then
      v_uids := v_uids || v_uid;
    end if;
  end loop;

  -- GOO-769: a run already requeued c_max_recoveries times is failed, not requeued again. Same
  -- predicate as the requeue below, under the same locks and the same gate read. Entries first,
  -- then jobs, the order failEntryAndJob locks in. The job half is keyed on the entry alone so
  -- the pair cannot split, and it advances attempt so that a run still in a stage stops at its
  -- next boundary instead of writing over the failure.
  with capped as (
    update public.entries e
      set status = 'failed',
          -- Written as a PAIR. Nothing matches the code today; the sentence is what the app
          -- shows on the failed card, and rewording it is a safe edit.
          analysis_error = 'Analysis failed repeatedly. Please try again.',
          analysis_error_code = 'pipeline_retries_exhausted'
      from public.pipeline_jobs j
      where j.entry_id = e.id
        and e.user_id = any(v_uids)
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        and j.recoveries >= c_max_recoveries
        -- Not a job still at the transcribing stage: no pipeline stage has run under this
        -- claim, and the usual reason is a transcribed take waiting for its first
        -- entry_pipeline claim with the reservation's heartbeat (see the header). The requeue
        -- below takes it once, and moves the stage on.
        and j.stage <> 'transcribing'
        and e.status not in ('enriched', 'failed', 'transcribing')
        and not public.has_withdrawn_processing(e.user_id, 'collection')
      returning e.id
  )
  update public.pipeline_jobs j
     set status = 'failed',
         error = format('pipeline run abandoned after %s recoveries', c_max_recoveries),
         attempt = j.attempt + 1
    from capped
   where j.entry_id = capped.id;

  with abandoned as (
    update public.pipeline_jobs j
      set status = 'pending',
          stage = 'received',
          error = null,
          recoveries = j.recoveries + 1
      from public.entries e
      where e.id = j.entry_id
        -- Only what this pass holds the lock on. An account that became eligible after the
        -- loop's snapshot -- claim_anonymous_data moving a stale job to a destination account,
        -- or a run that crossed p_timeout while the loop was running -- is left for the next
        -- pass, which locks it first like any other.
        and e.user_id = any(v_uids)
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        -- GOO-769: under the cap, or still at the transcribing stage, which the cap skips.
        -- Defence in depth: the cap statement above has already failed every other job at the
        -- cap that this predicate would find (see the migration header).
        and (j.recoveries < c_max_recoveries or j.stage = 'transcribing')
        and e.status not in ('enriched', 'failed', 'transcribing')
        -- THE gate read: a fresh statement snapshot taken with the lock held. Every writer of
        -- processing_withdrawals takes this same lock, so no withdrawal can commit for these
        -- accounts between this read and this transaction's end.
        and not public.has_withdrawn_processing(e.user_id, 'collection')
      returning j.entry_id, j.user_id, j.attempt
  ), requeued as (
    -- One replacement per recovered job, carrying the generation the reset just produced (the
    -- 20260920000014 trigger advances attempt on the transition into 'pending'). A worker that
    -- reads this message claims at exactly this attempt; anything still running under the older
    -- number can no longer write a terminal row.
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
  -- anything references it, but a plain SELECT CTE is only evaluated when something reads it --
  -- so counting `abandoned` here would leave `requeued` unreferenced and the sends could simply
  -- never happen, resetting every abandoned job and enqueuing nothing for it. One row per send,
  -- so the count still means "runs recovered".
  select count(*)::int into v_count from requeued;

  return v_count;
end;
$$;

comment on function public.reconcile_abandoned_pipeline_jobs(interval) is
  'GOO-685: recover entry_pipeline runs whose worker died, for the accounts this pass holds the '
  'account lock on and no others, and never for an account withdrawn from collection. Both are '
  'read under the lock the withdrawal confirming pass holds across its readiness snapshot and '
  'its stamp, so this sweep cannot enqueue work for an episode already recorded as enforced. '
  'GOO-769: a run already requeued three times since its admission is failed '
  '(pipeline_retries_exhausted) instead.';

revoke all on function public.reconcile_abandoned_pipeline_jobs(interval)
  from public, anon, authenticated;

comment on column public.entries.analysis_error_code is
  'Machine-readable classification of analysis_error, for code that must branch on WHY an '
  'entry failed. analysis_error is the human sentence and must never be matched on: it is '
  'user-facing copy and may be reworded at any time (GOO-430). Values: '
  '''transcription_timeout'', written by reconcile_stuck_transcriptions and consumed by the '
  'worker''s transcription webhook (worker/src/util.ts); ''transcription_retries_exhausted'', '
  'written by recover_unsubmitted_transcriptions, and ''pipeline_retries_exhausted'', written by '
  'reconcile_abandoned_pipeline_jobs, when a take has been requeued three times (GOO-769).';

-- ---------------------------------------------------------------------------
-- reanalyze_entry. Live body: 20260921000001.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reanalyze_entry(p_entry_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_status public.entry_status;
  v_count integer;
  c_daily_limit constant integer := 5;
  -- GOO-769: the take was never submitted to AssemblyAI and its recording is still in Storage,
  -- so the retry starts at transcription rather than at entry_pipeline.
  v_untranscribed boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Account lock first, and before the ownership read, matching submit_entry and the
  -- other user-scoped writers, so this call and a concurrent claim_anonymous_data have
  -- a defined order rather than interleaving mid-write.
  --
  -- Ordering alone does NOT preserve the cap across a claim, and it would be wrong to
  -- read it that way: the claim used to delete the anonymous rate_limits rows outright,
  -- so a retry that committed first still had its consumption forgiven. That is fixed
  -- where it actually lives, in 20260920000004, which sums the counters and rewrites
  -- the queued uid instead of dropping them.
  perform public.lock_account_for_write(v_uid);

  -- GOO-684: refuse new collection once this account has withdrawn it. Placed immediately after
  -- the account lock, for the same reason the claim check is: the lock serialises this against a
  -- withdrawal landing mid-flight, so the check cannot race an in-flight submit and answer for a
  -- state that has already moved.
  --
  -- At the DATABASE rather than in the client because that is the only layer old builds reach. A
  -- store build on an older runtime version never receives an OTA, so a client-side check alone
  -- could never satisfy GOO-669's "mobile devices and old builds" requirement.
  --
  -- Gated on 'collection' ALONE. Withdrawing optional sharing is a separate scope in GOO-669 and
  -- must not stop a plain submit; collapsing the two here would silently widen the withdrawal the
  -- user actually asked for.
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;

  -- Then lock the entry row before deciding the exemption: concurrent callers must
  -- observe the first retry changing failed to received, rather than all receiving a
  -- free retry.
  select status, transcript is null and transcript_provider_id is null and audio_path is not null
    into v_status, v_untranscribed from public.entries
    where id = p_entry_id and user_id = v_uid
    for update;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  if v_status <> 'failed' then
    insert into public.rate_limits (user_id, bucket, count, day_key)
      values (v_uid, 'reanalyze', 1, current_date)
    on conflict (user_id, bucket) do update
      set count = case when public.rate_limits.day_key = current_date
                       then public.rate_limits.count + 1 else 1 end,
          day_key = current_date,
          updated_at = now()
    returning count into v_count;
    if v_count > c_daily_limit then
      -- The transaction rolls back this increment; no entry/job/queue mutation occurs.
      raise exception 'reanalyze_daily_quota_exceeded' using errcode = 'P0001';
    end if;
  end if;

  -- GOO-769: an untranscribed take goes back to 'transcribing', the way submit_audio_entry
  -- re-admits one. entry_pipeline cannot help it: processEntry fails a take with no transcript
  -- ("transcript missing"). It is the take recover_unsubmitted_transcriptions fails at its cap.
  update public.entries
    set status = case when v_untranscribed then 'transcribing'::public.entry_status
                      else 'received'::public.entry_status end,
        analysis_error = null, analysis_error_code = null, updated_at = now()
    where id = p_entry_id and user_id = v_uid;
  -- Reset the job so the worker's claim (status not in ('done')) re-processes it.
  --
  -- attempt is ADVANCED, never reset to 0. It is the generation the
  -- worker's terminal writes are guarded on: claimJob returns the attempt it incremented
  -- to, and completeJob/failJob only apply to that same number. Resetting to 0 made the
  -- generation non-unique -- an in-flight worker holding attempt 1 and the fresh run that
  -- claims 1 after the reset are indistinguishable, so the stale worker could mark the NEW
  -- run terminal and the retry would be skipped. Leaving it alone is not enough either:
  -- between this reset and the replacement's claim the row still carries the generation the
  -- stale worker holds, so its terminal write would match and bury the fresh job before it
  -- ever ran. Incrementing closes that window -- the reset itself invalidates every
  -- generation currently in flight, and the next claim is strictly greater again.
  insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
    values (p_entry_id, v_uid, case when v_untranscribed then 'transcribing' else 'received' end,
            'pending', 0, null)
  on conflict (entry_id) do update
    set stage = excluded.stage, status = 'pending', error = null,
        attempt = public.pipeline_jobs.attempt + 1, updated_at = now();

  perform pgmq.send(case when v_untranscribed then 'transcription' else 'entry_pipeline' end,
    jsonb_build_object(
        'entry_id', p_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = p_entry_id)
      ));
end;
$function$;

-- Privileges are preserved by `create or replace function`, and restated here as every migration
-- that redefines this RPC does.
revoke all     on function public.reanalyze_entry(uuid) from public, anon;
grant  execute on function public.reanalyze_entry(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
