-- In-app security notice channel (GOO-913; breach runbook Gaps 1, GOO-903).
--
-- THE GAP. HBNR 16 CFR 318.2 counts an in-app message or banner, used with email, as part of
-- "electronic mail", and the runbook's notice-channel table needs an in-app notice for every user
-- type. The anonymous majority has no other channel at all: no email, no phone, and push only
-- where a token exists. The app had no server-driven notice of any kind. This adds one.
--
-- WHAT IS ADDED, all new objects:
--
--   1. security_notices: operator-written, at most ONE live notice per app (partial unique
--      index). A published notice's text is never edited: an acknowledgement is evidence of
--      reading THAT text, so a correction is retire + publish a new row, and everyone acks again.
--   2. security_notice_acks: one row per (notice, account), written only by ack_security_notice.
--      NO FK to auth.users (the reason rights_requests and consents have none): delivery evidence
--      outlives the account. How long is not set yet: the runbook's six years (Phase 6) is its
--      incident-record period, not an owner-set retention for these rows, and like the other
--      retained privacy records (account-deletion-scope manifest) they have none until the owner
--      sets one; the runbook says when they may be purged. A BEFORE DELETE trigger links a claimed
--      anonymous journal's acks to the claiming account, or stamps account_deleted_at.
--   3. current_security_notice(p_app) and ack_security_notice(p_notice_id) for authenticated,
--      which includes an anonymous session; `anon` gets nothing. The account is auth.uid(), never
--      an argument, so nobody can acknowledge for someone else.
--   4. operator_create/publish/retire_security_notice for service_role only. service_role holds
--      SELECT and nothing else on both tables, so the service key cannot write around the RPCs.
--
-- CLIENT READ IS AN RPC, NOT A TABLE POLICY, for the reason 20261002000001's header gives:
-- client_grant_surface_test.sql keeps asserting that clients hold no table privilege.
--
-- Push (PUSH_COPY.notice) is NOT here: it needs a worker deploy (GOO-913 follow-up).
--
-- The Supabase CLI applies this file statement by statement, not in one transaction (see
-- 20261001000004's header). Every statement is safe to re-run: `if not exists`,
-- `create or replace`, and `drop trigger if exists` before the trigger. Each table is locked down
-- in the statements right after it is created.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The notices --------------------------------------------------------------------------------

create table if not exists public.security_notices (
  id bigint generated always as identity primary key,
  app text not null default 'goodparts'
    constraint security_notices_app_check
      check (app in ('goodparts', 'becomingone', 'shanks', 'simplerituals')),
  title text not null
    constraint security_notices_title_check check (char_length(btrim(title)) between 1 and 120),
  body text not null
    constraint security_notices_body_check check (char_length(btrim(body)) between 1 and 4000),
  severity text not null default 'important'
    constraint security_notices_severity_check check (severity in ('info', 'important', 'urgent')),
  -- At most one link, to our own notice page only. The app applies the same rule before opening it.
  url text
    constraint security_notices_url_check
      check (url is null or url ~ '^https://(www\.)?(goodparts\.ai|feelingmindful\.com)(/[^[:space:]]*)?$'),
  starts_at timestamptz not null default now(),
  ends_at timestamptz,
  created_by text not null
    constraint security_notices_created_by_check check (char_length(btrim(created_by)) between 1 and 64),
  created_at timestamptz not null default now(),
  published_at timestamptz,
  published_by text,
  retired_at timestamptz,
  retired_by text,
  constraint security_notices_window check (ends_at is null or ends_at > starts_at),
  constraint security_notices_publish_complete
    check ((published_at is null) = (published_by is null)),
  constraint security_notices_retire_complete
    check ((retired_at is null) = (retired_by is null) and (retired_at is null or retired_at >= created_at))
);

alter table public.security_notices enable row level security;
revoke all on table public.security_notices from public, anon, authenticated, service_role;
grant select on table public.security_notices to service_role;
revoke all on sequence public.security_notices_id_seq from public, anon, authenticated, service_role;

-- At most one live notice per app. "Live" is static (published, not retired) so it can be
-- indexed; the time window is applied by the reader. An expired-but-unretired notice still blocks
-- a new one: retire it first (the publish RPC says so).
create unique index if not exists security_notices_one_live
  on public.security_notices (app) where published_at is not null and retired_at is null;

comment on table public.security_notices is
  'GOO-913: operator-written in-app security notices, at most one live (published, not retired) '
  'per app. Published text is never edited: correct by retiring and publishing a new row. '
  'Clients read through current_security_notice; service_role may read; writes go through the '
  'operator_*_security_notice functions only.';

-- 2. The acknowledgements ------------------------------------------------------------------------

create table if not exists public.security_notice_acks (
  id bigint generated always as identity primary key,
  notice_id bigint not null references public.security_notices (id),
  -- No FK to auth.users: the row is delivery evidence that outlives the account.
  user_id uuid not null,
  -- At ack time; splits the evidence by the runbook's user types.
  was_anonymous boolean not null,
  acked_at timestamptz not null default now(),
  -- The claim link (decision 003): a claimed anonymous journal's acks stay under its uid and name
  -- the account that claimed it.
  carried_to uuid,
  carried_at timestamptz,
  account_deleted_at timestamptz,
  constraint security_notice_acks_once unique (notice_id, user_id),
  constraint security_notice_acks_carry_complete check ((carried_to is null) = (carried_at is null))
);

alter table public.security_notice_acks enable row level security;
revoke all on table public.security_notice_acks from public, anon, authenticated, service_role;
grant select on table public.security_notice_acks to service_role;
revoke all on sequence public.security_notice_acks_id_seq from public, anon, authenticated, service_role;

-- current_security_notice's carried lookup, and a claim chain handing the link on.
create index if not exists security_notice_acks_carried_to
  on public.security_notice_acks (carried_to) where carried_to is not null;

-- The deletion trigger's lookup by account.
create index if not exists security_notice_acks_user
  on public.security_notice_acks (user_id);

comment on table public.security_notice_acks is
  'GOO-913: one row per (security notice, account) that acknowledged it: delivery evidence for '
  'the breach runbook (Phase 5 step 7). No FK to auth.users: rows outlive the account; no owner-set '
  'retention yet (see the runbook''s In-app security notice section). '
  'Written only by ack_security_notice; a claim links rows to the claiming account (carried_to); '
  'a deletion stamps account_deleted_at. service_role may read.';

-- 3. Client read ---------------------------------------------------------------------------------

create or replace function public.current_security_notice(p_app text default 'goodparts')
returns table (id bigint, title text, body text, severity text, url text,
               starts_at timestamptz, published_at timestamptz, acked_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  return query
    select n.id, n.title, n.body, n.severity, n.url, n.starts_at, n.published_at,
           (select min(a.acked_at) from public.security_notice_acks a
             where a.notice_id = n.id and (a.user_id = v_uid or a.carried_to = v_uid))
      from public.security_notices n
     where n.app = coalesce(p_app, 'goodparts')
       and n.published_at is not null and n.retired_at is null
       and n.starts_at <= now() and (n.ends_at is null or n.ends_at > now())
     limit 1;
end;
$$;

comment on function public.current_security_notice(text) is
  'GOO-913: the live security notice for an app, if one is in its window, with when the caller '
  '(auth.uid(), or an anonymous journal it claimed) acknowledged it, or null. Empty when none.';

revoke all on function public.current_security_notice(text) from public, anon, authenticated;
grant execute on function public.current_security_notice(text) to authenticated;

-- 4. Client acknowledgement ----------------------------------------------------------------------

-- Idempotent; a retired notice may still be acked (an offline retry that lands after retirement
-- is still evidence the person read it). Order follows grant_consent: uid, expected caller,
-- account lock (the key claim_anonymous_data takes), account still there.
create or replace function public.ack_security_notice(p_notice_id bigint)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_anon boolean;
  v_at timestamptz;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  select u.is_anonymous into v_anon from auth.users u where u.id = v_uid;
  if not found then
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  -- Published and already shown (starts_at reached). A retired or ended notice still counts, so
  -- an ack tapped offline before the operator retired it is recorded when it arrives; a notice
  -- not yet shown cannot be, so no ack predates delivery.
  if not exists (select 1 from public.security_notices n
                  where n.id = p_notice_id and n.published_at is not null and n.starts_at <= now()) then
    raise exception 'unknown_security_notice' using errcode = 'P0002';
  end if;
  insert into public.security_notice_acks (notice_id, user_id, was_anonymous)
  values (p_notice_id, v_uid, coalesce(v_anon, false))
  on conflict (notice_id, user_id) do nothing;
  select a.acked_at into v_at from public.security_notice_acks a
   where a.notice_id = p_notice_id and a.user_id = v_uid;
  return v_at;
end;
$$;

comment on function public.ack_security_notice(bigint) is
  'GOO-913: record that the caller (auth.uid()) has read a published security notice. '
  'Idempotent: a repeat returns the first acknowledgement''s time. Refuses a draft, a notice whose '
  'starts_at is still ahead, or an unknown id (unknown_security_notice).';

revoke all on function public.ack_security_notice(bigint) from public, anon, authenticated;
grant execute on function public.ack_security_notice(bigint) to authenticated;

-- 5. Operator functions (service_role) -----------------------------------------------------------

create or replace function public.operator_create_security_notice(
  p_title text,
  p_body text,
  p_created_by text,
  p_severity text default 'important',
  p_url text default null,
  p_starts_at timestamptz default null,
  p_ends_at timestamptz default null,
  p_app text default 'goodparts'
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id bigint;
begin
  if p_title is null or char_length(btrim(p_title)) not between 1 and 120 then
    raise exception 'invalid_security_notice_title' using errcode = '22023';
  end if;
  if p_body is null or char_length(btrim(p_body)) not between 1 and 4000 then
    raise exception 'invalid_security_notice_body' using errcode = '22023';
  end if;
  if p_created_by is null or char_length(btrim(p_created_by)) not between 1 and 64 then
    raise exception 'invalid_handled_by' using errcode = '22023';
  end if;
  if p_url is not null
     and p_url !~ '^https://(www\.)?(goodparts\.ai|feelingmindful\.com)(/[^[:space:]]*)?$' then
    raise exception 'invalid_security_notice_url' using errcode = '22023';
  end if;
  if p_ends_at is not null and p_ends_at <= coalesce(p_starts_at, now()) then
    raise exception 'invalid_security_notice_window' using errcode = '22023';
  end if;
  -- An unknown app or severity is refused by the table's CHECKs, which name the value.
  insert into public.security_notices (app, title, body, severity, url, starts_at, ends_at, created_by)
  values (coalesce(p_app, 'goodparts'), btrim(p_title), btrim(p_body), coalesce(p_severity, 'important'),
          p_url, coalesce(p_starts_at, now()), p_ends_at, btrim(p_created_by))
  returning id into v_id;
  return v_id;
end;
$$;

comment on function public.operator_create_security_notice(text, text, text, text, text, timestamptz, timestamptz, text) is
  'GOO-913: create a DRAFT security notice (not shown until published). service_role only. '
  'Returns its id.';

-- Each operator function is locked down right after it is created: migrations apply statement
-- by statement, and a SECURITY DEFINER function keeps PUBLIC's default EXECUTE until revoked.
revoke all on function public.operator_create_security_notice(text, text, text, text, text, timestamptz, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.operator_create_security_notice(text, text, text, text, text, timestamptz, timestamptz, text)
  to service_role;

create or replace function public.operator_publish_security_notice(p_id bigint, p_published_by text)
returns public.security_notices
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.security_notices;
begin
  if p_published_by is null or char_length(btrim(p_published_by)) not between 1 and 64 then
    raise exception 'invalid_handled_by' using errcode = '22023';
  end if;
  select * into v_row from public.security_notices n where n.id = p_id for update;
  if not found then
    raise exception 'unknown_security_notice' using errcode = 'P0002';
  end if;
  if v_row.retired_at is not null then
    raise exception 'security_notice_retired' using errcode = '22023';
  end if;
  if v_row.published_at is not null then
    raise exception 'security_notice_already_published' using errcode = '22023';
  end if;
  -- An expired notice would hold the app's one live slot while never being shown.
  if v_row.ends_at is not null and v_row.ends_at <= now() then
    raise exception 'security_notice_expired' using errcode = '22023';
  end if;
  if exists (select 1 from public.security_notices n
              where n.app = v_row.app and n.published_at is not null and n.retired_at is null) then
    raise exception 'security_notice_already_active' using errcode = '23505',
      hint = 'Retire the live notice first (operator_retire_security_notice).';
  end if;
  update public.security_notices n
     set published_at = now(), published_by = btrim(p_published_by)
   where n.id = p_id
  returning * into v_row;
  return v_row;
end;
$$;

comment on function public.operator_publish_security_notice(bigint, text) is
  'GOO-913: publish a draft security notice: every app user sees it from starts_at. service_role '
  'only. Refused while another notice for the same app is live (security_notice_already_active), '
  'or once its ends_at has passed (security_notice_expired).';

revoke all on function public.operator_publish_security_notice(bigint, text) from public, anon, authenticated;
grant execute on function public.operator_publish_security_notice(bigint, text) to service_role;

create or replace function public.operator_retire_security_notice(p_id bigint, p_retired_by text)
returns public.security_notices
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.security_notices;
begin
  if p_retired_by is null or char_length(btrim(p_retired_by)) not between 1 and 64 then
    raise exception 'invalid_handled_by' using errcode = '22023';
  end if;
  select * into v_row from public.security_notices n where n.id = p_id for update;
  if not found then
    raise exception 'unknown_security_notice' using errcode = 'P0002';
  end if;
  if v_row.retired_at is not null then
    raise exception 'security_notice_retired' using errcode = '22023';
  end if;
  update public.security_notices n
     set retired_at = now(), retired_by = btrim(p_retired_by)
   where n.id = p_id
  returning * into v_row;
  return v_row;
end;
$$;

comment on function public.operator_retire_security_notice(bigint, text) is
  'GOO-913: retire a security notice (draft or published): it stops showing, and its acks stay. '
  'service_role only.';

revoke all on function public.operator_retire_security_notice(bigint, text) from public, anon, authenticated;
grant execute on function public.operator_retire_security_notice(bigint, text) to service_role;

-- A published notice's text and window are fixed, whoever writes: the runbook lets an operator
-- work as `postgres`, which owns the table and bypasses the grants. An acknowledgement is
-- evidence of reading the text stored, so only retiring a published notice is allowed (once).
create or replace function public.guard_published_security_notice()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.published_at is not null
     and (new.app, new.title, new.body, new.severity, new.url, new.starts_at, new.ends_at,
          new.created_by, new.created_at, new.published_at, new.published_by)
         is distinct from
         (old.app, old.title, old.body, old.severity, old.url, old.starts_at, old.ends_at,
          old.created_by, old.created_at, old.published_at, old.published_by) then
    raise exception 'security_notice_published_is_fixed' using errcode = '55000',
      hint = 'Retire it and publish a new notice (runbook: In-app security notice, Correct).';
  end if;
  if old.retired_at is not null
     and (new.retired_at, new.retired_by) is distinct from (old.retired_at, old.retired_by) then
    raise exception 'security_notice_retired' using errcode = '55000';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_published_security_notice() from public, anon, authenticated, service_role;

drop trigger if exists security_notices_guard_published on public.security_notices;
create trigger security_notices_guard_published
  before update on public.security_notices
  for each row execute function public.guard_published_security_notice();

-- 6. Acks outlive the account --------------------------------------------------------------------

-- BEFORE DELETE on auth.users, beside retain_consents_on_user_delete and with the same claim test
-- and the same best-effort contract: it always returns old, because a BEFORE ROW trigger that
-- returns NULL cancels the delete.
--
--   A claim handoff (a consumed claim names old.id, and a destination session is running): the
--     anonymous journal's acks stay under its uid and are linked to the destination, so the
--     claiming account does not see the notice again. Rows an earlier claim linked to this
--     account are handed on.
--   Any other deletion, including a consumed claim with no destination session: every row of the
--     account, its own and those carried to it, is stamped account_deleted_at.
create or replace function public.retain_security_notice_acks_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_destination uuid;
begin
  begin
    if exists (select 1 from public.account_merge_claims c
                where c.anon_user_id = old.id and c.consumed_at is not null) then
      v_destination := auth.uid();
      if v_destination is not null and v_destination <> old.id then
        update public.security_notice_acks a
           set carried_to = v_destination, carried_at = now()
         where a.user_id = old.id or a.carried_to = old.id;
        return old;
      end if;
    end if;
    update public.security_notice_acks a
       set account_deleted_at = coalesce(a.account_deleted_at, now())
     where a.user_id = old.id or a.carried_to = old.id;
  exception
    -- No uid in the message: warnings reach the database log.
    when others then
      raise warning 'security notice acks not retained during account deletion (%)', sqlstate;
  end;
  return old;
end;
$$;

revoke all on function public.retain_security_notice_acks_on_user_delete() from public, anon, authenticated;

drop trigger if exists retain_security_notice_acks_on_user_delete on auth.users;

create trigger retain_security_notice_acks_on_user_delete
  before delete on auth.users
  for each row execute function public.retain_security_notice_acks_on_user_delete();

reset statement_timeout;
reset lock_timeout;
