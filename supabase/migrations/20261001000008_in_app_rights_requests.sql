-- In-app privacy requests, with a reference the requester can quote (GOO-668 C3).
--
-- C2 (20261001000007) gave rights requests a restricted record and operator RPCs, and left the
-- requester with one way in: email privacy@feelingmindful.com and wait for a human to log it.
-- This adds the in-app door, for the person already holding the journal:
--
--   1. submit_rights_request(p_kind) files a request for the CALLER's account and returns its
--      RR- reference, receipt time and deadlines. The app shows that reference at once, and that
--      screen is the acknowledgement CCPA regs 11 CCR 7021 asks for (confirm receipt within 10
--      business days and say how the request will be handled), so the row is stamped
--      acknowledged at receipt and the deadline report stops chasing an acknowledgement nobody
--      owes.
--   2. my_rights_requests() lists the caller's own requests, from any channel the operator
--      recorded against their account, with status fields only.
--
-- WHO MAY CALL. authenticated, which includes an anonymous Supabase session: is_anonymous is a
-- claim on an `authenticated` JWT, not a role (client_grant_surface_test.sql). An anonymous
-- journal is a real server account with the same rights over it, and it has no email address
-- to write from, so it is exactly the requester email cannot serve. The `anon` role, a request
-- with no JWT at all, has no account to file for and gets no grant.
--
-- WHOSE ACCOUNT. auth.uid(), never an argument: a definer function that took the account from
-- a parameter would let anyone file, or read, requests for anyone (GOO-657). A null uid is
-- refused. assert_expected_caller (GOO-557) refuses a call whose session moved to another
-- account between the screen reading it and the request going out, so a deletion request
-- started under one journal is never filed under another.
--
-- auth_method 'session' and authenticated_at = receipt: the session proves the caller holds
-- this journal. For an anonymous journal that is the device's credential and nothing about a
-- person, which is all the record claims. The operator still verifies anything the session
-- cannot (GOO-654-LAUNCH.md, "In-app requests").
--
-- FIVE A DAY per account, in rate_limits under bucket 'rights_requests' (the shape submit_entry
-- and consume_mcp_entry_read use). A request is a commitment of operator time with a statutory
-- clock; five covers every kind a person could reasonably want in one sitting and bounds a stuck
-- button or a script. A refusal raises, which rolls back its own increment and stores nothing,
-- so the sixth attempt and every later one that day are refused and the limit is exactly five.
-- rate_limits cascades with the account and claim_anonymous_data drops the anonymous side's
-- counters, so neither needs anything here.
--
-- KINDS. access, export, delete, correct, withdraw, appeal. 'other' stays operator-only: an
-- in-app request with no stated kind gives the operator nothing to act on and the requester
-- nothing to expect.
--
-- WHAT THE LIST NEVER RETURNS: the note, the three reasons, handled_by, account_uid,
-- auth_method. The reasons reach the requester in the response itself; the rest is operator
-- record. due_at is the effective one (the extended date once an extension is recorded).
--
-- NOT COVERED. A request filed from an anonymous journal stays under that journal's uid. If the
-- journal is later claimed into a signed-in account (claim_anonymous_data), the request is not
-- carried, so the new account's list does not show it; the record, its deadlines and its
-- reference are unaffected, and the operator finds it by reference. The app tells the requester
-- to keep the reference for this reason.
--
-- The Supabase CLI applies this file statement by statement (20261001000004's header). Both
-- functions are `create or replace` and new, so a re-run is harmless.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.submit_rights_request(p_kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_today date := current_date;
  v_count integer;
  v_ref text;
  v_receipt jsonb;
  -- Declared here, not passed in, for consume_mcp_entry_read's reason: a limit the caller
  -- states is a limit the caller chooses.
  c_daily_limit constant integer := 5;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- The key claim_anonymous_data takes. The claim moves this account's rate_limits rows to the
  -- signed-in account and then deletes them, so an increment that landed between those steps
  -- would be lost; and once the claim has deleted the account there is nothing to file under.
  perform public.lock_account_for_write(v_uid);
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  if p_kind is null
     or p_kind not in ('access', 'export', 'delete', 'correct', 'withdraw', 'appeal') then
    raise exception 'unknown_rights_request_kind' using errcode = '22023';
  end if;

  insert into public.rate_limits (user_id, bucket, count, day_key)
    values (v_uid, 'rights_requests', 1, v_today)
  on conflict (user_id, bucket) do update
    set count   = case when public.rate_limits.day_key = v_today
                       then public.rate_limits.count + 1 else 1 end,
        day_key = v_today,
        updated_at = now()
  returning count into v_count;

  if v_count > c_daily_limit then
    raise exception 'rights_request_rate_limited' using errcode = 'P0001',
      hint = format('At most %s privacy requests a day from one account.', c_daily_limit);
  end if;

  -- Through C2's own writer, so its validation, reference generation and collision retry are
  -- the only ones there are.
  v_ref := public.operator_record_rights_request(
    p_kind             => p_kind,
    p_channel          => 'in_app',
    p_received_at      => now(),
    p_account_uid      => v_uid,
    p_auth_method      => 'session',
    p_authenticated_at => now()
  );

  update public.rights_requests r
     set acknowledged_at = r.received_at,
         updated_at = now()
   where r.ref = v_ref
  returning jsonb_build_object(
    'ref', r.ref,
    'kind', r.kind,
    'received_at', r.received_at,
    'acknowledged_at', r.acknowledged_at,
    'ack_due_at', r.ack_due_at,
    'due_at', r.due_at
  ) into v_receipt;

  return v_receipt;
end;
$$;

comment on function public.submit_rights_request(text) is
  'GOO-668 C3: file a privacy rights request for the caller (auth.uid()) from the app, five a '
  'day, acknowledged at receipt. Returns {ref, kind, received_at, acknowledged_at, ack_due_at, '
  'due_at}.';

revoke all on function public.submit_rights_request(text) from public, anon, authenticated;
grant execute on function public.submit_rights_request(text) to authenticated;

create or replace function public.my_rights_requests()
returns table (
  ref text,
  kind text,
  channel text,
  received_at timestamptz,
  acknowledged_at timestamptz,
  ack_due_at timestamptz,
  due_at timestamptz,
  extended boolean,
  responded_at timestamptz,
  outcome text,
  appeal_received_at timestamptz,
  appeal_due_at timestamptz,
  appeal_decided_at timestamptz,
  appeal_outcome text
)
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

  -- Bounded: five a day accumulates, and the screen shows a history, not an archive.
  return query
    select r.ref, r.kind, r.channel, r.received_at, r.acknowledged_at, r.ack_due_at,
           coalesce(r.extended_due_at, r.due_at), r.extended_at is not null,
           r.responded_at, r.outcome, r.appeal_received_at, r.appeal_due_at,
           r.appeal_decided_at, r.appeal_outcome
      from public.rights_requests r
     where r.account_uid = v_uid
     order by r.received_at desc, r.id desc
     limit 50;
end;
$$;

comment on function public.my_rights_requests() is
  'GOO-668 C3: the caller''s own rights requests (auth.uid()), newest 50, status fields only: '
  'never the note, reasons, operator or account id.';

revoke all on function public.my_rights_requests() from public, anon, authenticated;
grant execute on function public.my_rights_requests() to authenticated;

reset statement_timeout;
reset lock_timeout;
