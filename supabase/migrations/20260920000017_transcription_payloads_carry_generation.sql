-- Carry the job generation on transcription payloads too (GOO-659).
--
-- The entry_pipeline queue got this in 20260920000016. The transcription queue did not, and
-- its delivery-ceiling guard was left leaning on entries.status as a generation surrogate:
-- "still 'transcribing'" standing in for "still the run this message belongs to".
--
-- That surrogate breaks on exactly the path this function owns. submit_audio_entry re-admits
-- a FAILED audio entry, and doing so restores status = 'transcribing' and resets the job --
-- which the 20260920000014 trigger turns into a new generation. An old message still queued
-- for the previous run then matches the status predicate again and marks the freshly
-- re-admitted run failed before anything has processed it. The user retried, and the retry
-- is what killed it.
--
-- With a generation on the message, the ceiling decision can name the run it was actually
-- about, so a decision taken about a run that is already over cannot land on its replacement.
--
-- Generated from pg_get_functiondef and patched programmatically at the two payload
-- expressions, with the staleness assertions 20260920000016 records the reason for. Those
-- assertions earned their place again here: the first list of markers was copied from
-- submit_entry and tripped on client_submit_key, which this body has never contained --
-- a wrong guard caught as a failure rather than as a silently reverted function.
--
-- CREATE OR REPLACE preserves existing privileges; the grants below re-assert the current
-- surface rather than change it.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.submit_audio_entry(p_storage_path text, p_audio_duration numeric DEFAULT NULL::numeric, p_prompt_id uuid DEFAULT NULL::uuid, p_subject_kind text DEFAULT NULL::text, p_subject_id uuid DEFAULT NULL::uuid)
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
  -- GOO-651: an OAuth-client token (the ChatGPT connector's) never re-admits; see
  -- submit_entry. Here the re-admit also NULLs the transcript and takes the caller's
  -- subject, so a forged storage path could wipe a failed voice entry's words.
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
  if coalesce(btrim(p_storage_path), '') = '' then
    raise exception 'empty_storage_path' using errcode = '22023';
  end if;

  if not starts_with(btrim(p_storage_path), v_uid::text || '/') then
    raise exception 'storage_path_not_owned' using errcode = '42501';
  end if;

  -- Serialize admits per audio object, because the `_no_entry` codes are a PROOF and not
  -- merely a hint. The client deletes the object it just uploaded when it sees one, and
  -- the proof is "the lookup below found no row". Under READ COMMITTED that lookup
  -- describes the instant it ran: without this lock a concurrent admit for the same
  -- (user_id, audio_object_key) could commit between the lookup and the client acting on
  -- the rejection, and the client would then delete an object a committed row references.
  -- That is the one failure this manifest calls unacceptable — "a wrong true costs the
  -- user their recording".
  --
  -- Transaction-scoped, taken before the lookup and released on commit or abort, so the
  -- lookup, the re-admit decision and the insert are one indivisible unit per key. The key
  -- is the pair the proof is about, so contention only ever arises between two concurrent
  -- admits of the SAME object — which is a duplicate submission, never legitimate
  -- concurrency. It is the first lock taken and nothing else is held, so it cannot
  -- participate in a deadlock cycle.
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text || '/' || btrim(p_storage_path), 0));

  select e.id, e.status
    into v_entry_id, v_existing_status
    from public.entries e
    where e.user_id = v_uid and e.audio_object_key = btrim(p_storage_path);

  if v_entry_id is not null then
    if v_existing_status <> 'failed' or v_oauth_client then
      return v_entry_id;
    end if;
    v_re_admit := true;
  end if;

  -- After the replay return, for the same reason as submit_entry: a retry of an
  -- already-admitted storage path must keep returning the existing id rather than start
  -- raising over a subject. Note the scope of that: it is the replay RETURN above that
  -- writes nothing. The re-admit branch below very much does write the subject, so this
  -- check still has to run for it.
  --
  -- `v_re_admit` changes only the message (GOO-429). False means no row exists yet and the
  -- codes carry `_no_entry`, which is the client's proof that deleting the audio object it
  -- just uploaded strands nothing. True means a failed row already references that object.
  perform public.assert_subject_owned(p_subject_kind, p_subject_id, v_uid, v_re_admit);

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

    insert into public.entries
        (user_id, transcript, audio_path, audio_object_key, audio_duration, status,
         subject_kind, subject_id)
      values (v_uid, null, btrim(p_storage_path), btrim(p_storage_path),
              p_audio_duration, 'transcribing', p_subject_kind, p_subject_id)
      on conflict (user_id, audio_object_key) where audio_object_key is not null
      do nothing
      returning id into v_entry_id;

    if v_entry_id is null then
      select e.id, e.status
        into v_entry_id, v_existing_status
        from public.entries e
        where e.user_id = v_uid and e.audio_object_key = btrim(p_storage_path);
      if v_entry_id is null then
        raise exception 'audio_entry_conflict_unresolved' using errcode = '40001';
      end if;
      if v_existing_status <> 'failed' or v_oauth_client then
        return v_entry_id;
      end if;
      v_re_admit := true;
    end if;
  end if;

  if v_re_admit then
    update public.entries
       set status = 'transcribing',
           transcript = null,
           audio_path = btrim(p_storage_path),
           transcript_provider_id = null,
           analysis_error = null,
           -- Cleared WITH the sentence, never after it. The pair going out of step is
           -- what GOO-430 exists to prevent: an entry retried after a timeout would
           -- carry no error while still saying `transcription_timeout`, which means "a
           -- late AssemblyAI webhook may overwrite this". Only expressible here because
           -- this migration was renumbered to run AFTER 20260812000002, which adds the
           -- column — at 0001 it did not exist yet.
           analysis_error_code = null,
           audio_duration = coalesce(p_audio_duration, audio_duration),
           -- Preserved as a pair — see the same case expression in submit_entry.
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
      raise exception 'audio_entry_readmit_failed' using errcode = '40001';
    end if;

    insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
      values (v_entry_id, v_uid, 'transcribing', 'pending', 0, null)
    on conflict (entry_id) do update
      set stage = 'transcribing', status = 'pending', attempt = 0, error = null,
          updated_at = now();

    if p_prompt_id is not null then
      update public.prompts
        set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
        where id = p_prompt_id and user_id = v_uid and status = 'open';
      if found then
        update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
      end if;
    end if;

    perform pgmq.send('transcription',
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

  insert into public.pipeline_jobs (entry_id, user_id, stage)
    values (v_entry_id, v_uid, 'transcribing')
    on conflict (entry_id) do nothing;

  if p_prompt_id is not null then
    update public.prompts
      set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
      where id = p_prompt_id and user_id = v_uid and status = 'open';
    if found then
      update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
    end if;
  end if;

  perform pgmq.send('transcription',
    jsonb_build_object(
        'entry_id', v_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = v_entry_id)
      ));

  return v_entry_id;
end;
$function$;

revoke all     on function public.submit_audio_entry(text, numeric, uuid, text, uuid)
  from public, anon;
grant  execute on function public.submit_audio_entry(text, numeric, uuid, text, uuid)
  to authenticated;
