-- GOO-1015 — An analytics grant cannot slip past a revoke its maker had not seen.
--
-- grant_consent refused an analytics grant stamped no later than the account's latest
-- account_holder revoke (20261008000200). That compared the device's clock with the server's: a
-- revoke made on another device after this device read the ledger, but before it sent its grant,
-- lost to a device whose clock ran fast (decision 023, "Residual window").
--
-- grant_consent takes p_seen_revoked_at as a new last argument, default null: the newest server
-- revoke instant the device had seen when the person said yes (its ledger's revoked rows, the
-- analytics off marker, and its own recorded offs). An analytics grant is refused as
-- analytics_grant_superseded when the account holds an account_holder revoke newer than that: the
-- profiles.analytics_revoked_at marker, or a revoked row of its own or carried to it. Both are
-- server instants, compared in milliseconds. The issue proposed a revoked ROW id; a revoke has no
-- row of its own, and an off that found nothing live stamps no row and leaves only the marker, so
-- the server instant is what the device echoes.
--
-- Null leaves the timestamp check alone, which is what every bundle shipped before this sends.
-- The 7-argument overload is dropped, not kept: two overloads make a named PostgREST call that
-- omits the new argument ambiguous (20260926000011 did the same). The body is the effective
-- definition on main (20261008000200, guards included) with only the GOO-1015 lines added.
--
-- DEPLOY ORDER: this migration before the app change that sends p_seen_revoked_at. A call naming
-- a parameter the function lacks, like a call between the DROP and the CREATE (the CLI applies
-- statement by statement), answers PGRST202/42883. The app reads that as a database without the
-- ledger (missing_rpc) and stops every ledger call, cloud grants included, until it relaunches.
-- Earlier bundles send seven arguments and resolve through the default on either side of it.

set lock_timeout = '5s';
set statement_timeout = '30s';

drop function if exists public.grant_consent(text, text, text, text, text, text, timestamp with time zone);

CREATE OR REPLACE FUNCTION public.grant_consent(p_kind text, p_app text, p_version text, p_disclosure_sha256 text, p_channel text, p_client_key text, p_granted_at timestamp with time zone, p_seen_revoked_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo856_app_arg constant boolean := private.require_app_arg(p_app);
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_today date := current_date;
  v_disclosure public.consent_disclosures%rowtype;
  v_row public.consents%rowtype;
  v_count integer;
  -- The withdrawal scopes that govern this kind. analytics has none of its own: a withdrawal of
  -- either scope covers it (GOO-969).
  v_scopes text[] := case p_kind when 'collection' then array['collection']
                                 when 'analytics' then array['collection', 'optional_sharing']
                                 else array['optional_sharing'] end;
  v_granted_at timestamptz;
  -- A client is limited for submit_rights_request's reason: a limit the caller states is a limit
  -- the caller chooses. Thirty covers every surface a person could grant from in a day, and the
  -- idempotent paths below never count against it.
  c_daily_limit constant integer := 30;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  -- sms_verification is recorded by the service that sends the code (GOO-852), never by a client.
  if p_kind = 'sms_verification' then
    raise exception 'consent_kind_service_only' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('collection', 'sharing', 'analytics') then
    raise exception 'unknown_consent_kind' using errcode = '22023';
  end if;
  if p_channel is null
     or p_channel not in ('app_onboarding', 'app_settings', 'app_record_prompt',
                          'app_queued_prompt', 'device_backfill', 'web_oauth_consent') then
    raise exception 'unknown_consent_channel' using errcode = '22023';
  end if;
  if p_client_key is null or length(p_client_key) not between 1 and 128 then
    raise exception 'invalid_consent_client_key' using errcode = '22023';
  end if;

  select * into v_disclosure
    from public.consent_disclosures d
   where d.kind = p_kind and d.app = p_app and d.version = p_version;
  if not found then
    raise exception 'unknown_consent_disclosure' using errcode = '22023';
  end if;
  if v_disclosure.retired_at is not null and v_disclosure.retired_at <= now() then
    raise exception 'consent_disclosure_retired' using errcode = '22023';
  end if;
  -- A version seeded ahead of its release: nobody can have seen it yet, and recording a grant
  -- would put granted_at after recorded_at.
  if v_disclosure.published_at > now() then
    raise exception 'consent_disclosure_not_published' using errcode = '22023';
  end if;
  if p_disclosure_sha256 is not null and lower(p_disclosure_sha256) <> v_disclosure.text_sha256 then
    raise exception 'disclosure_mismatch' using errcode = '22023';
  end if;

  -- The invariant's grant side, and the same marker the admit RPCs raise. Per app (GOO-836): a
  -- withdrawal in another app does not refuse this one.
  if exists (
    select 1 from unnest(v_scopes) s(scope)
     where public.has_withdrawn_processing(v_uid, s.scope, p_app)
  ) then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;

  -- A retry of a send that already landed: that row, revoked or not.
  select * into v_row from public.consents c
   where c.user_id = v_uid and c.client_key = p_client_key;
  if not found then
    -- The same disclosure already granted live: keep that row and its earlier granted_at.
    select * into v_row from public.consents c
     where c.user_id = v_uid and c.kind = p_kind and c.app = p_app and c.version = p_version
       and c.revoked_at is null;
  end if;

  if not found then
    -- Never later than the server's now, never earlier than the text existed.
    v_granted_at := greatest(least(coalesce(p_granted_at, now()), now()), v_disclosure.published_at);

    -- Superseded: a withdrawal of a governing scope taken after the grant was given, even one
    -- since reinstated. Reinstating does not re-grant, so a grant sent late (given offline, or
    -- held by an older bundle) must not come back live past it. The same marker as an active
    -- withdrawal: the app drops the grant and asks again. Strictly after: a grant clamped to the
    -- same instant as the withdrawal is not taken as older than it.
    if exists (
      select 1
        from public.processing_withdrawals w
       where w.user_id = v_uid
         and w.app = p_app
         and w.scope = any (v_scopes)
         and w.requested_at > v_granted_at
    ) then
      raise exception 'processing_withdrawn' using errcode = 'P0001';
    end if;

    -- Superseded by the account holder's own revoke: turning analytics off files no withdrawal,
    -- so the check above never sees it. A grant given on one device before the holder turned
    -- analytics off on another (their own row, or one a claim carried to them) must not arrive
    -- later under a new client key and come back live. The grant must be strictly later than the
    -- revoke: at an equal instant nothing shows which came first, and refusing keeps the holder's
    -- off. The app drops the grant for good and the toggle shows off; it does not ask again. The
    -- marker covers an off that stamped no row
    -- (nothing was live on the server when it landed).
    -- Known residual window (GOO-1015): granted_at is the device's clock and the revoke time is
    -- the server's. A grant given just before a revoke on another device, sent from a device
    -- whose clock runs fast, can still land live. The check after this one closes that window when
    -- the client says which revokes it had seen (GOO-1015).
    if p_kind = 'analytics' and (
      exists (
        select 1
          from public.consents c
         where (c.user_id = v_uid or c.carried_to = v_uid)
           and c.kind = 'analytics'
           and c.app = p_app
           and c.revoked_by = 'account_holder'
           and c.revoked_at >= v_granted_at
      )
      or exists (
        select 1
          from public.profiles p
         where p.user_id = v_uid
           and (p.analytics_revoked_at ->> p_app)::timestamptz >= v_granted_at
      )
    ) then
      raise exception 'analytics_grant_superseded' using errcode = 'P0001';
    end if;

    -- GOO-1015: the device sends the newest server revoke instant it had seen when the person said
    -- yes. An account_holder revoke newer than that was made where this grant's maker could not see
    -- it, so it came after the grant, whatever the device's clock says: the revoke wins. Both sides
    -- of the comparison are server instants. Compared in milliseconds, because the app holds them
    -- in milliseconds. Null (an old bundle, or a device that never read the ledger) leaves the
    -- timestamp check above alone.
    if p_kind = 'analytics' and p_seen_revoked_at is not null and (
      exists (
        select 1
          from public.consents c
         where (c.user_id = v_uid or c.carried_to = v_uid)
           and c.kind = 'analytics'
           and c.app = p_app
           and c.revoked_by = 'account_holder'
           and date_trunc('milliseconds', c.revoked_at) > date_trunc('milliseconds', p_seen_revoked_at)
      )
      or exists (
        select 1
          from public.profiles p
         where p.user_id = v_uid
           and date_trunc('milliseconds', (p.analytics_revoked_at ->> p_app)::timestamptz)
               > date_trunc('milliseconds', p_seen_revoked_at)
      )
    ) then
      raise exception 'analytics_grant_superseded' using errcode = 'P0001';
    end if;

    insert into public.rate_limits (user_id, bucket, count, day_key)
      values (v_uid, 'consents', 1, v_today)
    on conflict (user_id, bucket) do update
      set count   = case when public.rate_limits.day_key = v_today
                         then public.rate_limits.count + 1 else 1 end,
          day_key = v_today,
          updated_at = now()
    returning count into v_count;

    if v_count > c_daily_limit then
      raise exception 'consent_rate_limited' using errcode = 'P0001',
        hint = format('At most %s consent records a day from one account.', c_daily_limit);
    end if;

    insert into public.consents
      (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
    values
      (v_uid, p_kind, p_app, p_version, lower(p_disclosure_sha256), p_channel, p_client_key,
       v_granted_at)
    returning * into v_row;
  end if;

  return jsonb_build_object(
    'id', v_row.id,
    'kind', v_row.kind,
    'app', v_row.app,
    'version', v_row.version,
    'granted_at', v_row.granted_at,
    'recorded_at', v_row.recorded_at,
    'revoked_at', v_row.revoked_at
  );
end;
$function$;

revoke all on function public.grant_consent(text, text, text, text, text, text, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.grant_consent(text, text, text, text, text, text, timestamptz, timestamptz)
  to authenticated;

comment on function public.grant_consent(text, text, text, text, text, text, timestamptz, timestamptz) is
  'GOO-893/969/1015: record a consent grant against a registered disclosure. An analytics grant is '
  'refused when an account_holder revoke is newer than p_seen_revoked_at, the newest revoke instant '
  'the device had seen (null: the timestamp check alone).';

reset statement_timeout;
reset lock_timeout;
