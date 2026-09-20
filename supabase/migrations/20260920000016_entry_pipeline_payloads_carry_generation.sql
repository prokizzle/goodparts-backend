-- Carry the job generation in every entry_pipeline payload (GOO-659).
--
-- claimJob now refuses a message whose generation the job row has moved past, which is
-- what stops a superseded delivery paying for a full stage list before its guarded writes
-- are all rejected. That guard is inert unless the producers actually stamp a generation,
-- and until now only reconcile_abandoned_pipeline_jobs did. These are the two RPCs that
-- enqueue the queue's ordinary traffic.
--
-- reanalyze_entry is the sharp one: its reset advances the generation, so the message it
-- replaces is precisely the stale delivery the guard exists to refuse.
--
-- submit_entry matters for the re-admit path rather than a first submission. A fresh entry
-- has no prior run to be stale against, but 20260729140001's idempotent replay re-admits a
-- FAILED entry by resetting its job -- which the 20260920000014 trigger turns into a new
-- generation -- and any message still queued for the previous one has to be refused.
--
-- The generation is read back from the pipeline_jobs row each function just wrote, in the
-- same transaction, so it is the number the claim will have to match. Doing it as a
-- subquery in the payload rather than a RETURNING into a new variable is deliberate: it
-- keeps this migration a localised expression change.
--
-- Generating from a live database is only as trustworthy as that database is fresh. The
-- first attempt at this migration was produced from a local stack that predated
-- 20260920000012, and it silently reverted reanalyze_entry to a body with no daily cap,
-- no account lock, and a reset back to attempt 0 -- undoing three fixes from this same
-- branch. The pgTAP suite caught it immediately, which is the only reason it is not in
-- this file. The generator now asserts that both bodies still contain the markers of the
-- migrations that most recently touched them before it will emit anything.
--
-- Both bodies below were GENERATED from pg_get_functiondef against the live definitions
-- and patched programmatically at the payload expression, not retyped. The header of
-- 20260920000014 records why: carrying a large function body forward by hand is exactly
-- how the GOO-594 account lock got dropped earlier in this same branch. Everything other
-- than the three jsonb_build_object calls is byte-identical to what was already deployed.
--
-- The 3-argument submit_entry overload is deliberately NOT redefined. It is a thin wrapper
-- that delegates to the 6-argument one, holds no pgmq.send of its own, and would only be
-- one more body to carry.
--
-- CREATE OR REPLACE preserves existing privileges, so the grants below re-assert the
-- current surface rather than change it -- stated explicitly because this repo requires a
-- function migration to say what the client roles hold.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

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

  -- Then lock the entry row before deciding the exemption: concurrent callers must
  -- observe the first retry changing failed to received, rather than all receiving a
  -- free retry.
  select status into v_status from public.entries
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

  update public.entries
    set status = 'received', analysis_error = null, analysis_error_code = null, updated_at = now()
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
    values (p_entry_id, v_uid, 'received', 'pending', 0, null)
  on conflict (entry_id) do update
    set stage = 'received', status = 'pending', error = null,
        attempt = public.pipeline_jobs.attempt + 1, updated_at = now();

  perform pgmq.send('entry_pipeline',
    jsonb_build_object(
        'entry_id', p_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = p_entry_id)
      ));
end;
$function$;

CREATE OR REPLACE FUNCTION public.submit_entry(p_transcript text, p_audio_duration numeric, p_prompt_id uuid, p_client_key text, p_subject_kind text DEFAULT NULL::text, p_subject_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  v_uid             uuid := auth.uid();
  v_sub             public.subscription_status;
  v_expires         timestamptz;
  v_trial           integer;
  v_subscribed      boolean;
  v_count           integer;
  v_entry_id        uuid;
  v_existing_status text;
  v_re_admit        boolean := false;
  -- GOO-630. True when the key came from the MCP connector, whose namespace is a
  -- server-minted 'mcp:' prefix no other surface can produce.
  v_mcp_key         boolean := btrim(p_client_key) like 'mcp:%';
  -- GOO-651. True when the caller holds a token minted by Supabase's OAuth server -- the
  -- ChatGPT connector's -- rather than a user session. Read from the signed JWT, so the
  -- caller can neither forge it nor strip it; v_mcp_key is only the caller's own claim.
  v_oauth_client    boolean := (auth.jwt() ->> 'client_id') is not null;
  v_today           date := current_date;
  c_trial_limit     constant integer := 5;
  c_daily_limit     constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- GOO-594: serialise against claim_anonymous_data before writing anything. Taken here rather
  -- than lower down so it covers the profiles upsert too, which is where a post-claim submit
  -- previously failed as a raw 23503.
  perform public.lock_account_for_write(v_uid);
  if not exists (select 1 from auth.users where id = v_uid) then
    -- The account was claimed and deleted while this request was in flight. Raised before any
    -- write, which is what lets the manifest mark this provesNoEntryRow.
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  if coalesce(btrim(p_transcript), '') = '' then
    raise exception 'empty_transcript' using errcode = '22023';
  end if;

  if coalesce(btrim(p_client_key), '') <> '' then
    -- Same reasoning as the audio path's lock, one key over: `v_re_admit` is derived from
    -- a non-locking SELECT, so without this a concurrent submit of the same client key
    -- could insert between the lookup and the assert, and the `_no_entry` suffix would
    -- state that no row exists at a moment when one does.
    --
    -- Lower stakes here — this path has no uploaded object, so no client deletes anything
    -- on the strength of it — but the suffix is defined as a PROOF and the client's
    -- whitelist keys on the code rather than on which RPC raised it. A code that is only
    -- true on one of its two call paths is the kind of claim this ticket exists to stop.
    -- It also makes the client-key replay genuinely idempotent under concurrency, which
    -- the lookup alone never was.
    perform pg_advisory_xact_lock(hashtextextended(v_uid::text || ':' || btrim(p_client_key), 0));

    select e.id, e.status
      into v_entry_id, v_existing_status
      from public.entries e
      where e.user_id = v_uid and e.client_submit_key = btrim(p_client_key);

    if v_entry_id is not null then
      -- GOO-630/651: the connector NEVER re-admits. The re-admit branch below rewrites
      -- an existing row in place -- transcript, subject, audio duration -- and /chatgpt
      -- tells users the connector cannot edit an entry. v_oauth_client is the guard that
      -- holds against a forged key; v_mcp_key alone was a string the caller chose.
      -- Returning the existing id keeps the call idempotent, the row untouched.
      if v_existing_status <> 'failed' or v_mcp_key or v_oauth_client then
        return v_entry_id;
      end if;
      v_re_admit := true;
    end if;
  end if;

  -- Validated HERE, not at the top of the function: above this point a replay of an
  -- already-admitted client key returns the existing entry with no side effects, and a
  -- retry must not start failing because it re-sent a subject the server now dislikes.
  -- Below this point the subject is about to be written, which is the only moment the
  -- check protects anything.
  --
  -- `v_re_admit` says which side of that line we are on, and it changes only the message
  -- (GOO-429). False means no row exists yet, so the codes carry `_no_entry` and the
  -- client may delete the audio it just uploaded. True means a failed row committed by an
  -- earlier transaction is about to be UPDATED with this subject — that update is as much
  -- an IDOR surface as the insert, so the check is just as strict here, but the client
  -- must keep the audio because that row already points at it.
  perform public.assert_subject_owned(p_subject_kind, p_subject_id, v_uid, v_re_admit);

  -- GOO-548: count non-whitespace tokens, after replay and ownership checks but before
  -- any write. Failed-entry re-admits also pass here; never erase their saved transcript.
  if (select count(*) from regexp_matches(p_transcript, '\S+', 'g')) < 5 then
    raise exception 'transcript_too_short' using errcode = '22023';
  end if;

  if not v_re_admit then
    insert into public.profiles (user_id) values (v_uid)
      on conflict (user_id) do nothing;

    select subscription_status, subscription_expires_at, trial_entries_used
      into v_sub, v_expires, v_trial
      from public.profiles where user_id = v_uid;

    v_subscribed := (v_sub in ('active', 'inGracePeriod'))
                    and (v_expires is null or v_expires > now());

    if not v_subscribed and v_trial >= c_trial_limit then
      raise exception 'trial_exhausted' using errcode = 'P0001';
    end if;

    insert into public.entries (user_id, transcript, audio_duration, status, client_submit_key,
                                subject_kind, subject_id)
      values (v_uid, btrim(p_transcript), p_audio_duration, 'received',
              nullif(btrim(p_client_key), ''), p_subject_kind, p_subject_id)
      on conflict (user_id, client_submit_key) where client_submit_key is not null
      do nothing
      returning id into v_entry_id;

    if v_entry_id is null then
      select e.id, e.status
        into v_entry_id, v_existing_status
        from public.entries e
        where e.user_id = v_uid and e.client_submit_key = btrim(p_client_key);
      if v_entry_id is null then
        raise exception 'entry_conflict_unresolved' using errcode = '40001';
      end if;
      -- GOO-630/651: the connector NEVER re-admits. The re-admit branch below rewrites
      -- an existing row in place -- transcript, subject, audio duration -- and /chatgpt
      -- tells users the connector cannot edit an entry. v_oauth_client is the guard that
      -- holds against a forged key; v_mcp_key alone was a string the caller chose.
      -- Returning the existing id keeps the call idempotent, the row untouched.
      if v_existing_status <> 'failed' or v_mcp_key or v_oauth_client then
        return v_entry_id;
      end if;
      v_re_admit := true;
    end if;
  end if;

  if v_re_admit then
    update public.entries
       set transcript = btrim(p_transcript),
           status = 'received',
           analysis_error = null,
           -- Cleared WITH the sentence, never after it. The pair going out of step is
           -- what GOO-430 exists to prevent: an entry retried after a timeout would
           -- carry no error while still saying `transcription_timeout`, which means "a
           -- late AssemblyAI webhook may overwrite this". Only expressible here because
           -- this migration was renumbered to run AFTER 20260812000002, which adds the
           -- column — at 0001 it did not exist yet.
           analysis_error_code = null,
           audio_duration = coalesce(p_audio_duration, audio_duration),
           -- Preserved as a PAIR when the caller sends neither, so a re-admit from an
           -- older build — which sends no subject at all — cannot erase the reference a
           -- newer one already stored. Not two independent coalesces: those could keep an
           -- old kind beside a new null id and violate the both-or-neither constraint.
           subject_kind = case when p_subject_kind is null and p_subject_id is null
                               then subject_kind else p_subject_kind end,
           subject_id   = case when p_subject_kind is null and p_subject_id is null
                               then subject_id   else p_subject_id   end,
           updated_at = now()
     where id = v_entry_id
       and user_id = v_uid
       and status = 'failed';

    if not found then
      select status into v_existing_status
        from public.entries where id = v_entry_id;
      if v_existing_status is distinct from 'failed' then
        return v_entry_id;
      end if;
      raise exception 'entry_readmit_failed' using errcode = '40001';
    end if;

    insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
      values (v_entry_id, v_uid, 'received', 'pending', 0, null)
    on conflict (entry_id) do update
      set stage = 'received', status = 'pending', attempt = 0, error = null,
          updated_at = now();

    if p_prompt_id is not null then
      update public.prompts
        set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
        where id = p_prompt_id and user_id = v_uid and status = 'open';
      if found then
        update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
      end if;
    end if;

    perform pgmq.send('entry_pipeline',
      jsonb_build_object(
        'entry_id', v_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = v_entry_id)
      ));

    return v_entry_id;
  end if;

  insert into public.rate_limits (user_id, bucket, count, day_key)
    values (v_uid, 'entries', 1, v_today)
  on conflict (user_id, bucket) do update
    set count   = case when public.rate_limits.day_key = v_today
                       then public.rate_limits.count + 1 else 1 end,
        day_key = v_today,
        updated_at = now()
  returning count into v_count;

  if v_count > c_daily_limit then
    raise exception 'daily_quota_exceeded' using errcode = 'P0001';
  end if;

  insert into public.pipeline_jobs (entry_id, user_id)
    values (v_entry_id, v_uid)
    on conflict (entry_id) do nothing;

  if p_prompt_id is not null then
    update public.prompts
      set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
      where id = p_prompt_id and user_id = v_uid and status = 'open';
    if found then
      update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
    end if;
  end if;

  perform pgmq.send('entry_pipeline',
    jsonb_build_object(
        'entry_id', v_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = v_entry_id)
      ));

  return v_entry_id;
end;
$function$;

revoke all     on function public.reanalyze_entry(uuid) from public, anon;
grant  execute on function public.reanalyze_entry(uuid) to authenticated;

revoke all     on function public.submit_entry(text, numeric, uuid, text, text, uuid)
  from public, anon;
grant  execute on function public.submit_entry(text, numeric, uuid, text, text, uuid)
  to authenticated;
