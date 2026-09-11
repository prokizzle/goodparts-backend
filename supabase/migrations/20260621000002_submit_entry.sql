-- submit_entry: the server-side "admit" path. Runs the trial/subscription gate
-- and the daily entry quota un-bypassably (SECURITY DEFINER), then atomically
-- creates the entry + an idempotent pipeline job and enqueues the external
-- worker via pgmq — all in one transaction. Client calls:
--   supabase.rpc('submit_entry', { p_transcript, p_audio_duration })
-- Errors are surfaced with distinct messages so the client can show the paywall
-- vs a "try again tomorrow" message.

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
  v_trial        integer;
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

  select subscription_status, trial_entries_used
    into v_sub, v_trial
    from public.profiles where user_id = v_uid;

  -- Trial / subscription gate (subscribed users skip the trial cap).
  if (v_sub is distinct from 'active' and v_sub is distinct from 'inGracePeriod')
     and v_trial >= c_trial_limit then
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

revoke all     on function public.submit_entry(text, numeric) from public, anon;
grant  execute on function public.submit_entry(text, numeric) to authenticated;
