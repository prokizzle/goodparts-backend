-- Two fixes from the GOO-668 rights-request rehearsal on production, 2026-10-02 (GOO-912).
--
-- 1. A WITHDRAWAL THAT DELETION OVERTOOK. rights_request_withdrawal_history (20261001000007)
--    copies an account's processing_withdrawals episodes when the account is deleted. An
--    episode the verifying drain had not yet confirmed arrives with effective_at null: in the
--    rehearsal, an operator withdrawal (operator_withdraw_account_processing) followed within
--    minutes by delete_account. Read alone, that row says "withdrawal requested, enforcement
--    never took hold", which is not what happened.
--
--    We do NOT stamp effective_at. Its meaning is fixed by 20260920000020 and 20260923000006:
--    enforcement VERIFIED everywhere by record_withdrawal_effective, qualified by
--    unerased_vendor_copies. Nothing verified this episode, and writing a time into that
--    column would be the swallowed-success the processing_withdrawals header warns against.
--    The gates never needed it: they refuse on the episode's existence, from requested_at.
--
--    Instead the history says what superseded verification. superseded_by_deletion is true
--    when the episode was still in force (reinstated_at null) and unconfirmed (effective_at
--    null) at the moment its account was deleted. The withdrawal was in force from
--    requested_at until account_deleted_at; from then on the deletion's own erasure applies,
--    tracked in deletion_register under the same uid. The flag is set by the trigger that
--    writes the row, held consistent with the timestamps by a CHECK, and backfilled for the
--    rows already retained (the rehearsal's one).
--
-- 2. A DELETED ACCOUNT'S LIVE JWT. submit_rights_request (20261001000008) refuses a caller
--    whose auth.users row is gone with 28000 'account_claimed', the code every write RPC uses
--    for an anonymous journal claimed into a signed-in account. A session JWT outlives
--    delete_account by up to its expiry, and a request filed with it in that window was told
--    its account had been claimed. It now says 'account_deleted', same SQLSTATE (the caller
--    holds credentials for an account that no longer exists either way).
--
--    How the two are told apart once the row is gone: every removal of an account EXCEPT the
--    claim handoff registers that account's own RevenueCat customer for erasure under its own
--    uid (register_vendor_erasure_on_user_delete, 20261001000006): one vendor_erasure_inbox row
--    (user_id = uid, artifact_kind 'revenuecat_subscriber', artifact_ref = uid), which
--    admit_vendor_erasures moves into deletion_register after the settle window. Neither table
--    ever deletes a row it has admitted, and a JWT lives an hour at most, so a deleted
--    account's still-valid token always finds that row in one of them. The claim handoff
--    returns before writing it (the source's customer is recorded against the destination
--    instead), and a source claimed into an account that is later deleted is registered under
--    the DESTINATION's uid, so the user_id = uid test leaves both as account_claimed. If the
--    vendor trigger failed (it is best-effort), the refusal falls back to account_claimed, the
--    old answer; the app treats the two the same way.
--
--    Only submit_rights_request changes. The other write RPCs keep account_claimed: they are
--    not part of the rights process, and the app maps their refusal to the same re-read.
--
-- submit_rights_request is restated from production (pg_get_functiondef, identical to
-- 20261001000008) with only the refusal changed. retain_withdrawal_history_on_user_delete is
-- restated from production (identical to 20261001000007) with only the new column written.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction
-- (20261001000004's header). Every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. superseded_by_deletion --------------------------------------------------------------------

-- A constant default: a catalog-only change on Postgres 11+, no table rewrite.
alter table public.rights_request_withdrawal_history
  add column if not exists superseded_by_deletion boolean not null default false;

comment on column public.rights_request_withdrawal_history.superseded_by_deletion is
  'GOO-912: true when the episode was in force (reinstated_at null) and not yet verified '
  '(effective_at null) when its account was deleted. The withdrawal applied from requested_at '
  '(the gates refuse on the episode''s existence) until account_deleted_at; the deletion''s '
  'erasure superseded verification. effective_at stays null because nothing verified it.';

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
       reinstated_at, deletion_path, superseded_by_deletion)
    select w.user_id, w.id, w.scope, w.requested_by, w.requested_at, w.effective_at,
           w.reinstated_at,
           case when v_caller is null then 'operator'
                when v_caller = old.id then 'self'
                else 'on_behalf' end,
           w.effective_at is null and w.reinstated_at is null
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

-- The rows retained before this migration. On production that is the rehearsal's single row.
update public.rights_request_withdrawal_history
   set superseded_by_deletion = true
 where effective_at is null
   and reinstated_at is null
   and not superseded_by_deletion;

-- Left NOT VALID on purpose (20260924000001's reasoning): the backfill above already brought
-- every existing row into line, the trigger is the only writer, and NOT VALID still checks
-- every new row.
alter table public.rights_request_withdrawal_history
  drop constraint if exists rights_request_withdrawal_history_superseded_check;
alter table public.rights_request_withdrawal_history
  add constraint rights_request_withdrawal_history_superseded_check
  check (superseded_by_deletion = (effective_at is null and reinstated_at is null)) not valid;

-- 2. submit_rights_request: account_deleted ---------------------------------------------------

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
    -- GOO-912: a deletion registers the account's own RevenueCat customer under its own uid;
    -- the claim handoff never does. See this migration's header.
    if exists (
      select 1
        from public.vendor_erasure_inbox i
       where i.artifact_kind = 'revenuecat_subscriber'
         and i.artifact_ref = v_uid::text
         and i.user_id = v_uid
    ) or exists (
      select 1
        from public.deletion_register d
       where d.artifact_kind = 'revenuecat_subscriber'
         and d.artifact_ref = v_uid::text
         and d.user_id = v_uid
    ) then
      raise exception 'account_deleted' using errcode = '28000';
    end if;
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
  'due_at}. Refuses a caller whose account is gone with 28000 account_deleted or '
  'account_claimed (GOO-912).';

revoke all on function public.submit_rights_request(text) from public, anon, authenticated;
grant execute on function public.submit_rights_request(text) to authenticated;

reset statement_timeout;
reset lock_timeout;
