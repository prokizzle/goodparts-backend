-- Record what a reflection was about, on the entry itself (GOO-375).
--
-- Reflecting is being generalised client-side from insights to parts, mentions and
-- entries. That raised a fork the ticket assumed away: it supposed an insight
-- reflection already rode the prompt-id path, so a part reflection could reuse it by
-- minting a prompt row. It does not. RecordModal passes `beginRecord(null)` — a
-- reflection is submitted with p_prompt_id null and lands indistinguishable from a
-- free take. There is nothing to reuse, so minting a prompt row would have been new
-- behaviour for insights too, and the ticket separately requires insight reflection to
-- be unchanged.
--
-- So the subject goes on the entry. An entry records what it was about; it does not
-- pretend the user answered a prompt that was never shown to them in a carousel.
--
-- SHAPE
--
-- Two nullable columns, no default and no backfill: metadata-only, no table rewrite.
-- Every entry written before this migration is a free take or a prompt answer, and
-- null on both columns says exactly that.
--
-- Constrained both-or-neither, because a kind without an id names nothing and an id
-- without a kind does not say which table to look in. The kind list is closed to the
-- four ReflectSubject variants the client can produce.
--
-- NOT indexed. The obvious query — "entries about this part" — has no caller yet, and
-- entries is small enough that adding an unused index now would cost a lock for a read
-- path nobody has written. Add it with the feature that needs it.
--
-- OWNERSHIP
--
-- subject_id is a client-supplied uuid, so it is validated against the caller's own
-- rows before it is stored (assert_subject_owned below). Without that check a user
-- could label their entry with another user's part id. Nothing reads these columns
-- yet, which is precisely why the check belongs here — the read that trusts them
-- later will not know to re-validate.
--
-- No foreign key: the referenced table varies by kind, and a subject that is later
-- deleted (a part merged away, an entry removed) should leave the reflection standing
-- with a dangling reference rather than cascade into deleting the user's journal entry.
--
-- SIGNATURES
--
-- Both admit RPCs gain the two parameters, defaulted, and the old signatures are
-- dropped in the same transaction. Keeping both would leave two candidates for a
-- 4-argument named call; dropping the old one leaves exactly one, and PostgREST fills
-- the new parameters from their defaults. Builds already in TestFlight keep working
-- unchanged — that is the reason for the defaults, not tidiness.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.entries add column if not exists subject_kind text;
alter table public.entries add column if not exists subject_id   uuid;

comment on column public.entries.subject_kind is
  'What this entry was a reflection on: insight | part | mention | entry. Null = free take or prompt answer (GOO-375).';
comment on column public.entries.subject_id is
  'Id of the subject named by subject_kind, in the caller''s own rows. Validated at admit time; deliberately not a foreign key (GOO-375).';

alter table public.entries drop constraint if exists entries_subject_both_or_neither;
alter table public.entries add constraint entries_subject_both_or_neither
  check ((subject_kind is null) = (subject_id is null)) not valid;

alter table public.entries drop constraint if exists entries_subject_kind_known;
alter table public.entries add constraint entries_subject_kind_known
  check (subject_kind is null or subject_kind in ('insight', 'part', 'mention', 'entry')) not valid;

-- Left NOT VALID, deliberately, and not validated in a follow-up migration either.
--
-- NOT VALID skips the scan at ADD time but still enforces the constraint on every row
-- written from here on, which is the entire guarantee wanted. The columns are new, so
-- every existing row is null on both and there is no historical data a scan could find
-- fault with. Validating would take a lock to confirm something the schema already
-- implies — squawk's constraint-missing-not-valid flags doing it in this transaction,
-- and doing it in a separate one would be ceremony for the same nothing.

-- ---------------------------------------------------------------------------
-- Subject ownership check, shared by both admit paths.
--
-- SECURITY DEFINER because it reads four tables the caller may not select from
-- directly, and it is called from inside functions that are already definer-rights.
-- It takes the uid as an argument rather than reading auth.uid() so it cannot
-- disagree with the caller about whose entry is being written.
--
-- Raises rather than returning false: every call site would otherwise have to remember
-- to check, and a forgotten check here silently stores an unowned reference.
create or replace function public.assert_subject_owned(
  p_kind text,
  p_id   uuid,
  p_uid  uuid
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ok boolean;
begin
  if p_kind is null and p_id is null then
    return;
  end if;
  if p_kind is null or p_id is null then
    raise exception 'subject_incomplete' using errcode = '22023';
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
      raise exception 'subject_kind_unknown' using errcode = '22023';
  end case;

  if not v_ok then
    raise exception 'subject_not_owned' using errcode = '42501';
  end if;
end;
$$;

revoke all     on function public.assert_subject_owned(text, uuid, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- submit_entry: same body as 20260729140001, plus the subject.
--
-- The subject is validated once up front, before any insert, so a bad reference
-- fails without consuming quota or creating a row. It is then written in the same
-- statement that creates (or re-admits) the entry — never as a follow-up UPDATE,
-- because direct client UPDATE on entries is revoked and a separate definer update
-- would be a second place for the two columns to drift apart.
--
-- The idempotent-replay path deliberately does NOT write the subject: replay returns
-- the existing entry with no side effects, and re-labelling an already-admitted entry
-- from a retry is a side effect.
drop function if exists public.submit_entry(text, numeric, uuid, text);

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
  perform public.assert_subject_owned(p_subject_kind, p_subject_id, v_uid);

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

-- Repoint the three-argument delegator at the new signature.
--
-- This is NOT optional cleanup. submit_entry(text, numeric, uuid) is a `language sql`
-- wrapper whose body is literally
--   select public.submit_entry(p_transcript, p_audio_duration, p_prompt_id, null::text);
-- — the four-argument form dropped above. Postgres records no dependency from a SQL
-- function body onto the function it calls, so the DROP succeeded silently and left the
-- delegator raising "function does not exist" at call time. Nothing in the app calls it
-- today, but a migration that leaves a callable function permanently broken is a trap for
-- whoever finds it next, and the failure would surface as a runtime error rather than a
-- migration one.
--
-- Kept rather than dropped because dropping it is a separate decision with its own
-- blast radius: it takes no idempotency key, so anything that DID reach it would lose
-- replay protection. Repointing it is the change this migration owes; removing it is a
-- change someone should make deliberately.
create or replace function public.submit_entry(
  p_transcript     text,
  p_audio_duration numeric default null,
  p_prompt_id      uuid default null
) returns uuid
language sql
security definer
set search_path = public, pgmq, extensions
as $$
  select public.submit_entry(p_transcript, p_audio_duration, p_prompt_id, null::text,
                             null::text, null::uuid);
$$;

revoke all     on function public.submit_entry(text, numeric, uuid) from public, anon;
grant  execute on function public.submit_entry(text, numeric, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- submit_audio_entry: the same two parameters, for the audio-first path. A long
-- reflection goes up as audio, so leaving this one behind would make the subject
-- depend on how long the user spoke.
drop function if exists public.submit_audio_entry(text, numeric, uuid);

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
  -- already-admitted storage path must keep returning the existing id rather than
  -- start raising because of a subject that is never written on that path.
  perform public.assert_subject_owned(p_subject_kind, p_subject_id, v_uid);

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
