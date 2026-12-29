-- GOO-1019: server-side kill switches (replaces GOO-774's PostHog flags, which reach only users
-- who consented to analytics). Settable without a release, read by every client and by the
-- server paths old bundles still use.
--
-- Owner decisions (Nick, 2026-10-10):
--   * paywall off: every account is let through. The server's trial check (submit_entry,
--     submit_audio_entry) is skipped, and the app skips its paywall gate. Takes always save,
--     old bundles included.
--   * recording off: the app refuses new record starts. Server-side nothing changes, so queued
--     takes still upload and save.
--   * cloud_voice off: no audio goes to AssemblyAI. The app defers cloud transcription and keeps
--     the audio, as when offline; the transcribe edge function and the worker refuse too, for
--     old bundles (their consumers ship separately, after this).
--   * Fail-safe: the app keeps the last switches it read. With none read, cloud_voice counts as
--     off (the safety switch) and the paywall and recording as on. On the server a missing row
--     reads as on: rows are seeded here and flipped, never deleted.
--
-- WHAT IT ADDS
--   1. public.kill_switches (app, key, enabled, reason, updated_at), one row per app and key,
--      seeded for GoodParts with every feature on. RLS on, no policies; anon and authenticated
--      hold nothing; service_role may SELECT (the edge function's check) and nothing else, so a
--      leaked service key cannot flip a switch. Flipping is an operator UPDATE as postgres
--      (runbook: backend/docs/kill-switches.md).
--   2. public.current_kill_switches(p_app) for authenticated (anonymous sessions included):
--      every switch of that app as (key, enabled). The account is not an input; it is read only
--      to refuse a session without one and to assert the expected caller, like
--      current_security_notice.
--   3. private.feature_enabled(p_app, p_key): the server-side read, for the definer RPCs and
--      the worker (postgres). No client role and no service_role may call it.
--   4. submit_entry (6 arguments) and submit_audio_entry restated from pg_get_functiondef on a
--      freshly reset database (after 20261009001000), with only the trial condition changed:
--      it also requires private.feature_enabled('goodparts', 'paywall'). The 3-argument
--      submit_entry and the letter RPCs call these, so they follow.
--
-- The Supabase CLI applies this file statement by statement. Every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The switches --------------------------------------------------------------------------------

create table if not exists public.kill_switches (
  app text not null
    constraint kill_switches_app_check
      check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals')),
  key text not null
    constraint kill_switches_key_check check (key in ('paywall', 'recording', 'cloud_voice')),
  enabled boolean not null default true,
  -- Why it was flipped, for the next operator. Never shown to users.
  reason text
    constraint kill_switches_reason_check check (reason is null or char_length(reason) <= 500),
  updated_at timestamptz not null default now(),
  primary key (app, key)
);

alter table public.kill_switches enable row level security;
revoke all on table public.kill_switches from public, anon, authenticated, service_role;
grant select on table public.kill_switches to service_role;

comment on table public.kill_switches is
  'GOO-1019: server-side kill switches. enabled = false turns the feature off. Clients read '
  'through current_kill_switches; service_role may read; operators flip with an UPDATE as postgres '
  '(backend/docs/kill-switches.md).';

drop trigger if exists kill_switches_updated_at on public.kill_switches;
create trigger kill_switches_updated_at before update on public.kill_switches
  for each row execute function public.set_updated_at();

insert into public.kill_switches (app, key, enabled)
values ('goodparts', 'paywall', true), ('goodparts', 'recording', true), ('goodparts', 'cloud_voice', true)
on conflict (app, key) do nothing;

-- 2. The server-side read -------------------------------------------------------------------------

create or replace function private.feature_enabled(p_app text, p_key text)
returns boolean
language sql
stable
set search_path = ''
as $$
  -- A missing row is on: rows are seeded and flipped, never deleted, and a switch nobody set
  -- must not take a feature away.
  select coalesce((select s.enabled from public.kill_switches s where s.app = p_app and s.key = p_key), true)
$$;

revoke all on function private.feature_enabled(text, text) from public, anon, authenticated, service_role;

comment on function private.feature_enabled(text, text) is
  'GOO-1019: whether a feature is on, for definer RPCs and the worker. A missing row reads as on.';

-- 3. The client read ------------------------------------------------------------------------------

create or replace function public.current_kill_switches(p_app text default 'goodparts')
returns table (key text, enabled boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo856_app_arg constant boolean := private.require_app_arg(p_app);
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  return query
    select s.key, s.enabled from public.kill_switches s where s.app = coalesce(p_app, 'goodparts');
end;
$$;

comment on function public.current_kill_switches(text) is
  'GOO-1019: every kill switch of an app as (key, enabled). Empty for an app with none, which '
  'clients read as their defaults. Takes no account: auth.uid() only gates the call.';

revoke all on function public.current_kill_switches(text) from public, anon, authenticated, service_role;
grant execute on function public.current_kill_switches(text) to authenticated;

-- 4. The paywall switch in the trial gate ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.submit_entry(p_transcript text, p_audio_duration numeric, p_prompt_id uuid, p_client_key text, p_subject_kind text DEFAULT NULL::text, p_subject_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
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

    select e.id, e.status, e.deleting_at
      into v_entry_id, v_existing_status, v_deleting_at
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

    insert into public.entries (user_id, transcript, audio_duration, status, client_submit_key,
                                subject_kind, subject_id)
      values (v_uid, btrim(p_transcript), p_audio_duration, 'received',
              nullif(btrim(p_client_key), ''), p_subject_kind, p_subject_id)
      on conflict (user_id, client_submit_key) where client_submit_key is not null
      do nothing
      returning id into v_entry_id;

    if v_entry_id is null then
      select e.id, e.status, e.deleting_at
        into v_entry_id, v_existing_status, v_deleting_at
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


CREATE OR REPLACE FUNCTION public.submit_audio_entry(p_storage_path text, p_audio_duration numeric DEFAULT NULL::numeric, p_prompt_id uuid DEFAULT NULL::uuid, p_subject_kind text DEFAULT NULL::text, p_subject_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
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

  -- GOO-1040: the entry this object belonged to was deleted (delete_entry). Under the object
  -- lock and the account lock, before the replay lookup and the failed/OAuth re-admit branch:
  -- with the row gone the insert below would admit the deleted take again.
  if exists (select 1 from public.entry_deletions d
              where d.user_id = v_uid and d.audio_object_key = btrim(p_storage_path)) then
    raise exception 'entry_deleted' using errcode = 'P0001';
  end if;

  select e.id, e.status, e.deleting_at
    into v_entry_id, v_existing_status, v_deleting_at
    from public.entries e
    where e.user_id = v_uid and e.audio_object_key = btrim(p_storage_path);

  if v_entry_id is not null then
    if v_existing_status <> 'failed' or v_oauth_client then
      return v_entry_id;
    end if;
    if v_deleting_at is not null then
      -- GOO-1040: a delete of this entry has begun (begin_entry_delete). Re-admitting it would
      -- put it back in flight under the delete; the row still exists, so the audio is kept.
      raise exception 'entry_deleting' using errcode = 'P0001';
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

    insert into public.entries
        (user_id, transcript, audio_path, audio_object_key, audio_duration, status,
         subject_kind, subject_id)
      values (v_uid, null, btrim(p_storage_path), btrim(p_storage_path),
              p_audio_duration, 'transcribing', p_subject_kind, p_subject_id)
      on conflict (user_id, audio_object_key) where audio_object_key is not null
      do nothing
      returning id into v_entry_id;

    if v_entry_id is null then
      select e.id, e.status, e.deleting_at
        into v_entry_id, v_existing_status, v_deleting_at
        from public.entries e
        where e.user_id = v_uid and e.audio_object_key = btrim(p_storage_path);
      if v_entry_id is null then
        raise exception 'audio_entry_conflict_unresolved' using errcode = '40001';
      end if;
      if v_existing_status <> 'failed' or v_oauth_client then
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


reset statement_timeout;
reset lock_timeout;
