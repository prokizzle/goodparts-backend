-- GOO-1040: a 24-hour backstop for delete stamps nobody finishes or cancels.
--
-- begin_entry_delete stamps entries.deleting_at and commits; the app then removes the audio and
-- calls delete_entry, or calls cancel_entry_delete. PR 2's worker defers all model work for an
-- account while any of its entries is stamped, so a stamp left behind (the app killed between the
-- two calls, a 'kept' answer never retried) holds the account's processing. The app sweeps its
-- own stamps at launch; a user who never opens it again is not swept. This bounds the hold.
--
-- WHAT IT ADDS
--   private.cancel_entry_delete_for(uid, entry)
--                       cancel_entry_delete's body, moved here unchanged so the RPC and the
--                       backstop cannot diverge: clears the stamp and the held post-enrichment
--                       record; for an entry synthesis reads moves the content epoch, stamps
--                       memory stale and queues a resynthesis of its parts and persons; re-sends a
--                       held post-enrichment; fails a parked take whose recording is gone; re-drives
--                       a parked take the reinstatement skipped. Takes the account lock itself.
--   public.cancel_entry_delete(id)
--                       rewritten as its checks (GoodParts-only, no connector, expected caller, the
--                       account lock) and a call of the above. Signature, grants and answers as
--                       before.
--   private.entry_delete_stamp_backstop_age()
--                       24 hours: the one place the bound is written.
--   private.entry_delete_stamp_backstop_cap()
--                       48 hours after the FIRST begin: cancelled then whatever later begins came,
--                       so an app relaunched every hour (its launch sweep re-begins) cannot hold
--                       the account forever. An account is held at most 48 h plus one sweep
--                       interval (15 min), longer only while it stays busy or its cancel fails.
--   private.entry_delete_stamp_backstop_grace()
--                       1 hour: how long after the LATEST begin a stamp is left alone, before
--                       the cap.
--                       begin_entry_delete keeps the first stamp, so a user who begins again on a
--                       stamp already past the bound would otherwise be cancelled while the app
--                       removes the audio and calls delete_entry.
--   private.entry_delete_begins
--                       the latest begin of each stamped entry, and when the backstop last failed to
--                       cancel it. Written by the trigger entries_record_delete_begin (AFTER UPDATE
--                       OF deleting_at: begin and cancel are the only statements that set the
--                       column, and begin's SET names it even when it keeps the first stamp); the
--                       row goes when the stamp is cleared, or with its entry. No API role.
--   private.expire_entry_delete_stamps(p_limit default 50)
--                       the sweep. Takes the oldest due stamps (private.entry_delete_stamp_due:
--                       past the age, and past the cap or the grace), at most p_limit a run, and
--                       runs private.expire_entry_delete_stamp for each, which cancels through
--                       cancel_entry_delete_for. An entry whose cancel failed waits an hour before
--                       it is tried again, past the cap too, so it cannot hold newer stamps back.
--                       Each account is
--                       taken with try_lock_account_for_write (GOO-685): an account another writer
--                       holds (begin_entry_delete, delete_entry, a claim) is skipped this run, never
--                       waited on, so the sweep neither deadlocks with them nor cancels under a
--                       running delete_entry. Under the lock it reads the stamp again: an entry
--                       delete_entry removed, or one whose stamp a cancel cleared, meanwhile is
--                       skipped. Each cancel runs in its own subtransaction, so one entry that
--                       fails rolls back alone and the rest of the run goes on.
--   public.entry_delete_backstop_runs
--                       one row per run that cleared, failed or found gone a stamp: counts only
--                       (cleared, skipped_busy, skipped_gone, failed) and the role that ran it. Never
--                       an entry or account id. A run that only met busy accounts writes none. The
--                       sweep drops rows older than 90 days. RLS on; service_role reads; only the
--                       sweep writes.
--   entries_deleting_at_idx
--                       partial index the sweep reads (deleting_at is null for nearly every row).
--   pg_cron 'expire-entry-delete-stamps'
--                       every 15 minutes, so a stamp is cancelled 24 h to 24 h 15 min after begin.
--                       Its own job, not a step of reconcile-abandoned-pipeline-jobs: pg_cron runs
--                       a command as one transaction, and pipeline recovery for every account must
--                       not roll back with an error here (as 20261009001010 keeps the recovery
--                       sweeps from depending on one entry).
--
-- Ships after 20261009001010 (GOO-1040 PR 1) and before PR 3's grant of begin_entry_delete:
-- until that grant no client can stamp an entry, so the backstop has nothing to act on in prod.
--
-- Re-runnable: create or replace, if not exists, the cron job unscheduled before it is scheduled,
-- grants restated.

set lock_timeout = '5s';
set statement_timeout = '120s';

-- 1. The bound -------------------------------------------------------------------------------------

create or replace function private.entry_delete_stamp_backstop_age()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '24 hours'
$$;

-- The absolute bound: this long after the FIRST begin a stamp is cancelled whatever later begins
-- came. The re-begin grace holds only before it.
create or replace function private.entry_delete_stamp_backstop_cap()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '48 hours'
$$;

create or replace function private.entry_delete_stamp_backstop_grace()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '1 hour'
$$;

-- The latest begin of each stamped entry. Private: no API role reaches it.
create table if not exists private.entry_delete_begins (
  entry_id uuid primary key references public.entries (id) on delete cascade,
  begun_at timestamptz not null,
  backstop_failed_at timestamptz
);
alter table private.entry_delete_begins enable row level security;
revoke all on table private.entry_delete_begins from public, anon, authenticated, service_role;

comment on table private.entry_delete_begins is
  'GOO-1040: the latest begin_entry_delete of each stamped entry (entries.deleting_at keeps the '
  'first), and when the 24 h backstop last failed to cancel it. Row removed with the stamp.';

create or replace function private.record_entry_delete_begin()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.deleting_at is null then
    delete from private.entry_delete_begins where entry_id = new.id;
  else
    insert into private.entry_delete_begins (entry_id, begun_at)
    values (new.id, clock_timestamp())
    on conflict (entry_id) do update set begun_at = excluded.begun_at;
  end if;
  return null;
end;
$$;

-- OF deleting_at: fires when a statement's SET names the column, changed or not, so begin's
-- coalesce(deleting_at, ...) on an already stamped entry still records the begin.
create or replace trigger entries_record_delete_begin
  after update of deleting_at on public.entries
  for each row execute function private.record_entry_delete_begin();

-- A stamp from before this migration counts from its stamp.
insert into private.entry_delete_begins (entry_id, begun_at)
select e.id, e.deleting_at from public.entries e where e.deleting_at is not null
on conflict (entry_id) do nothing;

-- 2. The cancel body, shared ------------------------------------------------------------------------

-- cancel_entry_delete's body from 20261009001010, unchanged but for v_uid coming from p_uid. The
-- caller has checked the account (the RPC) or chosen it from the entry (the backstop). The account
-- lock is taken here too, re-entrant for a caller already holding it.
create or replace function private.cancel_entry_delete_for(p_uid uuid, p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid constant uuid := p_uid;
  v_status public.entry_status;
  v_held boolean;
  v_parts uuid[];
  v_persons uuid[];
begin
  if v_uid is null then
    raise exception 'cancel_entry_delete_for needs an account' using errcode = '22004';
  end if;
  -- A null p_entry_id is not refused here: it reaches the RPC's own answer (entry_not_found).
  perform public.lock_account_for_write(v_uid);

  -- The stamp, and the record of a post-enrichment send it held back (read as it was).
  update public.entries e
     set deleting_at = null, post_enrichment_held_at = null
    from (select h.id, h.post_enrichment_held_at is not null as held
            from public.entries h
           where h.id = p_entry_id and h.user_id = v_uid and h.deleting_at is not null
           for update) o
   where e.id = o.id
  returning e.status, o.held into v_status, v_held;
  if not found then
    if not exists (select 1 from public.entries where id = p_entry_id and user_id = v_uid) then
      return private.entry_delete_answer(p_entry_id, 'refused', 'entry_not_found', null, null, null);
    end if;
    return jsonb_build_object('entry_id', p_entry_id, 'outcome', 'cancelled');
  end if;

  -- Synthesis a run built while the delete was begun left the entry out (the worker reads no entry
  -- under a begun delete), and its fenced writes pass after this commit, since nothing moved the
  -- epoch. So an entry synthesis reads (an enriched take, or any entry with part or person
  -- mentions) gets the rebuild a delete would queue, with nothing cleared: the epoch moves (a run
  -- still going aborts its write and re-sends), memory is stamped stale with its text kept
  -- (resynthesis treats stale_since > synthesized_at as due), and the parts and persons the entry
  -- mentions are re-summarised. A parked take, or a failed one with no mentions or unlinks, fed
  -- nothing. The parts are the ones delete_entry reads: the live links and those whose link to the entry
  -- was removed while it stayed (entry_part_unlinks), which it fed all the same. An unlink alone
  -- (a failed take whose links the crisis branch took) is enough. Persons keep no unlink record.
  v_parts := array(select ep.part_id from public.entry_parts ep
                    where ep.entry_id = p_entry_id and ep.part_id is not null
                   union
                   select u.part_id from public.entry_part_unlinks u
                    where u.entry_id = p_entry_id);
  v_persons := array(select distinct ep.person_id from public.entry_persons ep
                      where ep.entry_id = p_entry_id and ep.person_id is not null);
  if v_status = 'enriched'
     or cardinality(v_parts) > 0
     or exists (select 1 from public.entry_persons ep where ep.entry_id = p_entry_id) then
    update public.memory set stale_since = clock_timestamp() where user_id = v_uid;
    perform private.queue_resynthesis(v_uid, v_parts, v_persons);
  end if;

  -- A parked transcription take whose recording is gone: begin handed the app its key, and the app
  -- may have removed the object before the delete was called off. Nothing can transcribe it, so it
  -- is failed here, entry then job, rather than re-driven (now or by a later reinstatement) into
  -- the openAudioStream loop that recover_unsubmitted_transcriptions fails only after about 3 h 20
  -- min, holding a free-trial in-flight place. Whether or not a withdrawal stands: this is no
  -- processing. The stamp is cleared above, so the status write is allowed. Key as begin reads it;
  -- a take with no key at all has no recording either (the worker's 'unrecoverable' withdrawal
  -- case, whose message the reinstatement may have retired while the delete was begun).
  -- audio_path is cleared, as a take the worker fails for a missing upload has none: Retry
  -- (reanalyze_entry) then starts at entry_pipeline, which fails a take with no transcript at once,
  -- instead of sending it back to transcription, where the worker would find a path, try to open
  -- it and loop for those 3 h 20 min again. audio_object_key stays: it is the key the take was
  -- admitted under, which submit_audio_entry's replay lookup and a later tombstone match.
  with gone as (
    update public.entries e
       set status = 'failed',
           analysis_error = 'We couldn''t find the recording for this entry, so it couldn''t be analysed.', analysis_error_code = 'audio_missing',
           audio_path = null
      from public.pipeline_jobs j
     where j.entry_id = e.id
       and e.id = p_entry_id and e.user_id = v_uid and e.status = 'transcribing'
       and e.transcript_provider_id is null and j.status = 'pending'
       and (coalesce(e.audio_object_key, e.audio_path) is null
            or not exists (select 1 from storage.objects o
                            where o.bucket_id = 'entry-audio'
                              and o.name = coalesce(e.audio_object_key, e.audio_path)))
    returning e.id
  )
  update public.pipeline_jobs j
     set status = 'failed',
         error = 'audio object missing when the entry delete was cancelled',
         attempt = j.attempt + 1
    from gone
   where j.entry_id = gone.id;

  -- A failed take the provider never saw (no transcript, no transcript id: transcription retries
  -- exhausted, say) is deletable, so begin handed the app its key too, and the app may have
  -- removed the recording. Its audio_path is cleared, its status and job left as they are: Retry
  -- (reanalyze_entry) then starts at entry_pipeline and fails at once, as for the parked take
  -- above, rather than sending it to transcription and the same 3 h 20 min loop. audio_path is
  -- what the worker opens, so it is what is checked.
  update public.entries e
     set audio_path = null
   where e.id = p_entry_id and e.user_id = v_uid and e.status = 'failed'
     and e.transcript is null and e.transcript_provider_id is null and e.audio_path is not null
     and not exists (select 1 from storage.objects o
                      where o.bucket_id = 'entry-audio' and o.name = e.audio_path);

  -- A post-enrichment send that landed while the delete was begun (in the gap between processEntry's
  -- completeJob and its enqueue) was recorded by entries_hold_post_enrichment_while_deleting. With
  -- PR 2's worker that delivery was skipped and retired, so this is its only run. Before PR 2
  -- deploys the worker ran it, and this re-send is a second run: an accepted window (decision 032),
  -- reachable only by a direct begin_entry_delete call until PR 3 ships the app's delete, and only
  -- in the milliseconds between completeJob and the enqueue. Sent again here, under the job's
  -- generation, unless the delivery is still queued (the worker runs it now that the stamp is gone)
  -- or a collection withdrawal stands (the worker drops every post_enrichment for a withdrawn
  -- account, and enqueueUnlessWithdrawn would not have sent it).
  if v_held and v_status = 'enriched'
     and not public.has_withdrawn_processing(v_uid, 'collection')
     and not exists (select 1 from pgmq.q_post_enrichment q
                      where public.pgmq_uuid_or_null(public.pgmq_payload_or_null(q.message) ->> 'entry_id') = p_entry_id) then
    perform pgmq.send('post_enrichment', jsonb_build_object(
              'entry_id', p_entry_id, 'user_id', v_uid,
              'generation', (select j.attempt from public.pipeline_jobs j where j.entry_id = p_entry_id)));
  end if;

  -- A take parked by a withdrawal (entry_delete_blocker) that the reinstatement skipped while this
  -- delete was begun: re-driven now, as reinstate_account_processing would have, so it is not left
  -- pending with nothing to run it. Under a withdrawal still standing, the reinstatement will.
  if not public.has_withdrawn_processing(v_uid, 'collection') then
    perform pgmq.send('transcription', jsonb_build_object(
              'entry_id', e.id, 'user_id', e.user_id, 'generation', j.attempt))
       from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
      where e.id = p_entry_id and e.user_id = v_uid and e.status = 'transcribing'
        and e.audio_path is not null and e.transcript_provider_id is null and j.status = 'pending'
        and not exists (
          select 1 from pgmq.q_transcription q
           where public.pgmq_payload(q.message) ->> 'entry_id' = e.id::text
             and coalesce(public.pgmq_payload(q.message) ->> 'generation', j.attempt::text) = j.attempt::text);
    perform pgmq.send('entry_pipeline', jsonb_build_object(
              'entry_id', e.id, 'user_id', e.user_id, 'generation', j.attempt))
       from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
      where e.id = p_entry_id and e.user_id = v_uid and e.status = 'received' and j.status = 'pending'
        and not exists (
          select 1 from pgmq.q_entry_pipeline q
           where public.pgmq_payload(q.message) ->> 'entry_id' = e.id::text
             and coalesce(public.pgmq_payload(q.message) ->> 'generation', j.attempt::text) = j.attempt::text);
  end if;
  return jsonb_build_object('entry_id', p_entry_id, 'outcome', 'cancelled');
end;
$$;

-- 3. The RPC: its checks, then the shared body -------------------------------------------------------

create or replace function public.cancel_entry_delete(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  return private.cancel_entry_delete_for(v_uid, p_entry_id);
end;
$$;

-- 4. The run log --------------------------------------------------------------------------------------

create table if not exists public.entry_delete_backstop_runs (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  cleared integer not null check (cleared >= 0),
  skipped_busy integer not null check (skipped_busy >= 0),
  skipped_gone integer not null check (skipped_gone >= 0),
  failed integer not null check (failed >= 0),
  invoked_by text not null
);

-- Locked down at once: Supabase's default privileges give every API role every verb on a new
-- public table. service_role reads; only the sweep, running as the owner, writes.
alter table public.entry_delete_backstop_runs enable row level security;
revoke all on table public.entry_delete_backstop_runs from public, anon, authenticated, service_role;
grant select on table public.entry_delete_backstop_runs to service_role;
revoke all on sequence public.entry_delete_backstop_runs_id_seq
  from public, anon, authenticated, service_role;

comment on table public.entry_delete_backstop_runs is
  'GOO-1040: one row per expire_entry_delete_stamps run that found a stamp older than '
  'entry_delete_stamp_backstop_age(): counts only, never an entry or account id. service_role reads.';

-- 5. The sweep ----------------------------------------------------------------------------------------

-- Not concurrently: no migration here builds one that way (the CLI may batch a file's statements),
-- and entries is small. The build holds writes on entries for its duration only.
-- squawk-ignore require-concurrent-index-creation
create index if not exists entries_deleting_at_idx
  on public.entries (deleting_at) where deleting_at is not null;

-- Whether a stamp is due: one predicate for the scan and the re-read under the lock, so the two
-- cannot disagree. Due when the stamp (the FIRST begin) is past the age and either
--   * the cap has passed since it, whatever later begins came (an app relaunched hourly re-begins
--     on every launch and would otherwise never be swept), or
--   * the grace has passed since the latest begin (a user deleting it right now is let finish);
-- and in both cases no cancel of it failed within the last hour (retry pacing, not the bound).
create or replace function private.entry_delete_stamp_due(
  p_deleting_at timestamptz, p_begun_at timestamptz, p_failed_at timestamptz, p_now timestamptz
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_deleting_at is not null
     and p_deleting_at < p_now - private.entry_delete_stamp_backstop_age()
     and (p_deleting_at < p_now - private.entry_delete_stamp_backstop_cap()
          or coalesce(p_begun_at, p_deleting_at) < p_now - private.entry_delete_stamp_backstop_grace())
     and (p_failed_at is null or p_failed_at < p_now - interval '1 hour')
$$;

-- Records that the backstop's cancel of an entry failed, so the sweep passes over it for an hour.
-- Never raises: its own subtransaction, and an entry that is gone (or no longer stamped) records
-- nothing. Answers whether it recorded.
create or replace function private.record_entry_delete_backstop_failure(p_entry_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_recorded boolean;
begin
  begin
    insert into private.entry_delete_begins (entry_id, begun_at, backstop_failed_at)
    select e.id, e.deleting_at, clock_timestamp()
      from public.entries e where e.id = p_entry_id and e.deleting_at is not null
    on conflict (entry_id) do update set backstop_failed_at = excluded.backstop_failed_at;
    v_recorded := found;
  exception when others then
    raise warning 'expire_entry_delete_stamps: a failure marker was not recorded (SQLSTATE %)', sqlstate;
    v_recorded := false;
  end;
  return v_recorded;
end;
$$;

-- The sweep's step for one scanned entry. Answers
--   'busy'     another writer holds the account (try-lock; never waited on, GOO-685);
--   'gone'     under the lock the entry is gone (delete_entry removed it, a claim re-owned it) or
--              no longer due (a cancel cleared the stamp, a begin came again) since the scan;
--   'cleared'  cancelled through cancel_entry_delete_for;
--   'failed'   the cancel raised: rolled back alone and deferred an hour.
-- The account lock is taken OUTSIDE the cancel's subtransaction, so it is held until the run
-- commits even when the cancel rolls back (a rolled-back subtransaction releases the locks taken
-- inside it): no delete_entry, which takes the same lock, can remove the entry between the failure
-- and its marker. The marker step tolerates a gone entry anyway, and never raises.
-- Its own function so the steps after the scan can be exercised on their own (pgTAP).
create or replace function private.expire_entry_delete_stamp(p_entry_id uuid, p_uid uuid)
returns text
language plpgsql
security definer
set search_path = ''
set lock_timeout = '5s'
as $$
declare
  v_state text;
begin
  -- Never wait on an account: a writer holding it may be the delete_entry finishing this very
  -- entry. Skipped now, taken by a later run.
  if not public.try_lock_account_for_write(p_uid) then
    return 'busy';
  end if;
  begin
    -- Read again under the lock. begin never moves a stamp; it records itself in
    -- entry_delete_begins.
    perform 1
       from public.entries e
       left join private.entry_delete_begins b on b.entry_id = e.id
      where e.id = p_entry_id and e.user_id = p_uid
        and private.entry_delete_stamp_due(e.deleting_at, b.begun_at, b.backstop_failed_at, clock_timestamp())
      for update of e;
    if not found then
      return 'gone';
    end if;
    perform private.cancel_entry_delete_for(p_uid, p_entry_id);
    return 'cleared';
  exception when others then
    v_state := sqlstate;
  end;
  -- The SQLSTATE only: no id or text in the log.
  raise warning 'expire_entry_delete_stamps: a cancel failed (SQLSTATE %)', v_state;
  if not exists (select 1 from public.entries e where e.id = p_entry_id and e.user_id = p_uid) then
    return 'gone';
  end if;
  perform private.record_entry_delete_backstop_failure(p_entry_id);
  return 'failed';
end;
$$;

-- The one-argument form of an earlier draft of this migration, so a re-run keeps one overload.
drop function if exists private.expire_entry_delete_stamps(integer);

-- p_limit caps the cancels a run attempts (cleared or failed). The scan reads due candidates in
-- due order past busy accounts and gone entries, up to p_limit * 40 of them (2000 at the default).
-- Why 40: an account is busy only while a writer holds it (milliseconds to seconds), so a head of
-- 2000 due stamps of busy accounts at one instant would need that many accounts writing at once,
-- each with a stamp over a day old; and a busy or gone candidate costs one try-lock or one indexed
-- read, so the whole scan stays in milliseconds. Without it a busy head of p_limit accounts
-- starved every stamp behind it, past the 48 h cap.
-- p_treat_as_busy: TEST ONLY. Accounts the run treats as held by another writer without trying
-- their lock (advisory locks are re-entrant within one session, so pgTAP cannot hold one against
-- itself). pg_cron passes nothing; no API role may execute this function.
create or replace function private.expire_entry_delete_stamps(
  p_limit integer default 50, p_treat_as_busy uuid[] default null
)
returns integer
language plpgsql
security definer
set search_path = ''
set lock_timeout = '5s'
as $$
declare
  v_now constant timestamptz := clock_timestamp();
  -- The run log keeps this long.
  c_log_retention constant interval := interval '90 days';
  -- Candidates read per run, as a multiple of p_limit (see above).
  c_scan_factor constant integer := 40;
  v_entry record;
  v_outcome text;
  v_cleared integer := 0;
  v_busy integer := 0;
  v_gone integer := 0;
  v_failed integer := 0;
begin
  if p_limit is null or p_limit < 1 then
    raise exception 'expire_entry_delete_stamps: p_limit must be at least 1' using errcode = '22023';
  end if;

  for v_entry in
    select e.id, e.user_id
      from public.entries e
      left join private.entry_delete_begins b on b.entry_id = e.id
     -- The first conjunct is the index's (entries_deleting_at_idx); the predicate decides.
     where e.deleting_at < v_now - private.entry_delete_stamp_backstop_age()
       and private.entry_delete_stamp_due(e.deleting_at, b.begun_at, b.backstop_failed_at, v_now)
     order by e.deleting_at, e.id
     limit p_limit::bigint * c_scan_factor
  loop
    exit when v_cleared + v_failed >= p_limit;
    if v_entry.user_id = any(coalesce(p_treat_as_busy, '{}')) then
      v_outcome := 'busy';
    else
      v_outcome := private.expire_entry_delete_stamp(v_entry.id, v_entry.user_id);
    end if;
    case v_outcome
      when 'cleared' then v_cleared := v_cleared + 1;
      when 'busy' then v_busy := v_busy + 1;
      when 'gone' then v_gone := v_gone + 1;
      when 'failed' then v_failed := v_failed + 1;
    end case;
  end loop;

  -- A run that only met busy accounts did nothing worth a row.
  if v_cleared + v_gone + v_failed > 0 then
    insert into public.entry_delete_backstop_runs (cleared, skipped_busy, skipped_gone, failed, invoked_by)
    values (v_cleared, v_busy, v_gone, v_failed, session_user::text);
  end if;
  -- Every run, logged or not, so the log ages out even while nothing is due.
  delete from public.entry_delete_backstop_runs where ran_at < now() - c_log_retention;
  return v_cleared;
end;
$$;

-- 6. Grants -----------------------------------------------------------------------------------------

revoke all on function private.entry_delete_stamp_backstop_age()
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_stamp_backstop_grace()
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_stamp_backstop_cap()
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_stamp_due(timestamptz, timestamptz, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function private.expire_entry_delete_stamp(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function private.record_entry_delete_backstop_failure(uuid)
  from public, anon, authenticated, service_role;
revoke all on function private.record_entry_delete_begin()
  from public, anon, authenticated, service_role;
revoke all on function private.cancel_entry_delete_for(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function private.expire_entry_delete_stamps(integer, uuid[])
  from public, anon, authenticated, service_role;
-- As 20261009001010 left them.
revoke all on function public.cancel_entry_delete(uuid) from public, anon, authenticated, service_role;
grant execute on function public.cancel_entry_delete(uuid) to authenticated;

comment on function private.cancel_entry_delete_for(uuid, uuid) is
  'GOO-1040: cancel_entry_delete''s body, shared with the 24 h stamp backstop '
  '(expire_entry_delete_stamps) so the two cannot diverge. No API role may execute it.';
comment on function private.expire_entry_delete_stamps(integer, uuid[]) is
  'GOO-1040: cancels, through cancel_entry_delete_for, at most p_limit delete stamps that '
  'entry_delete_stamp_due() finds due (past entry_delete_stamp_backstop_age(), and past '
  'entry_delete_stamp_backstop_cap() or entry_delete_stamp_backstop_grace() after the latest '
  'begin), oldest first; skips an account another writer holds, an '
  'entry gone or unstamped under the lock, and for an hour one whose cancel failed; logs counts to '
  'entry_delete_backstop_runs. Returns the number cleared. pg_cron runs it every 15 minutes.';

-- 7. The schedule -------------------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from cron.job where jobname = 'expire-entry-delete-stamps') then
    perform cron.unschedule('expire-entry-delete-stamps');
  end if;
end;
$$;

select cron.schedule(
  'expire-entry-delete-stamps',
  '*/15 * * * *',
  $$ select private.expire_entry_delete_stamps() $$
);

reset lock_timeout;
reset statement_timeout;
