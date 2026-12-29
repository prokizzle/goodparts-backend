-- Record an in-app "Disconnect ChatGPT" in the consent ledger (GOO-901).
--
-- THE GAP. The only way to stop the ChatGPT connector from the app was a GoodParts-wide withdrawal
-- of optional sharing (GOO-686). GOO-901 adds a Settings control that disconnects the connector
-- alone. The revoke itself is Supabase Auth's: the app calls the user-facing grant endpoint
-- (`DELETE /auth/v1/user/oauth/grants?client_id=`) with the person's own session, which marks the
-- OAuth consent revoked, deletes that client's sessions and invalidates their refresh tokens. What
-- Auth cannot do is touch public.consents, where the web consent page recorded the person's
-- sharing grant (channel web_oauth_consent, 20261002000005). This function closes that record.
--
-- WHY NOT revoke_consent('sharing', ...). Since 20261002000008, revoke_consent delegates collection
-- and sharing to withdraw_account_processing: it IS a GoodParts-wide withdrawal of optional
-- sharing, the GOO-686 behaviour this control exists to avoid. Disconnecting the connector is not
-- a withdrawal: it creates no processing_withdrawals row, and a later reconnect asks for consent
-- again on the web and records a new grant there. Decision 023 records this door.
--
-- WHAT IT STAMPS. The caller's own live sharing rows for the app, recorded through the web OAuth
-- consent page (the only channel a sharing grant comes through today), with
-- revoked_by = 'account_holder'. Rows carried to the caller by a claim are not stamped: they are
-- another journal's evidence and no connector of this account came from them. Collection rows and
-- other apps are untouched.
--
-- WHICH ROWS: AUTH'S CLOCK, NOT THE DEVICE'S. The cutoff is read from Auth's own record of the
-- account's grants (auth.oauth_consents), never from the app:
--   * while any grant on the account is live, nothing is stamped (returns 0): a ChatGPT
--     authorization completed after the app listed the grants, or a reconnect made before a
--     retry, is still sharing, and its consent row (grant_consent reuses a live row) must stay
--     live;
--   * otherwise only rows recorded at or before the account's latest Auth revoke are stamped.
--     The web consent page records its row before it approves the authorization, so every row
--     behind a revoked grant precedes that revoke; a row recorded after it belongs to an
--     authorization still in progress and stays live. No revoke on record stamps nothing.
-- A device clock that runs slow or fast cannot move either bound, so an immediate call and a
-- retry days later stamp the same rows.
--
-- WHO MAY CALL. authenticated only, and never a connector token (a JWT carrying client_id, the
-- 20261002000004 test): a connector must not be able to rewrite the account's consent record.
-- The expected caller and the account lock follow grant_consent's order.
--
-- CHANNEL. Only channel web_oauth_consent is stamped. grant_consent reuses any live row with the
-- same (kind, app, version) whatever its channel, so the app must never record a goodparts
-- sharing row at the web consent page's version itself; decision 023 records that rule.
--
-- Idempotent: a second call finds no live row and returns 0. The Supabase CLI applies migrations
-- statement by statement; each statement here is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.revoke_connector_sharing(
  p_app text default 'goodparts'
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_cutoff timestamptz;
  v_count integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'connector_revoke_refused_for_connector' using errcode = '42501';
  end if;
  if p_app is null or p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals') then
    raise exception 'unknown_consent_app' using errcode = '22023';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);

  if exists (select 1 from auth.oauth_consents oc where oc.user_id = v_uid and oc.revoked_at is null) then
    return 0;
  end if;
  -- max() first: least() ignores a null, and no revoke on record must stamp nothing.
  select max(oc.revoked_at) into v_cutoff
    from auth.oauth_consents oc
   where oc.user_id = v_uid;
  if v_cutoff is null then
    return 0;
  end if;
  v_cutoff := least(v_cutoff, now());

  update public.consents c
     set revoked_at = greatest(now(), c.recorded_at),
         revoked_by = 'account_holder'
   where c.user_id = v_uid
     and c.kind = 'sharing'
     and c.app = p_app
     and c.channel = 'web_oauth_consent'
     and c.revoked_at is null
     and c.recorded_at <= v_cutoff;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.revoke_connector_sharing(text) from public, anon;
grant execute on function public.revoke_connector_sharing(text) to authenticated;

comment on function public.revoke_connector_sharing(text) is
  'GOO-901: after the app revokes its ChatGPT OAuth grant through Supabase Auth, stamp the '
  'caller''s own live web_oauth_consent sharing rows for p_app revoked by account_holder, if no '
  'Auth grant on the account is live and the row was recorded at or before its latest Auth '
  'revoke (auth.oauth_consents, server time). Not a withdrawal: no '
  'processing_withdrawals row. Refused for connector tokens. Returns the rows stamped.';

reset statement_timeout;
reset lock_timeout;
