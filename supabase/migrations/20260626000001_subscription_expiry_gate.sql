-- Harden the submit_entry trial/subscription gate: a user counts as subscribed
-- only when their status is active/inGracePeriod AND the subscription has not
-- passed its expiry (a null expiry = lifetime). This is defense-in-depth around
-- the RevenueCat webhook: if an EXPIRATION event is ever missed or delayed, the
-- stored subscription_expires_at still lapses on its own, so a cancelled/expired
-- payer correctly falls back under the trial cap instead of bypassing it forever.

create or replace function public.submit_entry(
  p_transcript     text,
  p_audio_duration numeric default null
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
  if coalesce(btrim(p_transcript), '') = '' then
    raise exception 'empty_transcript' using errcode = '22023';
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

  -- Daily entry quota — a hard cost ceiling for everyone. Atomic upsert; the
  -- raise below rolls back the increment so a rejected attempt doesn't consume.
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

  -- Create the entry + idempotent job, then enqueue the worker.
  insert into public.entries (user_id, transcript, audio_duration, status)
    values (v_uid, btrim(p_transcript), p_audio_duration, 'received')
    returning id into v_entry_id;

  insert into public.pipeline_jobs (entry_id, user_id)
    values (v_entry_id, v_uid)
    on conflict (entry_id) do nothing;

  perform pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

  return v_entry_id;
end;
$$;

-- Re-affirm privileges so this migration is self-contained if ever replayed from
-- scratch (CREATE OR REPLACE preserves the existing ACL, but a fresh rebuild
-- would otherwise default to EXECUTE TO PUBLIC).
revoke all     on function public.submit_entry(text, numeric) from public, anon;
grant  execute on function public.submit_entry(text, numeric) to authenticated;
