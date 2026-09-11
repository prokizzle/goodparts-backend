-- GOO-429 — let the client tell "no entry exists" from "an entry already does".
--
-- Renumbered from 20260812000001. GOO-430 (#120) merged first, which put 20260812000002
-- on master and left this file numbered BEHIND an applied migration — `supabase db push`
-- refuses that outright and applies nothing, so the branch was undeployable as numbered
-- despite every check being green. Nothing about the content changed in the renumber.
--
-- Running after 0002 also earns something: entries.analysis_error_code exists by the time
-- this executes, so the two re-admit branches below clear it alongside analysis_error.
-- They could not at 0001 — the column did not exist yet — which is the gap 0002's header
-- describes. That comment is now stale in one respect: it says this migration runs BEFORE
-- 0002 and therefore cannot clear the code. It runs after, and does. 0002 is left
-- unedited because it has landed.
--
-- `assert_subject_owned` is called from both admit RPCs at a point that is before the
-- insert but AFTER the idempotent-replay lookup. That position is deliberate and stays:
-- above it, a replay of an already-admitted key must return the existing id rather than
-- start raising over a subject; below it, the subject is about to be written — including
-- on the re-admit UPDATE, which stores caller-supplied subject_kind/subject_id and is
-- therefore exactly as much of an IDOR surface as the insert is. Validation must happen
-- on BOTH paths and this migration does not weaken it on either.
--
-- What changes is only the MESSAGE. The mobile client deletes a just-uploaded audio
-- object when the admit's rejection proves no entry row references it
-- (goodparts/src/services/audioCleanupPolicy.ts). Today all three subject rejections
-- carry the same code on both paths, so the client cannot distinguish:
--
--   fresh    (v_re_admit false) — no row exists, the object is safe to delete
--   re-admit (v_re_admit true)  — a FAILED row committed earlier already points at the
--                                 object; deleting it strands that entry on missing audio
--
-- Unable to tell them apart, the client keeps the audio in both cases, and the fresh case
-- leaks an orphaned object into a private bucket that has no sweeper. Direction of failure
-- is safe but it is retained voice audio the system intended to discard.
--
-- So the fresh path now raises `<code>_no_entry`. The client whitelists exactly those
-- three, and the un-suffixed codes keep meaning "an entry may exist, keep the audio".
-- The suffix is on the branch that is SAFE to act on rather than the dangerous one, so a
-- future caller that forgets this distinction fails closed: an unrecognized message keeps
-- the audio.
--
-- Nothing here changes which subjects are accepted, only what a rejection is called.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- assert_subject_owned — now told whether an entry already exists.
--
-- The 3-arg form is dropped rather than kept as an overload: a defaulted 4th argument
-- would make every existing 3-arg call ambiguous, and a silent default is the wrong
-- shape for a flag whose two values mean "safe to delete the user's audio" and "not".
-- Every call site states it.
drop function if exists public.assert_subject_owned(text, uuid, uuid);

create or replace function public.assert_subject_owned(
  p_kind         text,
  p_id           uuid,
  p_uid          uuid,
  p_entry_exists boolean
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ok     boolean;
  -- Suffixed when NO entry exists yet, because that is the case the caller may act on.
  v_suffix text := case when p_entry_exists then '' else '_no_entry' end;
begin
  if p_kind is null and p_id is null then
    return;
  end if;
  if p_kind is null or p_id is null then
    raise exception using message = 'subject_incomplete' || v_suffix, errcode = '22023';
  end if;

  case p_kind
    when 'insight' then
      select exists (select 1 from public.insights  where id = p_id and user_id = p_uid) into v_ok;
    when 'part' then
      select exists (select 1 from public.parts     where id = p_id and user_id = p_uid) into v_ok;
    when 'mention' then
      select exists (select 1 from public.persons   where id = p_id and user_id = p_uid) into v_ok;
    when 'entry' then
      select exists (select 1 from public.entries   where id = p_id and user_id = p_uid) into v_ok;
    else
      raise exception using message = 'subject_kind_unknown' || v_suffix, errcode = '22023';
  end case;

  if not v_ok then
    raise exception using message = 'subject_not_owned' || v_suffix, errcode = '42501';
  end if;
end;
$$;

revoke all on function public.assert_subject_owned(text, uuid, uuid, boolean) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Both admit RPCs, restated verbatim from 20260808000002 with one line changed each:
-- the assert now passes v_re_admit. Bodies are otherwise byte-identical.

create or replace function public.submit_entry(
  p_transcript     text,
  p_audio_duration numeric,
  p_prompt_id      uuid,
  p_client_key     text,
  p_subject_kind   text default null,
  p_subject_id     uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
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
  v_today           date := current_date;
  c_trial_limit     constant integer := 5;
  c_daily_limit     constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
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
      if v_existing_status <> 'failed' then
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
      if v_existing_status <> 'failed' then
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
      jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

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
    jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

  return v_entry_id;
end;
$$;

revoke all     on function public.submit_entry(text, numeric, uuid, text, text, uuid) from public, anon;
grant  execute on function public.submit_entry(text, numeric, uuid, text, text, uuid) to authenticated;

-- ---------------------------------------------------------------------------

create or replace function public.submit_audio_entry(
  p_storage_path   text,
  p_audio_duration numeric default null,
  p_prompt_id      uuid default null,
  p_subject_kind   text default null,
  p_subject_id     uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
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
  v_today           date := current_date;
  c_trial_limit     constant integer := 5;
  c_daily_limit     constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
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
    if v_existing_status <> 'failed' then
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
      if v_existing_status <> 'failed' then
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
      jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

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
    jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

  return v_entry_id;
end;
$$;

revoke all     on function public.submit_audio_entry(text, numeric, uuid, text, uuid) from public, anon;
grant  execute on function public.submit_audio_entry(text, numeric, uuid, text, uuid) to authenticated;
