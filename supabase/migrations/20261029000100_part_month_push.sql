-- GOO-603 AC4 — an opt-in push the first time a part's "How this part has been" card can show.
--
-- WHY
--   The card on part detail (#1205) is built on the read, in the app, and hides below
--   PART_ARC_DENSITY (apps/goodparts/src/components/part/partDensityGate.ts). Nothing tells a
--   person the card has appeared. Nick (2026-10-28): the worker checks the parts an entry touched
--   when its analysis completes, and the first time one clears the gate it sends one push, only
--   to an account that turned it on. The copy is "Something new to look back on" / "Open
--   GoodParts to see it." (worker push.ts): no part, no name, nothing from the journal.
--
-- WHAT THIS DOES
--   1. profiles.part_month_push boolean not null default false: the opt-in. Off for everyone.
--   2. parts.month_push_sent_at timestamptz: when that part's push was claimed. Set once, never
--      cleared, so a part pushes at most once.
--   3. public.set_part_month_push(p_enabled, p_time_zone): the app's switch. Storing the phone's
--      IANA zone in profiles.time_zone (unset on every account today) lets the server count
--      calendar months the way the card does, which uses the phone's own zone. An unknown zone
--      is refused rather than stored. It upserts the profile row, since nothing creates one at
--      sign-up.
--   4. private.part_month_ready(p_part_id, p_time_zone): the card's gate, restated in SQL. It
--      mirrors partMonthSummary.ts rule for rule: entries only (part_visits is a separate table
--      and is not read); one entry counts once, dated by its earliest link, or an import by its
--      occurred_at; undated imports drop out; an entry's stance is its latest recognised one;
--      at least 5 stance-bearing entries over at least 3 calendar months, at least 2 of them
--      holding a stance (so an "Earlier" row exists); and fail closed at the app's 100-link cap.
--   5. private.claim_part_month_push(p_user_id, p_entry_id): the worker's call after a take
--      completes. Marks the entry's parts that are ready and unsent, only for an opted-in
--      account, and returns how many it marked. The UPDATE's `month_push_sent_at is null`
--      predicate makes two concurrent completions claim a part once.
--
-- WHAT IT DOES NOT DO
--   - Carry the opt-in through claim_anonymous_data: the anonymous profile is deleted, so a
--     claimed account starts with the switch off. Losing an opt-in sends fewer pushes, never
--     more. Parts re-owned by the claim keep their marker; a part folded into an existing one,
--     or merged by merge_parts, keeps the survivor's, so the worst case is one more push for
--     the surviving part.
--   - Touch export or deletion: export_account_data exports both rows whole (to_jsonb(row)), and
--     both tables are already in the account deletion scope.
--
-- SAFE BEFORE ANY CLIENT CHANGES
--   Additive. Every account starts opted out, and no shipped bundle calls the new RPC, so the
--   worker's claim marks nothing until an app that has the switch ships and someone turns it on.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1-2. The columns ----------------------------------------------------------------------------------
alter table public.profiles add column if not exists part_month_push boolean not null default false;
alter table public.parts add column if not exists month_push_sent_at timestamptz;

comment on column public.profiles.part_month_push is
  'GOO-603: opted in to one push the first time a part''s "How this part has been" card can show. Off by default. Set by set_part_month_push only.';
comment on column public.parts.month_push_sent_at is
  'GOO-603: when private.claim_part_month_push claimed this part''s one push. Never cleared.';

-- 3. The app's switch -------------------------------------------------------------------------------
create or replace function public.set_part_month_push(p_enabled boolean, p_time_zone text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  -- A connector token must not turn on account-wide notifications (Copilot, #1233).
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_zone text := nullif(trim(p_time_zone), '');
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  if p_enabled is null then
    raise exception 'invalid_part_month_push' using errcode = '22023';
  end if;
  if v_zone is not null and not exists (select 1 from pg_catalog.pg_timezone_names where name = v_zone) then
    raise exception 'invalid_time_zone' using errcode = '22023';
  end if;

  -- An upsert: nothing creates a profile at sign-up, so a new anonymous account may have none yet.
  insert into public.profiles (user_id, part_month_push, time_zone)
  values (v_uid, p_enabled, v_zone)
  on conflict (user_id) do update
    set part_month_push = excluded.part_month_push,
        time_zone = coalesce(excluded.time_zone, public.profiles.time_zone);
  return p_enabled;
end;
$$;

revoke all on function public.set_part_month_push(boolean, text) from public, anon, authenticated;
grant execute on function public.set_part_month_push(boolean, text) to authenticated;

-- 4. The card's gate, in SQL ------------------------------------------------------------------------
create or replace function private.part_month_ready(p_part_id uuid, p_time_zone text)
returns boolean
language sql
stable
set search_path = ''
as $$
  with links as (
    select ep.entry_id,
           ep.stance,
           ep.created_at,
           case when e.source = 'import' then e.occurred_at else ep.created_at end as at
      from public.entry_parts ep
      join public.entries e on e.id = ep.entry_id
     where ep.part_id = p_part_id
       and e.deleting_at is null
  ),
  per_entry as (
    select entry_id,
           min(at) as at,
           (array_agg(stance order by at desc, created_at desc)
              filter (where stance in ('blended', 'critical', 'observing', 'curious', 'compassionate')))[1] as stance
      from links
     where at is not null
     group by entry_id
  ),
  months as (
    select date_trunc('month', at at time zone p_time_zone) as month, stance
      from per_entry
  )
  select (select count(*) from links) < 100
     and (select count(*) from months where stance is not null) >= 5
     and (select count(distinct month) from months) >= 3
     and (select count(distinct month) from months where stance is not null) >= 2;
$$;

revoke all on function private.part_month_ready(uuid, text) from public, anon, authenticated, service_role;

-- 5. The worker's claim -----------------------------------------------------------------------------
create or replace function private.claim_part_month_push(p_user_id uuid, p_entry_id uuid)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_opted boolean;
  v_zone text;
  v_claimed integer;
begin
  select part_month_push, time_zone into v_opted, v_zone
    from public.profiles where user_id = p_user_id;
  if v_opted is not true then
    return 0;
  end if;
  -- set_part_month_push validates the zone it stores; a zone written any other way, or one a later
  -- tzdata release drops, reads as UTC rather than failing the claim.
  if v_zone is null or not exists (select 1 from pg_catalog.pg_timezone_names where name = v_zone) then
    v_zone := 'UTC';
  end if;

  update public.parts p
     set month_push_sent_at = now()
   where p.user_id = p_user_id
     and p.month_push_sent_at is null
     and p.id in (select ep.part_id from public.entry_parts ep
                   where ep.entry_id = p_entry_id and ep.user_id = p_user_id and ep.part_id is not null)
     and private.part_month_ready(p.id, v_zone);
  get diagnostics v_claimed = row_count;
  return v_claimed;
end;
$$;

revoke all on function private.claim_part_month_push(uuid, uuid) from public, anon, authenticated, service_role;

reset statement_timeout;
reset lock_timeout;
