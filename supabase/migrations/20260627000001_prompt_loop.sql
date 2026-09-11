-- Prompt-driven data-quality loop, Phase 1 (GOO-291).
-- Server-generated typed prompts + entry->prompt linkage. The worker writes
-- prompts; the client reads its own and may only flip status (dismiss). An entry
-- can answer a prompt (submit_entry p_prompt_id) so the pipeline can act on it.

create type public.prompt_type   as enum ('reflect', 'gap_fill', 'enrich', 'disambiguate', 'rename');
create type public.prompt_status as enum ('open', 'answered', 'dismissed', 'expired');

create table public.prompts (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  type              public.prompt_type not null,
  text              text not null,
  -- Soft references (no FK): the part/person can be merged/deleted; the suggest
  -- stage replaces stale prompts each run.
  target_kind       text,              -- 'part' | 'person' | null
  target_id         uuid,
  target_id_2       uuid,              -- second target (disambiguate)
  payload           jsonb,             -- e.g. { "suggestedName": "..." }
  status            public.prompt_status not null default 'open',
  priority          integer not null default 3,
  answered_entry_id uuid references public.entries(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  expires_at        timestamptz
);

create index prompts_user_open_idx on public.prompts (user_id, status, priority desc);
create trigger prompts_set_updated_at before update on public.prompts
  for each row execute function public.set_updated_at();

-- Server writes; client may read its own and update only `status` (to dismiss).
alter table public.prompts enable row level security;
create policy prompts_select_own on public.prompts
  for select to authenticated using (user_id = (select auth.uid()));
create policy prompts_update_status on public.prompts
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

revoke all     on table public.prompts from authenticated, anon;
grant  select  on table public.prompts to authenticated;
grant  update (status) on table public.prompts to authenticated;

-- Which prompt (if any) a recorded entry was answering.
alter table public.entries add column if not exists prompt_id uuid
  references public.prompts(id) on delete set null;

-- submit_entry gains p_prompt_id. Postgres can't add a defaulted param to an
-- existing function signature, so drop the 2-arg version and recreate. The
-- current client (2 named args) still resolves to this 3-arg function.
drop function if exists public.submit_entry(text, numeric);

create or replace function public.submit_entry(
  p_transcript     text,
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

  if not v_subscribed and v_trial >= c_trial_limit then
    raise exception 'trial_exhausted' using errcode = 'P0001';
  end if;

  -- Daily entry quota — a hard cost ceiling for everyone.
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

  insert into public.entries (user_id, transcript, audio_duration, status)
    values (v_uid, btrim(p_transcript), p_audio_duration, 'received')
    returning id into v_entry_id;

  insert into public.pipeline_jobs (entry_id, user_id)
    values (v_entry_id, v_uid)
    on conflict (entry_id) do nothing;

  -- If this entry answers a prompt of the user's, link it + mark the prompt
  -- answered so the pipeline / suggest stage can act on / retire it.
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

revoke all     on function public.submit_entry(text, numeric, uuid) from public, anon;
grant  execute on function public.submit_entry(text, numeric, uuid) to authenticated;
