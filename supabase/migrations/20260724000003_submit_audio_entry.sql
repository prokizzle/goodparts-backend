-- submit_audio_entry: the audio-first admit path for long recordings. Same gates as
-- the LIVE submit_entry (SECURITY DEFINER) — that function has been redefined twice
-- since its original 20260621000002 migration: 20260626000001 hardened the
-- subscription gate to also check subscription_expires_at, and 20260627000001 added
-- p_prompt_id + prompt-answer linkage. This mirrors the definition installed by
-- 20260627000001 (the current live one), not the stale original. The one behavioral
-- difference: the transcript is not available yet at admit time — the entry is
-- created in 'transcribing' with the Storage object path instead of a transcript,
-- and the transcription worker (drainTranscription -> AssemblyAI webhook) fills in
-- the transcript before the entry enters the normal entry_pipeline. Client calls:
--   supabase.rpc('submit_audio_entry', { p_storage_path, p_audio_duration, p_prompt_id })
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings (which
-- migration-lint fails on), matching the idiom used across this repo's migrations
-- (e.g. 20260703000002_resolve_prompt.sql, 20260709000004_person_valence.sql). SET
-- LOCAL scopes both to this migration's transaction.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.submit_audio_entry(
  p_storage_path   text,
  p_audio_duration numeric default null,
  p_prompt_id      uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid          uuid := auth.uid();
  v_sub          public.subscription_status;
  v_expires      timestamptz;
  v_trial        integer;
  v_subscribed   boolean;
  v_count        integer;
  v_entry_id     uuid;
  v_today        date := current_date;
  c_trial_limit  constant integer := 5;
  c_daily_limit  constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if coalesce(btrim(p_storage_path), '') = '' then
    raise exception 'empty_storage_path' using errcode = '22023';
  end if;

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  select subscription_status, subscription_expires_at, trial_entries_used
    into v_sub, v_expires, v_trial
    from public.profiles where user_id = v_uid;

  -- Subscribed = active/grace AND not past expiry (null expiry = lifetime).
  v_subscribed := (v_sub in ('active', 'inGracePeriod'))
                  and (v_expires is null or v_expires > now());

  -- Trial / subscription gate (subscribed users skip the trial cap).
  if not v_subscribed and v_trial >= c_trial_limit then
    raise exception 'trial_exhausted' using errcode = 'P0001';
  end if;

  -- Daily entry quota — a hard cost ceiling for everyone, shared with submit_entry
  -- (bucket 'entries'). Atomic upsert; the raise below rolls back the increment so a
  -- rejected attempt doesn't consume.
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

  -- Create the entry (no transcript yet — the worker fills it in) + idempotent job,
  -- then enqueue the transcription worker.
  insert into public.entries (user_id, transcript, audio_path, audio_duration, status)
    values (v_uid, null, btrim(p_storage_path), p_audio_duration, 'transcribing')
    returning id into v_entry_id;

  insert into public.pipeline_jobs (entry_id, user_id, stage)
    values (v_entry_id, v_uid, 'transcribing')
    on conflict (entry_id) do nothing;

  -- If this entry answers a prompt of the user's, link it + mark the prompt
  -- answered so the pipeline / suggest stage can act on / retire it — same
  -- linkage submit_entry performs (20260627000001_prompt_loop.sql).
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

revoke all     on function public.submit_audio_entry(text, numeric, uuid) from public, anon;
grant  execute on function public.submit_audio_entry(text, numeric, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Security hardening: entries.audio_path / entries.transcript_provider_id must not
-- be directly client-writable. The transcription worker re-reads audio_path AT
-- PROCESS TIME using a service-role client that bypasses Storage RLS to download +
-- delete the object (worker/src/pipeline.ts processTranscription). Without this,
-- a client could UPDATE their own entry row to repoint audio_path at another
-- user's object key (public.entries had no column-level UPDATE grant narrowing
-- this — only the blanket `grant ... update ... on ... entries ... to
-- authenticated` from 20260621000001_init_schema.sql), making the worker fetch and
-- delete that other user's audio with a client that bypasses Storage RLS entirely.
--
-- A bare `revoke update (audio_path, transcript_provider_id) on table
-- public.entries from authenticated` is NOT sufficient on its own: Postgres grants
-- a column-level UPDATE check only when there is no covering table-level UPDATE
-- privilege — the two are not intersected, so as long as the blanket table-level
-- grant remains, a column-level revoke has no effect (verified empirically on this
-- branch: a column-scoped revoke left the update succeeding; a full table-level
-- revoke was required to actually deny it). This mirrors the profiles/insights
-- idiom already established in 20260621000001_init_schema.sql: REVOKE the
-- table-level UPDATE privilege first, then GRANT back only the columns that are
-- legitimately client-writable.
--
-- Audit of legitimate direct (non-RPC) client UPDATEs of entries, done for this
-- migration: none exist. Every entries mutation goes through a SECURITY DEFINER
-- RPC (submit_entry, submit_audio_entry, reanalyze_entry — all bypass the caller's
-- table grants) or the worker's service-role client (also bypasses grants and
-- RLS). The goodparts client (src/supabase/journal.ts) never calls
-- `.from('entries').update(...)` — the only direct client `.update()` anywhere in
-- that codebase targets `insights.is_read`. So there is no column to grant back;
-- the correct fix is to revoke ALL direct client UPDATE on entries, not just the
-- two flagged columns.
revoke update on table public.entries from authenticated;
