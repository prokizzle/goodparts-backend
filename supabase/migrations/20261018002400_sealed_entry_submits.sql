-- GOO-1121 11b-1 — the entry submits take sealed forms from the vault (decision 031 step 11b).
--
-- WHY
--   Step 15 drops the plaintext content columns. Before it, every RPC that writes content from
--   client input has to store the sealed value too, which only the vault can compute: SQL holds no
--   keys. Today submit_entry, submit_letter_entry and submit_audio_letter_entry write the transcript
--   and the letter's addressee in plaintext alone, and the step-6 sealer seals them later. GOO-1032's
--   vault routes call them; 11b-4 moves those routes onto the forms added here.
--
-- WHAT THIS DOES
--   * submit_entry_sealed, submit_letter_entry_sealed and submit_audio_letter_entry_sealed: their
--     plaintext twins' bodies, plus the sealed forms. SQL still writes every plaintext column from
--     the plaintext inputs (step-10 rule); the sealed transcript and the sealed addressee are stored
--     as the vault sent them, in the same statement, so the seal guard keeps them. A new row takes
--     the form's key version; a failed row re-admitted keeps its own, and a form under any other
--     version is 40001 stale_key_version (the vault reloads and retries). A replay returns the
--     stored entry untouched, as before, and the sealed values sent with it are unused.
--   * The addressee SQL resolves from the roster, under the account lock, must be the one the vault
--     sealed: a letter also sends it in plaintext, and any difference (a rename between the vault's
--     read and the lock) is 40001 stale_letter_addressee. A self letter has no addressee, so a sealed
--     one is refused. That plaintext echo goes at step 15 with the plaintext columns (decision 031,
--     plan item 15), as PR4a's p_name_aliases does.
--   * A sealed form is all or nothing: a key version and every value it implies, else
--     22023 sealed_form_incomplete. The helpers are GOO-1145 PR4a's.
--   * Granted to authenticated only; each checks the app first (GOO-856). New names, not
--     overloads: PostgREST picks a function by its argument names.
--   * submit_entry (six arguments), submit_letter_entry and submit_audio_letter_entry call their
--     sealed twin with no sealed form. Same signatures, grants and behaviour; the three-argument
--     submit_entry still calls the six-argument one. submit_audio_entry needs no form: it writes a
--     storage path only, and the transcript comes from the worker.
--
--   Own-row mismatch stays accepted until step 17: a caller of PostgREST can store sealed values
--   that do not match its own plaintext (decision 031, compliance residual list).
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing calls the sealed forms until 11b-4's routes, and the vault is off in production. The
--   twins behave as before: the deployed app and worker see no change.

set lock_timeout = '5s';
set statement_timeout = '60s';

do $$
begin
  if to_regprocedure('private.sealed_form(integer, boolean, boolean)') is null
     or to_regprocedure('private.assert_key_version(integer, integer)') is null then
    raise exception 'GOO-1121 11b-1 needs GOO-1145 PR4a''s sealed-form helpers applied first';
  end if;
end
$$;

-- ---- submit_entry_sealed --------------------------------------------------------------------------

create or replace function public.submit_entry_sealed(
  p_transcript text, p_audio_duration numeric, p_prompt_id uuid, p_client_key text,
  p_subject_kind text, p_subject_id uuid,
  p_key_version integer, p_transcript_enc bytea)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid             uuid := auth.uid();
  v_sub             public.subscription_status;
  v_expires         timestamptz;
  v_trial           integer;
  v_in_flight       integer;
  v_subscribed      boolean;
  v_count           integer;
  v_entry_id        uuid;
  v_existing_status text;
  v_re_admit        boolean := false;
  v_deleting_at     timestamptz;
  v_row_version     integer;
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
  -- GOO-1121: the vault's sealed transcript, under one key version.
  v_sealed          boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  v_sealed := private.sealed_form(p_key_version, p_transcript_enc is not null, p_transcript_enc is not null);
  -- GOO-594: serialise against claim_anonymous_data before writing anything. Taken here rather
  -- than lower down so it covers the profiles upsert too, which is where a post-claim submit
  -- previously failed as a raw 23503.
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

    -- GOO-1040: this key's entry was deleted (delete_entry). Checked under the key lock and
    -- the account lock, BEFORE the replay lookup and so before the failed, MCP and OAuth
    -- re-admit branches: with the row gone, the lookup would find nothing and the insert
    -- below would admit the deleted take again as a new entry.
    if exists (select 1 from public.entry_deletions d
                where d.user_id = v_uid and d.client_submit_key = btrim(p_client_key)) then
      raise exception 'entry_deleted' using errcode = 'P0001';
    end if;

    select e.id, e.status, e.deleting_at, e.key_version
      into v_entry_id, v_existing_status, v_deleting_at, v_row_version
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
      if v_deleting_at is not null then
        -- GOO-1040: a delete of this entry has begun (begin_entry_delete). Re-admitting it would
        -- put it back in flight under the delete; the row still exists, so the audio is kept.
        raise exception 'entry_deleting' using errcode = 'P0001';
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

  -- GOO-1121: a failed row keeps its key version; a form under another is refused (rule C).
  if v_sealed and v_re_admit then
    perform private.assert_key_version(p_key_version, v_row_version);
  end if;

  if not v_re_admit then
    insert into public.profiles (user_id) values (v_uid)
      on conflict (user_id) do nothing;

    -- GOO-767: trial_entries_used counts only takes the worker has finished and charged
    -- (chargeTrialOnce, at completion), so a take admitted while earlier ones were still in
    -- the pipeline passed the gate below on a count that left them out. v_in_flight holds
    -- those against the trial too: this account's takes (imports are exempt, 017) that
    -- are not charged yet and not failed. A failed take never uses the trial; 'enriched'
    -- stays in because the worker marks a take enriched before it charges it.
    --
    -- Read in the SAME statement as the counter. chargeTrialOnce stamps trial_counted_at
    -- and increments trial_entries_used in one transaction, and one snapshot sees both
    -- halves or neither, so a charge landing now moves a take from one term to the other
    -- without changing the sum. The account lock above orders this against every other
    -- admit, so the take a concurrent admit just committed is already counted here.
    select subscription_status, subscription_expires_at, trial_entries_used,
           (select count(*)::integer
              from public.entries e
             where e.user_id = v_uid
               and e.source = 'take'
               and e.trial_counted_at is null
               and e.status <> 'failed')
      into v_sub, v_expires, v_trial, v_in_flight
      from public.profiles where user_id = v_uid;

    -- GOO-764: a NULL status is an account that has never subscribed. Without the coalesce
    -- the IN is NULL for it, the whole condition below is NULL, plpgsql reads that as false,
    -- and trial_exhausted is never raised.
    v_subscribed := coalesce(v_sub in ('active', 'inGracePeriod'), false)
                    and (v_expires is null or v_expires > now());

    -- GOO-1019: the paywall kill switch. Off lets every account past the trial; on (or no row) is
    -- the trial as before.
    if not v_subscribed and v_trial + v_in_flight >= c_trial_limit
       and private.feature_enabled('goodparts', 'paywall') then
      raise exception 'trial_exhausted' using errcode = 'P0001';
    end if;

    -- GOO-1121: the vault's sealed transcript in the same statement as the plaintext, under the
    -- form's key version. Without a form the row has no sealed value and no version, as before.
    insert into public.entries (user_id, transcript, audio_duration, status, client_submit_key,
                                subject_kind, subject_id, transcript_enc, key_version)
      values (v_uid, btrim(p_transcript), p_audio_duration, 'received',
              nullif(btrim(p_client_key), ''), p_subject_kind, p_subject_id,
              case when v_sealed then p_transcript_enc end, case when v_sealed then p_key_version end)
      on conflict (user_id, client_submit_key) where client_submit_key is not null
      do nothing
      returning id into v_entry_id;

    if v_entry_id is null then
      select e.id, e.status, e.deleting_at, e.key_version
        into v_entry_id, v_existing_status, v_deleting_at, v_row_version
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
      if v_deleting_at is not null then
        -- GOO-1040: a delete of this entry has begun (begin_entry_delete). Re-admitting it would
        -- put it back in flight under the delete; the row still exists, so the audio is kept.
        raise exception 'entry_deleting' using errcode = 'P0001';
      end if;
      v_re_admit := true;
      -- GOO-1121: the row a concurrent submit won is re-admitted below; its version holds.
      if v_sealed then
        perform private.assert_key_version(p_key_version, v_row_version);
      end if;
    end if;
  end if;

  if v_re_admit then
    update public.entries
       set transcript = btrim(p_transcript),
           -- GOO-1121: the sealed transcript with the plaintext, so the seal guard keeps it. Without
           -- a form the guard drops the stale copy, as before.
           transcript_enc = case when v_sealed then p_transcript_enc else transcript_enc end,
           key_version    = case when v_sealed then p_key_version else key_version end,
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

revoke all on function public.submit_entry_sealed(text, numeric, uuid, text, text, uuid, integer, bytea) from public, anon, service_role;
grant execute on function public.submit_entry_sealed(text, numeric, uuid, text, text, uuid, integer, bytea) to authenticated;
comment on function public.submit_entry_sealed(text, numeric, uuid, text, text, uuid, integer, bytea) is
  'submit_entry with the vault''s sealed transcript, under the form''s key version for a new take and the '
  'row''s for a re-admitted one (GOO-1121, decision 031 step 11b).';

create or replace function public.submit_entry(p_transcript text, p_audio_duration numeric, p_prompt_id uuid,
                                               p_client_key text, p_subject_kind text default null,
                                               p_subject_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-1121: one body; this is the plaintext call, with no sealed form.
  return public.submit_entry_sealed(p_transcript, p_audio_duration, p_prompt_id, p_client_key,
                                    p_subject_kind, p_subject_id, null, null);
end;
$function$;

-- ---- the letter addressee's sealed copy ------------------------------------------------------------

-- The letter's sealed addressee is complete, and the one SQL resolved. A self letter has none.
create or replace function private.assert_sealed_addressee(p_resolved text, p_sealed_echo text, p_enc bytea)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_resolved is null then
    if p_enc is not null or p_sealed_echo is not null then
      raise exception 'sealed_form_incomplete' using errcode = '22023';
    end if;
    return;
  end if;
  if p_enc is null or p_sealed_echo is null then
    raise exception 'sealed_form_incomplete' using errcode = '22023';
  end if;
  if p_sealed_echo <> p_resolved then
    raise exception 'stale_letter_addressee' using errcode = '40001';
  end if;
end;
$$;
revoke all on function private.assert_sealed_addressee(text, text, bytea) from public, anon, authenticated, service_role;

-- ---- submit_letter_entry_sealed --------------------------------------------------------------------

create or replace function public.submit_letter_entry_sealed(
  p_transcript text, p_audio_duration numeric, p_prompt_id uuid, p_client_key text,
  p_subject_kind text, p_subject_id uuid,
  p_letter_kind text, p_letter_part_id uuid, p_letter_person_id uuid, p_letter_name text,
  p_key_version integer, p_transcript_enc bytea, p_letter_addressee_name_enc bytea, p_letter_addressee_name text)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid      uuid := auth.uid();
  v_entry_id uuid;
  v_existing text;
  v_written_now boolean;
  v_name     text;
  -- GOO-1121: the sealed transcript and addressee come together, under one key version.
  -- submit_entry_sealed requires the transcript; whether the letter has an addressee at all is known
  -- once SQL has resolved it.
  v_sealed   boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  v_sealed := private.sealed_form(
    p_key_version, true,
    num_nonnulls(p_transcript_enc, p_letter_addressee_name_enc, p_letter_addressee_name) > 0);

  v_entry_id := public.submit_entry_sealed(p_transcript, p_audio_duration, p_prompt_id, p_client_key,
                                           p_subject_kind, p_subject_id,
                                           case when v_sealed then p_key_version end,
                                           case when v_sealed then p_transcript_enc end);

  -- A replay of an entry that already has its letter returns it untouched: a retry is not a
  -- correction, and must not start failing over an addressee the roster has since lost. So does a
  -- replay of an entry an EARLIER transaction wrote without one (a plain fallback whose response
  -- was lost): that entry is already queued, perhaps already reflected, and stamping a letter on it
  -- now would give the worker a letter it never saw. Only a row this transaction inserted, or
  -- re-admitted from failed, is stamped: now() is the transaction's start, and both paths set
  -- created_at or updated_at to it.
  select e.letter_kind, (e.created_at = now() or e.updated_at = now())
    into v_existing, v_written_now
    from public.entries e
   where e.id = v_entry_id and e.user_id = v_uid;
  if v_existing is not null or not coalesce(v_written_now, false) then
    return v_entry_id;
  end if;

  v_name := public.assert_letter_addressee(p_letter_kind, p_letter_part_id, p_letter_person_id,
                                           p_letter_name, v_uid);
  -- GOO-1121: the sealed addressee is the one resolved, else the vault re-reads and retries.
  if v_sealed then
    perform private.assert_sealed_addressee(v_name, p_letter_addressee_name, p_letter_addressee_name_enc);
  end if;

  update public.entries
     set letter_kind           = p_letter_kind,
         letter_part_id        = p_letter_part_id,
         letter_person_id      = p_letter_person_id,
         letter_addressee_name = v_name,
         -- GOO-1121: with its sealed copy, under the version the take was just written under.
         letter_addressee_name_enc = case when v_sealed then p_letter_addressee_name_enc else letter_addressee_name_enc end
   where id = v_entry_id
     and user_id = v_uid
     and letter_kind is null;

  return v_entry_id;
end;
$function$;

revoke all on function public.submit_letter_entry_sealed(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text, integer, bytea, bytea, text)
  from public, anon, service_role;
grant execute on function public.submit_letter_entry_sealed(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text, integer, bytea, bytea, text)
  to authenticated;
comment on function public.submit_letter_entry_sealed(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text, integer, bytea, bytea, text) is
  'submit_letter_entry with the vault''s sealed transcript and addressee, under the take''s key version '
  '(GOO-1121, decision 031 step 11b). p_letter_addressee_name is the addressee sealed, refused with '
  'stale_letter_addressee unless it is the one resolved.';

create or replace function public.submit_letter_entry(
  p_transcript text, p_audio_duration numeric, p_prompt_id uuid, p_client_key text,
  p_subject_kind text, p_subject_id uuid, p_letter_kind text,
  p_letter_part_id uuid default null, p_letter_person_id uuid default null, p_letter_name text default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-1121: one body; this is the plaintext call, with no sealed form.
  return public.submit_letter_entry_sealed(p_transcript, p_audio_duration, p_prompt_id, p_client_key,
                                           p_subject_kind, p_subject_id, p_letter_kind, p_letter_part_id,
                                           p_letter_person_id, p_letter_name, null, null, null, null);
end;
$function$;

-- ---- submit_audio_letter_entry_sealed --------------------------------------------------------------

create or replace function public.submit_audio_letter_entry_sealed(
  p_storage_path text, p_audio_duration numeric, p_prompt_id uuid, p_subject_kind text, p_subject_id uuid,
  p_letter_kind text, p_letter_part_id uuid, p_letter_person_id uuid, p_letter_name text,
  p_key_version integer, p_letter_addressee_name_enc bytea, p_letter_addressee_name text)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid      uuid := auth.uid();
  v_entry_id uuid;
  v_existing text;
  v_written_now boolean;
  v_row_version integer;
  v_name     text;
  -- GOO-1121: the sealed addressee, under one key version; the transcript comes from the worker.
  v_sealed   boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  v_sealed := private.sealed_form(
    p_key_version, true, num_nonnulls(p_letter_addressee_name_enc, p_letter_addressee_name) > 0);

  v_entry_id := public.submit_audio_entry(p_storage_path, p_audio_duration, p_prompt_id,
                                          p_subject_kind, p_subject_id);

  select e.letter_kind, (e.created_at = now() or e.updated_at = now()), e.key_version
    into v_existing, v_written_now, v_row_version
    from public.entries e
   where e.id = v_entry_id and e.user_id = v_uid;
  if v_existing is not null or not coalesce(v_written_now, false) then
    return v_entry_id;
  end if;

  v_name := public.assert_letter_addressee(p_letter_kind, p_letter_part_id, p_letter_person_id,
                                           p_letter_name, v_uid);
  -- GOO-1121: the sealed addressee is the one resolved, under the row's version or none.
  if v_sealed then
    perform private.assert_sealed_addressee(v_name, p_letter_addressee_name, p_letter_addressee_name_enc);
    perform private.assert_key_version(p_key_version, v_row_version);
  end if;

  update public.entries
     set letter_kind           = p_letter_kind,
         letter_part_id        = p_letter_part_id,
         letter_person_id      = p_letter_person_id,
         letter_addressee_name = v_name,
         -- GOO-1121: with its sealed copy; a row with nothing sealed yet takes the form's version.
         letter_addressee_name_enc = case when v_sealed then p_letter_addressee_name_enc else letter_addressee_name_enc end,
         key_version = case when v_sealed and v_name is not null then p_key_version else key_version end
   where id = v_entry_id
     and user_id = v_uid
     and letter_kind is null;

  return v_entry_id;
end;
$function$;

revoke all on function public.submit_audio_letter_entry_sealed(text, numeric, uuid, text, uuid, text, uuid, uuid, text, integer, bytea, text)
  from public, anon, service_role;
grant execute on function public.submit_audio_letter_entry_sealed(text, numeric, uuid, text, uuid, text, uuid, uuid, text, integer, bytea, text)
  to authenticated;
comment on function public.submit_audio_letter_entry_sealed(text, numeric, uuid, text, uuid, text, uuid, uuid, text, integer, bytea, text) is
  'submit_audio_letter_entry with the vault''s sealed addressee, under the take''s key version (GOO-1121, '
  'decision 031 step 11b). p_letter_addressee_name is the addressee sealed, refused with '
  'stale_letter_addressee unless it is the one resolved.';

create or replace function public.submit_audio_letter_entry(
  p_storage_path text, p_audio_duration numeric, p_prompt_id uuid, p_subject_kind text, p_subject_id uuid,
  p_letter_kind text, p_letter_part_id uuid default null, p_letter_person_id uuid default null,
  p_letter_name text default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-1121: one body; this is the plaintext call, with no sealed form.
  return public.submit_audio_letter_entry_sealed(p_storage_path, p_audio_duration, p_prompt_id, p_subject_kind,
                                                 p_subject_id, p_letter_kind, p_letter_part_id, p_letter_person_id,
                                                 p_letter_name, null, null, null);
end;
$function$;

revoke all on function public.submit_entry(text, numeric, uuid, text, text, uuid) from public, anon;
revoke all on function public.submit_letter_entry(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text) from public, anon;
revoke all on function public.submit_audio_letter_entry(text, numeric, uuid, text, uuid, text, uuid, uuid, text) from public, anon;

reset statement_timeout;
reset lock_timeout;
