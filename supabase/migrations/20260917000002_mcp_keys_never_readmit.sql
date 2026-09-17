-- GOO-630: an MCP-keyed submit can never re-admit an existing entry.
--
-- THE DEFECT. save_reflection forwarded the MODEL-CHOSEN idempotency_key straight through
-- as p_client_key. submit_entry resolves (user_id, client_submit_key) to an existing row
-- and, when that row's status is 'failed', takes a re-admit branch that UPDATEs it in
-- place -- transcript, status, analysis_error, audio_duration, subject_kind/subject_id --
-- re-enqueues the pipeline and may flip a prompt to 'answered'. A model that reused a key
-- could therefore edit an existing journal entry, which /chatgpt tells users cannot
-- happen.
--
-- The web layer now mints that key server-side and addresses it by CONTENT
-- (apps/goodparts-web/src/lib/reflections.ts), which stops a save resolving to a row
-- holding different words. This migration is the half of the fix that does not depend on
-- the web layer being the only caller.
--
-- WHY IT CANNOT LIVE IN TYPESCRIPT ALONE. The credential the connector holds is an
-- ordinary Supabase `authenticated` JWT, and submit_entry is granted to `authenticated`.
-- Anyone holding that token can POST directly to /rest/v1/rpc/submit_entry and skip
-- saveReflectionRpcArgs entirely. A bound that only exists in the request path the client
-- is asked to use is not a bound the server enforces, and /chatgpt's CANNOT list is
-- documented (content.ts) as stating only what the SERVER refuses.
--
-- WHAT THIS CHANGES. A client key beginning with 'mcp:' -- the namespace only the web
-- layer mints, and which the mobile app's `{jobId}-{createdAt}` keys can never match --
-- now returns the existing entry id instead of taking the re-admit branch. The call stays
-- idempotent; the stored row is simply never written.
--
-- WHY NO NEW ERROR CODE. Raising here would add a `raise` literal that
-- check-migration-hygiene.mjs requires be classified in BOTH admit-rejection manifests,
-- with a provesNoEntryRow/recoverable judgement that the app's audio-cleanup whitelist
-- reads. Returning the existing id needs none of that and is the same answer the
-- non-failed path already gives, so the client sees a shape it already handles.
--
-- THE MOBILE PATH IS UNTOUCHED. Its keys are `${jobId}-${createdAt}`, matching
-- /^[0-9]+-[0-9]+$/, so v_mcp_key is false for every one of them and the retry/re-admit
-- behaviour its pgTAP assertions pin is unchanged.
--
-- KNOWN RESIDUAL, deliberately not closed here: a holder of the connector's token can
-- still forge a MOBILE-shaped key and re-admit a mobile row. Closing that needs the
-- server to know which surface admitted a row (an entries.submit_surface column) rather
-- than inferring it from a string prefix. Filed as GOO-651; it predates this change.

-- Replacing a function takes an ACCESS EXCLUSIVE lock on it, and this one is on the admit
-- hot path, so fail fast rather than queue behind a live submit. Same bounds as
-- 20260917000001, which last replaced this same function.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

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
      -- GOO-630: an MCP-keyed submit NEVER re-admits. The re-admit branch below rewrites
      -- an existing row in place -- transcript, subject, audio duration -- and /chatgpt
      -- tells users the connector cannot edit an entry. Returning the existing id keeps
      -- the call idempotent while leaving the stored row untouched.
      if v_existing_status <> 'failed' or v_mcp_key then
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
      -- GOO-630: an MCP-keyed submit NEVER re-admits. The re-admit branch below rewrites
      -- an existing row in place -- transcript, subject, audio duration -- and /chatgpt
      -- tells users the connector cannot edit an entry. Returning the existing id keeps
      -- the call idempotent while leaving the stored row untouched.
      if v_existing_status <> 'failed' or v_mcp_key then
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
$function$

;
