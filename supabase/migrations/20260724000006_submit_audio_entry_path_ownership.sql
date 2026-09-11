-- Security fix (IDOR): submit_audio_entry (20260724000003) accepted an arbitrary
-- p_storage_path and stored it in entries.audio_path without verifying the path
-- belongs to the calling user. Because the RPC is SECURITY DEFINER, it bypasses the
-- entry-audio Storage RLS policies (20260724000002_entry_audio_bucket.sql) that
-- otherwise enforce (storage.foldername(name))[1] = auth.uid()::text. And because the
-- object key is '{uid}/{jobId}.wav' with jobId a monotonic per-device counter (not
-- random — see goodparts src/services/recording.ts nextJobId), an attacker who knows
-- another user's auth.uid() could submit 'entry-audio/{victim_uid}/3.wav' as their OWN
-- entry's audio_path. The transcription worker later re-reads entries.audio_path and
-- downloads AND DELETES that object using a service-role client that bypasses Storage
-- RLS entirely (worker/src/pipeline.ts processTranscription -> worker/src/storage.ts):
-- the victim's private (IFS/therapy journal) audio would be transcribed into the
-- attacker's entry (confidentiality breach) and the victim's recording deleted
-- (destructive). This migration closes that hole by rejecting any p_storage_path that
-- is not under the caller's own '<auth.uid()>/' prefix, checked immediately after the
-- auth check and before any side effect (no profile upsert, no rate-limit consumption,
-- no entries/pipeline_jobs row, no pgmq enqueue).
--
-- Matching is an anchored, literal prefix test via starts_with() — NOT `like`/regex —
-- so the uid can never be interpreted as a pattern. starts_with(a, b) is a plain byte
-- comparison of the leading length(b) bytes of a against b; it performs no wildcard or
-- metacharacter expansion on either argument. Requiring the exact literal
-- '<auth.uid()>/' (uid text + a literal slash) as that prefix rejects every hostile
-- shape considered:
--   * '<victim_uid>/x.wav'                   -> prefix is the victim's uid, not the
--                                                caller's -> rejected.
--   * '../<victim_uid>/x.wav'                -> does not start with the caller's uid
--                                                at all -> rejected.
--   * '<caller_uid_lookalike>.../x.wav' (a    -> starts_with compares the FULL
--     longer string that merely begins with      '<uid>/' literal (uid length + 1
--     the caller's uid but continues with         bytes including the slash), so any
--     extra characters before the slash)          extra character before the slash
--                                                  makes the comparison fail ->
--                                                  rejected.
--   * a bare filename with no '/' at all      -> can never equal a prefix that ends in
--     ('x.wav')                                  '/' -> rejected.
--   * 'other_uid/{caller_uid}.wav' (contains  -> starts_with only inspects the leading
--     the caller's uid, but not as the           bytes; the caller's uid appearing
--     leading path segment)                      later in the string does not satisfy
--                                                 a *leading*-prefix test -> rejected.
-- Legitimate paths are unaffected: '<caller_uid>/<jobId>.wav' and any deeper nesting
-- under the caller's own prefix ('<caller_uid>/sub/dir/x.wav') both start with the
-- literal '<caller_uid>/' and are accepted.
--
-- Everything else about the function is carried over verbatim from
-- 20260724000003_submit_audio_entry.sql: the trial/subscription gate (including the
-- subscription_expires_at hardening), the daily-quota rate_limits upsert and its
-- rollback-on-raise behavior, the p_prompt_id prompt-linkage block, the 'transcribing'
-- insert shape, the idempotent pipeline_jobs insert, the pgmq.send('transcription', ...)
-- payload, search_path, security definer, and the trailing revoke/grant. Only the new
-- ownership check (and this header) were added.
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings (which
-- migration-lint fails on), matching the idiom used across this repo's migrations
-- (e.g. 20260703000002_resolve_prompt.sql) and the sibling
-- 20260724000007_reconcile_require_provider_submitted.sql. SET LOCAL scopes both to
-- this migration's transaction.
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

  -- IDOR fix: the storage path must live under the caller's own uid prefix. Checked
  -- before any side effect (no profile upsert, no rate-limit consumption, no
  -- entries/pipeline_jobs row, no pgmq enqueue) — see the migration header for the
  -- exact matching rationale.
  if not starts_with(btrim(p_storage_path), v_uid::text || '/') then
    raise exception 'storage_path_not_owned' using errcode = '42501';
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
