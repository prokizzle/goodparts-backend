-- The restricted rights-request record, its operator RPCs and deadline report, and the
-- withdrawal history an account deletion leaves behind (GOO-668 C2).
--
-- GOO-654-LAUNCH.md's rights-request procedure asks the operator to "log receipt time, request
-- type, account reference, operator, deadline and status in a restricted operational record".
-- Until now that record had no home: the mailbox was the only trace, and the deadlines were
-- arithmetic someone had to do by hand. This migration gives it one, in the database, with the
-- deadlines computed rather than remembered.
--
-- What it adds:
--
--   1. rights_requests, one row per request, restricted to service_role. NO foreign key to
--      auth.users: the record of a deletion request has to outlive the deletion it asked for,
--      and the evidence of every other request has to survive the account being closed later.
--      account_uid is a plain uuid for the same reason deletion_register's user_id is.
--   2. Two pure deadline helpers, used by generated columns so the deadline is a fact of the row
--      rather than of whichever query reads it.
--   3. operator_record_rights_request and operator_update_rights_request, the only writers, each
--      SECURITY DEFINER with a fixed search_path and EXECUTE for service_role only. The update
--      RPC takes an ACTION and refuses a transition the process does not allow. service_role
--      itself holds SELECT and nothing else on either table (Supabase's default privileges grant
--      it every verb on a new public table, and this revokes them): the service key the worker
--      and edge functions hold cannot insert around the RPCs, rewrite a deadline, or truncate the
--      retained evidence. A correction is made from the SQL editor as postgres, with the old
--      value written into the note.
--   4. operator_rights_requests_due(as_of), the deadline report.
--   5. rights_request_withdrawal_history and a BEFORE DELETE trigger on auth.users that copies an
--      account's processing_withdrawals history into it. processing_withdrawals cascades with the
--      account (20260920000020 explains why); the fact that a person withdrew consent, and when
--      enforcement took hold, is evidence we may need after they are gone. Scope, who asked, and
--      timestamps only: never the free-text note, never journal content.
--
-- Deadlines (all in America/Los_Angeles, the operator's zone, so "a business day" means a
-- Pacific weekday and a receipt late on a Friday evening is a Friday receipt):
--
--   ack_due_at       received_at + 10 business days (CCPA regs 11 CCR 7021: confirm receipt
--                    within 10 business days). Saturdays and Sundays are skipped. Public
--                    holidays are NOT modelled: counting a holiday as a business day can only
--                    make the computed deadline EARLIER than the legal one, which is the safe
--                    direction for a deadline we must not miss.
--   due_at           received_at + 45 calendar days (CCPA, CTDPA, MHMD all count from receipt).
--   extended_due_at  received_at + 90 days, i.e. due_at + 45, once an extension is recorded. An
--                    extension requires a reason and notice to the requester given no later
--                    than due_at; the table enforces both, not only the RPC.
--   appeal_due_at    appeal_received_at + 45 days. CTDPA allows 60; Washington's My Health My
--                    Data Act allows 45. We apply the stricter 45 to every appeal rather than
--                    deciding per requester which law governs.
--
-- A 'withdraw' request (opt-out of sale or sharing, withdrawal of consent) is NOT governed by
-- due_at. CCPA regs 11 CCR 7026 give an opt-out 15 business days, and the process is to act on
-- it at once through operator_withdraw_account_processing, then respond. The 45-day due_at on
-- its row is the outer bound of the response, not the deadline for stopping the processing.
--
-- Who handled a request is handled_by: the operator's short name, set when the request is
-- recorded and replaced by any later action that names one. The free-text columns (note and
-- the three reasons) are capped at 500 characters, by the RPCs and by the table, so a pasted
-- email thread or journal excerpt is refused rather than stored.
--
-- Generated columns are computed when a row is written. If the helpers below are ever changed,
-- existing rows keep the deadlines computed under the old rule until the row is rewritten;
-- re-derive them deliberately (`update ... set received_at = received_at`) in that migration.
--
-- Retention: nothing here deletes a rights request. CCPA regs 11 CCR 7101 require keeping the
-- request record for at least 24 months; a purge, when one is wanted, is a separate decision.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction
-- (20261001000004's header). Every statement is safe to re-run: `if not exists`,
-- `create or replace`, and `drop trigger if exists` before the trigger.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. Deadline helpers -------------------------------------------------------------------------

-- p_days business days after p_from, counted on Pacific calendar days, keeping the Pacific time
-- of day. Day 1 is the first weekday AFTER the receipt's own day, so a Saturday or Sunday
-- receipt starts on Monday. IMMUTABLE so a generated column may call it: timezone(text,
-- timestamptz) and timestamp arithmetic without a zone are both immutable.
create or replace function public.rights_business_days_after(p_from timestamptz, p_days integer)
returns timestamptz
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_local timestamp := p_from at time zone 'America/Los_Angeles';
  v_counted integer := 0;
begin
  if p_from is null or p_days is null then
    return null;
  end if;
  if p_days < 0 then
    raise exception 'negative_day_count' using errcode = '22023';
  end if;

  while v_counted < p_days loop
    v_local := v_local + interval '1 day';
    -- isodow: 6 = Saturday, 7 = Sunday.
    if extract(isodow from v_local) < 6 then
      v_counted := v_counted + 1;
    end if;
  end loop;

  return v_local at time zone 'America/Los_Angeles';
end;
$$;

comment on function public.rights_business_days_after(timestamptz, integer) is
  'GOO-668: p_days Pacific weekdays after p_from, Pacific time of day kept. Saturdays and '
  'Sundays skipped; public holidays are not modelled (which can only make a deadline earlier).';

-- p_days calendar days after p_from on the Pacific calendar. `timestamptz + interval` is only
-- STABLE (it reads the session TimeZone), so a generated column cannot use it directly.
create or replace function public.rights_calendar_days_after(p_from timestamptz, p_days integer)
returns timestamptz
language sql
immutable
set search_path = ''
as $$
  select ((p_from at time zone 'America/Los_Angeles') + make_interval(days => p_days))
           at time zone 'America/Los_Angeles'
$$;

comment on function public.rights_calendar_days_after(timestamptz, integer) is
  'GOO-668: p_days calendar days after p_from on the Pacific calendar, time of day kept.';

-- A short human reference: RR- and ten Crockford base-32 characters (no I, L, O, U), 50 random
-- bits from pgcrypto. Short enough to read over the phone or quote in an email subject, and not
-- derived from the id or the time, so knowing one reference says nothing about another.
create or replace function public.new_rights_request_ref()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_bytes bytea := extensions.gen_random_bytes(10);
  v_chars text := '';
begin
  -- 256 is a multiple of 32, so byte % 32 is uniform.
  for i in 0..9 loop
    v_chars := v_chars || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;
  return 'RR-' || substr(v_chars, 1, 5) || '-' || substr(v_chars, 6, 5);
end;
$$;

-- 2. rights_requests --------------------------------------------------------------------------

create table if not exists public.rights_requests (
  id bigint generated always as identity primary key,
  ref text not null default public.new_rights_request_ref()
    constraint rights_requests_ref_format
      check (ref ~ '^RR-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$'),
  -- 'access' is the right to know / access. 'appeal' is an appeal that arrives with no earlier
  -- request on record; an appeal of a recorded request goes on that request's own row.
  kind text not null
    constraint rights_requests_kind_check
      check (kind in ('access', 'export', 'delete', 'correct', 'withdraw', 'appeal', 'other')),
  channel text not null
    constraint rights_requests_channel_check
      check (channel in ('in_app', 'email', 'web')),
  -- No FK to auth.users, on purpose: see the header.
  account_uid uuid,
  auth_method text not null default 'none'
    constraint rights_requests_auth_method_check
      check (auth_method in ('session', 'in_app_code', 'email_match', 'none')),
  authenticated_at timestamptz,
  received_at timestamptz not null default now(),
  ack_due_at timestamptz
    generated always as (public.rights_business_days_after(received_at, 10)) stored,
  acknowledged_at timestamptz,
  due_at timestamptz
    generated always as (public.rights_calendar_days_after(received_at, 45)) stored,
  -- When the extension was recorded, and when the requester was told. Both are required for an
  -- extension, and the notice must fall inside the first period.
  extended_at timestamptz,
  extension_reason text,
  extension_notified_at timestamptz,
  extended_due_at timestamptz
    generated always as (
      case when extended_at is not null
           then public.rights_calendar_days_after(received_at, 90) end
    ) stored,
  responded_at timestamptz,
  outcome text
    constraint rights_requests_outcome_check
      check (outcome in ('fulfilled', 'partially_fulfilled', 'refused', 'unverifiable',
                         'withdrawn')),
  -- The explanation sent with the response. Required for a refused or unverifiable outcome.
  response_reason text,
  appeal_received_at timestamptz,
  appeal_due_at timestamptz
    generated always as (public.rights_calendar_days_after(appeal_received_at, 45)) stored,
  appeal_decided_at timestamptz,
  appeal_outcome text
    constraint rights_requests_appeal_outcome_check
      check (appeal_outcome in ('upheld', 'reversed', 'modified')),
  -- The written reason for the appeal decision, as sent to the requester.
  appeal_reason text,
  note text,
  -- The operator's short name, not an email address. Replaced by any action that names one.
  handled_by text,
  updated_at timestamptz not null default now(),

  constraint rights_requests_handled_by_check
    check (handled_by is null or char_length(btrim(handled_by)) between 1 and 64),
  constraint rights_requests_text_length
    check (char_length(note) <= 500
           and char_length(extension_reason) <= 500
           and char_length(response_reason) <= 500
           and char_length(appeal_reason) <= 500),

  constraint rights_requests_auth_complete
    check ((auth_method = 'none') = (authenticated_at is null)),
  constraint rights_requests_ack_after_receipt
    check (acknowledged_at is null or acknowledged_at >= received_at),
  constraint rights_requests_extension_complete
    check (
      (extended_at is null and extension_reason is null and extension_notified_at is null)
      or (extended_at is not null
          and nullif(btrim(extension_reason), '') is not null
          and extension_notified_at is not null
          and extension_notified_at >= received_at
          and extension_notified_at <= public.rights_calendar_days_after(received_at, 45))
    ),
  constraint rights_requests_response_complete
    check ((responded_at is null) = (outcome is null)
           and (responded_at is null or responded_at >= received_at)),
  constraint rights_requests_refusal_has_reason
    check (outcome is null or outcome not in ('refused', 'unverifiable')
           or nullif(btrim(response_reason), '') is not null),
  constraint rights_requests_appeal_after_response
    check (appeal_received_at is null
           or (responded_at is not null and appeal_received_at >= responded_at)),
  constraint rights_requests_appeal_decision_complete
    check ((appeal_decided_at is null) = (appeal_outcome is null)
           and (appeal_decided_at is null
                or (appeal_received_at is not null
                    and appeal_decided_at >= appeal_received_at
                    and nullif(btrim(appeal_reason), '') is not null)))
);

-- Locked down before anything else runs: the CLI applies statements outside a transaction, and
-- Supabase's default privileges give anon, authenticated and service_role every verb on a new
-- public table (20260926000002's header). service_role keeps SELECT only; see the header.
alter table public.rights_requests enable row level security;
revoke all on table public.rights_requests from public, anon, authenticated, service_role;
grant select on table public.rights_requests to service_role;
revoke all on sequence public.rights_requests_id_seq from public, anon, authenticated, service_role;

create unique index if not exists rights_requests_ref_key on public.rights_requests (ref);

-- Every request about one account, for "what has this person asked us before?".
create index if not exists rights_requests_account
  on public.rights_requests (account_uid, received_at desc) where account_uid is not null;

-- The deadline report's scan: requests still owed a response or an appeal decision.
create index if not exists rights_requests_open
  on public.rights_requests (received_at)
  where responded_at is null or (appeal_received_at is not null and appeal_decided_at is null);

comment on table public.rights_requests is
  'GOO-668: the restricted record of every privacy rights request: receipt, authentication, '
  'acknowledgement, extension, response and appeal, with deadlines generated from receipt. '
  'service_role reads it; only operator_record_rights_request / operator_update_rights_request '
  'write it. No FK to auth.users: it outlives the account.';
comment on column public.rights_requests.note is
  'Operator free text, at most 500 characters: ticket numbers, which mailbox thread. NEVER '
  'journal content, credentials or identity documents.';
comment on column public.rights_requests.handled_by is
  'The operator who last acted on the request: a short name, at most 64 characters.';
comment on column public.rights_requests.ack_due_at is
  '10 Pacific business days after receipt (weekends skipped, holidays not modelled).';
comment on column public.rights_requests.appeal_due_at is
  '45 days after the appeal arrived: MHMD''s 45, stricter than CTDPA''s 60, applied to all.';

-- 3. Operator RPCs ----------------------------------------------------------------------------

-- The RPCs' own check of the free text and the operator name, so the operator gets a named error
-- rather than the table's CHECK violation.
create or replace function public.rights_request_assert_text(p_text text, p_handled_by text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if char_length(p_text) > 500 then
    raise exception 'rights_request_text_too_long' using errcode = '22023';
  end if;
  if p_handled_by is not null and char_length(btrim(p_handled_by)) not between 1 and 64 then
    raise exception 'invalid_handled_by' using errcode = '22023';
  end if;
end;
$$;

-- Records a request and returns its reference. p_received_at is the RECEIPT time, for the
-- reason operator_withdraw_account_processing gives: an email read on Monday was received on
-- Friday, and every deadline counts from receipt. Defaults to now() for an in-app request
-- recorded as it arrives.
create or replace function public.operator_record_rights_request(
  p_kind text,
  p_channel text,
  p_received_at timestamptz default null,
  p_account_uid uuid default null,
  p_auth_method text default 'none',
  p_authenticated_at timestamptz default null,
  p_note text default null,
  p_handled_by text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_received_at timestamptz := coalesce(p_received_at, now());
  v_auth_method text := coalesce(p_auth_method, 'none');
  v_ref text;
begin
  if p_kind is null
     or p_kind not in ('access', 'export', 'delete', 'correct', 'withdraw', 'appeal', 'other') then
    raise exception 'unknown_rights_request_kind' using errcode = '22023';
  end if;
  if p_channel is null or p_channel not in ('in_app', 'email', 'web') then
    raise exception 'unknown_rights_request_channel' using errcode = '22023';
  end if;
  if v_auth_method not in ('session', 'in_app_code', 'email_match', 'none') then
    raise exception 'unknown_auth_method' using errcode = '22023';
  end if;
  if (v_auth_method = 'none') <> (p_authenticated_at is null) then
    raise exception 'authentication_incomplete' using errcode = '22023';
  end if;
  -- Rejected rather than clamped, as operator_withdraw_account_processing does: a future
  -- receipt means the intake path is wrong, and clamping would shorten the requester's window.
  if v_received_at > now() then
    raise exception 'rights_request_receipt_in_future' using errcode = '22023';
  end if;
  if p_authenticated_at is not null and p_authenticated_at > now() then
    raise exception 'rights_request_time_in_future' using errcode = '22023';
  end if;
  perform public.rights_request_assert_text(p_note, p_handled_by);

  -- 50 random bits make a collision vanishingly rare; retry rather than fail if one happens.
  for attempt in 1..5 loop
    begin
      insert into public.rights_requests
        (ref, kind, channel, account_uid, auth_method, authenticated_at, received_at, note,
         handled_by)
      values
        (public.new_rights_request_ref(), p_kind, p_channel, p_account_uid, v_auth_method,
         p_authenticated_at, v_received_at, p_note, btrim(p_handled_by))
      returning ref into v_ref;
      return v_ref;
    exception
      when unique_violation then
        if attempt = 5 then
          raise;
        end if;
    end;
  end loop;
  return null;
end;
$$;

comment on function public.operator_record_rights_request(text, text, timestamptz, uuid, text, timestamptz, text, text) is
  'GOO-668: record a rights request and return its RR- reference. service_role only.';

revoke all on function public.operator_record_rights_request(text, text, timestamptz, uuid, text, timestamptz, text, text)
  from public, anon, authenticated;
grant execute on function public.operator_record_rights_request(text, text, timestamptz, uuid, text, timestamptz, text, text)
  to service_role;

-- Moves a request forward by one action, dated p_at (default now(), never in the future, never
-- before receipt). Each action happens at most once:
--
--   authenticate   p_auth_method (not 'none'), optional p_account_uid. Refused once answered.
--   acknowledge    Refused once acknowledged.
--   extend         p_reason required; p_at is when the requester was told, and must be no later
--                  than due_at. Refused once answered.
--   respond        p_outcome; p_reason (kept as response_reason) required for refused and
--                  unverifiable, optional otherwise. A response is also an acknowledgement, so
--                  acknowledged_at is filled if it was empty.
--   appeal         Only after a response; p_at is when the appeal arrived.
--   decide_appeal  p_outcome in upheld/reversed/modified and p_reason, after an appeal.
--   note           Replaces the note with p_note, at any stage.
--
-- p_handled_by, with any action, records who took it. p_note and p_reason are at most 500
-- characters.
create or replace function public.operator_update_rights_request(
  p_ref text,
  p_action text,
  p_at timestamptz default null,
  p_outcome text default null,
  p_reason text default null,
  p_account_uid uuid default null,
  p_auth_method text default null,
  p_note text default null,
  p_handled_by text default null
)
returns public.rights_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_at timestamptz := coalesce(p_at, now());
  v_row public.rights_requests;
begin
  select * into v_row from public.rights_requests where ref = p_ref for update;
  if not found then
    raise exception 'unknown_rights_request' using errcode = 'P0002';
  end if;

  if p_action is null or p_action not in
     ('authenticate', 'acknowledge', 'extend', 'respond', 'appeal', 'decide_appeal', 'note') then
    raise exception 'unknown_rights_request_action' using errcode = '22023';
  end if;
  if v_at > now() then
    raise exception 'rights_request_time_in_future' using errcode = '22023';
  end if;
  if v_at < v_row.received_at then
    raise exception 'rights_request_time_before_receipt' using errcode = '22023';
  end if;
  perform public.rights_request_assert_text(p_note, p_handled_by);
  perform public.rights_request_assert_text(p_reason, null);

  case p_action
  when 'authenticate' then
    if p_auth_method is null or p_auth_method not in ('session', 'in_app_code', 'email_match') then
      raise exception 'unknown_auth_method' using errcode = '22023';
    end if;
    if v_row.authenticated_at is not null then
      raise exception 'rights_request_already_authenticated' using errcode = '55000';
    end if;
    if v_row.responded_at is not null then
      raise exception 'rights_request_already_responded' using errcode = '55000';
    end if;
    if v_row.account_uid is not null and p_account_uid is not null
       and v_row.account_uid <> p_account_uid then
      raise exception 'rights_request_account_mismatch' using errcode = '55000';
    end if;
    update public.rights_requests
       set auth_method = p_auth_method,
           authenticated_at = v_at,
           account_uid = coalesce(account_uid, p_account_uid),
           updated_at = now()
     where id = v_row.id
    returning * into v_row;

  when 'acknowledge' then
    if v_row.acknowledged_at is not null then
      raise exception 'rights_request_already_acknowledged' using errcode = '55000';
    end if;
    update public.rights_requests
       set acknowledged_at = v_at, updated_at = now()
     where id = v_row.id
    returning * into v_row;

  when 'extend' then
    if v_row.extended_at is not null then
      raise exception 'rights_request_already_extended' using errcode = '55000';
    end if;
    if v_row.responded_at is not null or v_at > v_row.due_at then
      raise exception 'extension_after_first_period' using errcode = '55000';
    end if;
    if nullif(btrim(p_reason), '') is null then
      raise exception 'extension_reason_required' using errcode = '22023';
    end if;
    update public.rights_requests
       set extended_at = now(),
           extension_reason = p_reason,
           extension_notified_at = v_at,
           updated_at = now()
     where id = v_row.id
    returning * into v_row;

  when 'respond' then
    if v_row.responded_at is not null then
      raise exception 'rights_request_already_responded' using errcode = '55000';
    end if;
    if p_outcome is null or p_outcome not in
       ('fulfilled', 'partially_fulfilled', 'refused', 'unverifiable', 'withdrawn') then
      raise exception 'unknown_rights_request_outcome' using errcode = '22023';
    end if;
    if p_outcome in ('refused', 'unverifiable') and nullif(btrim(p_reason), '') is null then
      raise exception 'refusal_reason_required' using errcode = '22023';
    end if;
    update public.rights_requests
       set responded_at = v_at,
           outcome = p_outcome,
           response_reason = p_reason,
           acknowledged_at = coalesce(acknowledged_at, v_at),
           updated_at = now()
     where id = v_row.id
    returning * into v_row;

  when 'appeal' then
    if v_row.responded_at is null then
      raise exception 'rights_request_not_responded' using errcode = '55000';
    end if;
    if v_row.appeal_received_at is not null then
      raise exception 'rights_request_already_appealed' using errcode = '55000';
    end if;
    if v_at < v_row.responded_at then
      raise exception 'rights_request_time_before_response' using errcode = '22023';
    end if;
    update public.rights_requests
       set appeal_received_at = v_at, updated_at = now()
     where id = v_row.id
    returning * into v_row;

  when 'decide_appeal' then
    if p_outcome is null or p_outcome not in ('upheld', 'reversed', 'modified') then
      raise exception 'unknown_appeal_outcome' using errcode = '22023';
    end if;
    if nullif(btrim(p_reason), '') is null then
      raise exception 'appeal_reason_required' using errcode = '22023';
    end if;
    if v_row.appeal_received_at is null then
      raise exception 'rights_request_not_appealed' using errcode = '55000';
    end if;
    if v_row.appeal_decided_at is not null then
      raise exception 'appeal_already_decided' using errcode = '55000';
    end if;
    if v_at < v_row.appeal_received_at then
      raise exception 'rights_request_time_before_appeal' using errcode = '22023';
    end if;
    update public.rights_requests
       set appeal_decided_at = v_at,
           appeal_outcome = p_outcome,
           appeal_reason = p_reason,
           updated_at = now()
     where id = v_row.id
    returning * into v_row;

  when 'note' then
    update public.rights_requests
       set note = p_note, updated_at = now()
     where id = v_row.id
    returning * into v_row;
  end case;

  if p_handled_by is not null then
    update public.rights_requests
       set handled_by = btrim(p_handled_by)
     where id = v_row.id
    returning * into v_row;
  end if;

  return v_row;
end;
$$;

comment on function public.operator_update_rights_request(text, text, timestamptz, text, text, uuid, text, text, text) is
  'GOO-668: apply one action (authenticate, acknowledge, extend, respond, appeal, decide_appeal, '
  'note) to a rights request, refusing transitions the process does not allow. service_role only.';

revoke all on function public.operator_update_rights_request(text, text, timestamptz, text, text, uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function public.operator_update_rights_request(text, text, timestamptz, text, text, uuid, text, text, text)
  to service_role;

-- 4. The deadline report ----------------------------------------------------------------------

-- Every request still owed something, as of p_as_of, soonest deadline first. A *_days_remaining
-- column is null when that step is done or not yet open; otherwise it is Pacific calendar days
-- from p_as_of to the deadline, negative once passed. overdue is true when the next open
-- deadline has passed.
create or replace function public.operator_rights_requests_due(p_as_of timestamptz default now())
returns table (
  ref text,
  kind text,
  channel text,
  account_uid uuid,
  received_at timestamptz,
  ack_due_at timestamptz,
  ack_days_remaining integer,
  response_due_at timestamptz,
  response_days_remaining integer,
  appeal_due_at timestamptz,
  appeal_days_remaining integer,
  next_deadline text,
  next_due_at timestamptz,
  overdue boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  with open_requests as (
    select r.*,
           coalesce(r.extended_due_at, r.due_at) as response_due,
           r.acknowledged_at is null and r.responded_at is null as ack_open,
           r.responded_at is null as response_open,
           r.appeal_received_at is not null and r.appeal_decided_at is null as appeal_open
      from public.rights_requests r
     where r.responded_at is null
        or (r.appeal_received_at is not null and r.appeal_decided_at is null)
  ),
  scheduled as (
    select o.*,
           (select d.stage
              from (values ('acknowledge', o.ack_due_at, o.ack_open),
                           ('respond', o.response_due, o.response_open),
                           ('appeal', o.appeal_due_at, o.appeal_open)) as d(stage, due, is_open)
             where d.is_open
             order by d.due
             limit 1) as next_stage,
           least(case when o.ack_open then o.ack_due_at end,
                 case when o.response_open then o.response_due end,
                 case when o.appeal_open then o.appeal_due_at end) as next_due
      from open_requests o
  )
  select n.ref,
         n.kind,
         n.channel,
         n.account_uid,
         n.received_at,
         n.ack_due_at,
         case when n.ack_open then
           (n.ack_due_at at time zone 'America/Los_Angeles')::date
             - (p_as_of at time zone 'America/Los_Angeles')::date end,
         n.response_due,
         case when n.response_open then
           (n.response_due at time zone 'America/Los_Angeles')::date
             - (p_as_of at time zone 'America/Los_Angeles')::date end,
         n.appeal_due_at,
         case when n.appeal_open then
           (n.appeal_due_at at time zone 'America/Los_Angeles')::date
             - (p_as_of at time zone 'America/Los_Angeles')::date end,
         n.next_stage,
         n.next_due,
         n.next_due < p_as_of
    from scheduled n
   order by n.next_due, n.received_at
$$;

comment on function public.operator_rights_requests_due(timestamptz) is
  'GOO-668: open rights requests and appeals with days remaining to each open deadline '
  '(Pacific calendar days) and an overdue flag, soonest first. service_role only.';

revoke all on function public.operator_rights_requests_due(timestamptz) from public, anon, authenticated;
grant execute on function public.operator_rights_requests_due(timestamptz) to service_role;

-- The helpers are pure, but every function in public is born executable by the client roles,
-- and client_grant_surface_test.sql holds that surface exact. Clients have no use for these.
revoke all on function public.rights_business_days_after(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.rights_business_days_after(timestamptz, integer) to service_role;
revoke all on function public.rights_calendar_days_after(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.rights_calendar_days_after(timestamptz, integer) to service_role;
revoke all on function public.new_rights_request_ref() from public, anon, authenticated;
grant execute on function public.new_rights_request_ref() to service_role;
revoke all on function public.rights_request_assert_text(text, text) from public, anon, authenticated;
grant execute on function public.rights_request_assert_text(text, text) to service_role;

-- 5. Withdrawal history outlives the account --------------------------------------------------

-- One row per processing_withdrawals episode of a deleted account, keyed by the episode's own
-- id so a re-run or a second trigger firing never duplicates it. No FK to auth.users: the row
-- exists because the account is going.
create table if not exists public.rights_request_withdrawal_history (
  id bigint generated always as identity primary key,
  account_uid uuid not null,
  withdrawal_id bigint not null,
  scope text not null,
  requested_by text not null,
  requested_at timestamptz not null,
  effective_at timestamptz,
  reinstated_at timestamptz,
  -- How the account went: 'self' (its own session), 'operator' (no JWT: an operator, the
  -- dashboard or a sweep), 'on_behalf' (another signed-in account, e.g. erasing a claimed
  -- anonymous journal it was owed).
  deletion_path text not null
    constraint rights_request_withdrawal_history_deletion_path_check
      check (deletion_path in ('self', 'operator', 'on_behalf')),
  account_deleted_at timestamptz not null default now()
);

-- Locked down at once, for the reason given at rights_requests. service_role may read the
-- history; only the trigger, running as the owner, writes it.
alter table public.rights_request_withdrawal_history enable row level security;
revoke all on table public.rights_request_withdrawal_history
  from public, anon, authenticated, service_role;
grant select on table public.rights_request_withdrawal_history to service_role;
revoke all on sequence public.rights_request_withdrawal_history_id_seq
  from public, anon, authenticated, service_role;

create unique index if not exists rights_request_withdrawal_history_withdrawal_key
  on public.rights_request_withdrawal_history (withdrawal_id);

create index if not exists rights_request_withdrawal_history_account
  on public.rights_request_withdrawal_history (account_uid, requested_at);

comment on table public.rights_request_withdrawal_history is
  'GOO-668: the processing_withdrawals history of deleted accounts: scope, who asked and the '
  'timestamps, never the note or any content. Written only by '
  'retain_withdrawal_history_on_user_delete; service_role may read it and nothing else. No FK '
  'to auth.users.';

-- Copies the departing account's withdrawals before the cascade removes them. A BEFORE trigger
-- on auth.users sees the rows; an AFTER trigger would not, because ON DELETE CASCADE has run.
--
-- The claim handoff is skipped: claim_anonymous_data carries every withdrawal to the destination
-- (20261001000003) and only then deletes the anonymous user, so the history is still held by a
-- live account. The test is the vendor trigger's (20261001000004): a consumed claim naming
-- old.id. An anonymous journal erased on someone's behalf (unconsumed claim) is not carried, so
-- its history is retained here.
--
-- Independent of purge_pgmq_on_user_delete and register_vendor_erasure_on_user_delete: it reads
-- only processing_withdrawals and account_merge_claims and writes only its own table, so the
-- firing order (alphabetical among BEFORE triggers) does not matter. Best-effort like them: its
-- own failure is swallowed with a warning and it always returns old, because a BEFORE ROW
-- trigger that returns NULL cancels the delete and delete_account never checks its row count.
create or replace function public.retain_withdrawal_history_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller uuid;
begin
  begin
    if exists (
      select 1
        from public.account_merge_claims c
       where c.anon_user_id = old.id
         and c.consumed_at is not null
    ) then
      return old;
    end if;

    v_caller := auth.uid();

    insert into public.rights_request_withdrawal_history
      (account_uid, withdrawal_id, scope, requested_by, requested_at, effective_at,
       reinstated_at, deletion_path)
    select w.user_id, w.id, w.scope, w.requested_by, w.requested_at, w.effective_at,
           w.reinstated_at,
           case when v_caller is null then 'operator'
                when v_caller = old.id then 'self'
                else 'on_behalf' end
      from public.processing_withdrawals w
     where w.user_id = old.id
    on conflict (withdrawal_id) do nothing;
  exception
    -- No uid in the message: warnings reach the database log.
    when others then
      raise warning 'withdrawal history not retained during account deletion (%)', sqlstate;
  end;
  return old;
end;
$$;

revoke all on function public.retain_withdrawal_history_on_user_delete() from public, anon, authenticated;

drop trigger if exists retain_withdrawal_history_on_user_delete on auth.users;

create trigger retain_withdrawal_history_on_user_delete
  before delete on auth.users
  for each row execute function public.retain_withdrawal_history_on_user_delete();

reset statement_timeout;
reset lock_timeout;
