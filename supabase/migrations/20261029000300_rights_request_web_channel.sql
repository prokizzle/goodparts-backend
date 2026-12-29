-- GOO-900 PR-A — A signed-in user files a rights request from goodparts-web, and its self-service
-- export is recorded as delivered (GOO-668, rights_requests).
--
-- goodparts-web's authenticated export lets a user with no app installed sign in with Apple or
-- Google and download the export the vault opens (POST /vault/v1/export, GOO-1153). It is filed
-- and answered like an in-app request, and it is logged in rights_requests with channel 'web',
-- the CHECK's existing value. (The bead says 'web_form'; no such channel exists.)
--
--   submit_rights_request(p_kind, p_channel)   new: the in-app body with the channel as an
--                                              argument, 'in_app' or 'web' only. Email
--                                              requests stay the operator's to record.
--   submit_rights_request(p_kind)              left exactly as it is for old bundles. The new
--                                              form repeats its body rather than wrapping it,
--                                              so nothing an old bundle calls changes.
--   complete_web_export(p_ref, p_complete)     marks the caller's own pending web export as
--                                              answered: 'fulfilled', or 'partially_fulfilled'
--                                              when the vault named values it could not open.
--
-- The auth method stays 'session': a web OAuth session is a session, and the CHECK has no other
-- value for it. One shared five-a-day bucket covers both channels. No client change.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The channel as an argument ------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.submit_rights_request(p_kind text, p_channel text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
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
  -- GOO-900: a signed-in session files from the app or from goodparts-web. Email requests are the
  -- operator's to record (operator_record_rights_request), never self-filed.
  if p_channel is null or p_channel not in ('in_app', 'web') then
    raise exception 'unknown_rights_request_channel' using errcode = '22023';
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
    p_channel          => p_channel,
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
$function$;

comment on function public.submit_rights_request(text, text) is
  'GOO-900: file a privacy rights request for the caller (auth.uid()) from the app (in_app) or '
  'goodparts-web (web), five a day across both, acknowledged at receipt. Returns {ref, kind, '
  'received_at, acknowledged_at, ack_due_at, due_at}. Refuses a caller whose account is gone with '
  '28000 account_deleted or account_claimed (GOO-912).';

revoke all on function public.submit_rights_request(text, text) from public, anon, authenticated;
grant execute on function public.submit_rights_request(text, text) to authenticated;

-- 2. The web export, answered ---------------------------------------------------------------------

create or replace function public.complete_web_export(p_ref text, p_complete boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if p_ref is null or p_complete is null then
    raise exception 'invalid_argument' using errcode = '22023';
  end if;
  update public.rights_requests r
     set responded_at = now(),
         outcome = case when p_complete then 'fulfilled' else 'partially_fulfilled' end,
         updated_at = now()
   where r.ref = p_ref
     and r.account_uid = v_uid
     and r.kind = 'export'
     and r.channel = 'web'
     and r.responded_at is null;
  -- Nothing matched: not the caller's, not a web export, or already answered. A repeat of the
  -- same download is harmless, so this does not raise.
end;
$$;

comment on function public.complete_web_export(text, boolean) is
  'GOO-900: marks the caller''s own pending web export request (kind export, channel web) as '
  'answered once goodparts-web has delivered the download: fulfilled, or partially_fulfilled '
  'when the vault listed unreadable values. Matches nothing otherwise.';

revoke all on function public.complete_web_export(text, boolean) from public, anon, authenticated;
grant execute on function public.complete_web_export(text, boolean) to authenticated;

reset statement_timeout;
reset lock_timeout;
