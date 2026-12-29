-- The analytics consent: a fourth ledger kind, its signed disclosure, and how withdrawals govern it
-- (GOO-969).
--
-- WHY. The GoodParts funnel events (#782) are consent-gated on the device, and production captures
-- nothing because no person can grant them yet: the ledger's kind checks admit only collection,
-- sharing and sms_verification. Nick signed the analytics disclosure text and its placement on
-- 2026-10-08 (GOO-969, no-counsel gate): an onboarding step after permissions, and a Privacy &
-- data toggle for grant and withdrawal.
--
-- WHAT CHANGES.
--   1. consent_disclosures_kind_check and consents_kind_check admit 'analytics'. Each is dropped
--      and re-added NOT VALID under the same name, then validated in its own statement.
--   2. The registry gets ('analytics', 'goodparts', '2026-10-08'): the sha256 of the app's
--      ANALYTICS_DISCLOSURE_TEXT (apps/goodparts/src/services/analyticsDisclosure.ts), published
--      when Nick signed it (2026-10-08 07:54:28 UTC). The manifest carries the same row
--      (scripts/consent-disclosures.test.mjs); the app's analyticsDisclosure test pins the hash.
--   3. grant_consent admits analytics. It has no withdrawal scope of its own, so it takes both:
--      refused while a processing withdrawal of EITHER scope stands for that app, and refused
--      when a withdrawal of either scope postdates the grant, reinstated or not. Sending usage
--      analytics about an account that asked us to stop processing would contradict that ask.
--      It is also refused, as analytics_grant_superseded (raised as processing_withdrawn is), when
--      its granted_at is not strictly later than the latest analytics revoke the account holder
--      made in that app, on an own row or one a claim carried to them, or than the account's
--      analytics-off marker for that app (2b): a grant given offline on one device must not come
--      back live past "off" on another. A resend of a recorded grant (same client key) still
--      returns its row.
--   4. revoke_consent admits analytics, on the direct-stamp path sms_verification already uses:
--      turning analytics off is not a processing withdrawal, so it files none and the journal
--      keeps working. For analytics only, it also stamps a live row a claim carried to the
--      account: the app drops a carried grant and asks again, so an account holder who turns
--      analytics off must not keep the anonymous journal's grant live in my_consents() and the
--      export. sms_verification keeps stamping the caller's own rows only. Turning analytics off
--      also records when, per app, in profiles.analytics_revoked_at, whether or not it stamped a
--      row: device B's unsent grant replaced by the revoke leaves nothing live to stamp, and an
--      older grant from device A must still be refused after it.
--   4b. revoke_analytics_consent(app, client_key) is that analytics revoke, answering with what it
--      did: its instant, the marker it replaced and the ids of the rows it stamped, kept per app
--      in profiles.analytics_revoke_receipt. A resend under the same client key replays that
--      answer without stamping again. A device that turned analytics back on while its own off was
--      still on the way orders the new grant after that off, and only that off: the rows it
--      stamped count as seen, and the grant is stamped past its instant only when the marker it
--      replaced was one the device had seen, never past an off made elsewhere in between.
--      Every off carries its own client key: a replay answers only a true resend of one off, so
--      an off made after a grant from elsewhere always stamps that grant. Its instant is taken
--      under the account lock (clock_timestamp(), strictly after the marker it replaces), not at
--      transaction start: two racing offs never move the marker back or answer previous_at > at.
--      revoke_consent('analytics') goes through it, without a client key.
--   5. stamp_consents_on_withdrawal also revokes the live analytics rows of the withdrawn app, for
--      a withdrawal of either scope (decision signed 2026-10-08: "a processing withdrawal also
--      revokes the analytics consent"). retain_consents_on_user_delete's claim branch does the
--      same for a carried analytics row, so the ledger's invariant (no live consent beside an
--      active withdrawal that covers it, own or carried) holds for the new kind from every side.
--      The app already drops a carried analytics grant at claim and asks again; this keeps the
--      server's evidence agreeing with it.
--
-- REDEFINITIONS. grant_consent and revoke_consent are restated from their live definitions, after
-- 20261008000130 (GOO-856): its app guards, GOO-937's connector-liveness guard and the connector
-- refusal stay the first declarations, exactly as that migration wrote them. CREATE OR REPLACE
-- keeps each function's oid, owner (postgres), SECURITY DEFINER, empty search_path and ACL. The
-- two trigger functions are restated from 20261002000008 (stamp) and 20261007000060 (retain, with
-- its evidence - 'ip'); their revokes are restated unchanged, which is their current ACL.
--
-- Deploy order: this applies minutes after merge; the app publishes separately.
--   * Old bundle after this lands: it never sends analytics, so nothing changes.
--   * New bundle before this lands: an analytics grant is refused as unknown_consent_kind; the
--     ledger outbox keeps it and resends it once this lands.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction. Every
-- statement is safe to re-run: drop-if-exists before each add, `on conflict do nothing`, and
-- CREATE OR REPLACE. Between a drop and its add, the table has no kind check; the RPCs validate
-- kind themselves and are the only writers, and the add follows at once.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The kind ------------------------------------------------------------------------------------

alter table public.consent_disclosures drop constraint if exists consent_disclosures_kind_check;

alter table public.consent_disclosures
  add constraint consent_disclosures_kind_check
  check (kind in ('collection', 'sharing', 'sms_verification', 'analytics')) not valid;

-- squawk assumes one transaction (.squawk.toml), where VALIDATE would hold the ADD's lock. The
-- CLI runs these as separate statements, so it does not.
alter table public.consent_disclosures
  -- squawk-ignore constraint-missing-not-valid
  validate constraint consent_disclosures_kind_check;

alter table public.consents drop constraint if exists consents_kind_check;

alter table public.consents
  add constraint consents_kind_check
  check (kind in ('collection', 'sharing', 'sms_verification', 'analytics')) not valid;

-- Validated for the same reason, in its own statement for the same reason.
alter table public.consents
  -- squawk-ignore constraint-missing-not-valid
  validate constraint consents_kind_check;

-- 2. The disclosure ------------------------------------------------------------------------------

insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('analytics', 'goodparts', '2026-10-08',
        'a81beed8193a5daf3469c465d887f7f53bb2b993e9a5761d69731977cfb2da39',
        '2026-10-08 07:54:28+00')
on conflict (kind, app, version) do nothing;

-- 2b. When the account holder last turned analytics off ------------------------------------------

-- Per app, {"<app>": "<timestamptz>"}. revoke_analytics_consent writes it every time, including
-- when no live row was there to stamp; grant_consent refuses an analytics grant no later than it.
-- On profiles like goodparts_data_deleted_at, a fence the server writes: authenticated holds no
-- UPDATE on it (only the column grants of 20260621000001), the export reads it with the profile,
-- it goes with the account, and a per-app delete keeps it as it keeps the consent ledger.
alter table public.profiles add column if not exists analytics_revoked_at jsonb;

comment on column public.profiles.analytics_revoked_at is
  'GOO-969: per app, when the account holder last turned analytics off ({app: timestamptz}), '
  'written by revoke_analytics_consent (which revoke_consent(''analytics'', app) calls) whether '
  'or not a live row was stamped. It never moves back. Not '
  'carried by a claim: the claim deletes the anonymous profile, and the app drops a carried '
  'grant and asks again. grant_consent refuses an '
  'analytics grant whose granted_at is not strictly later, as analytics_grant_superseded.';

-- What the latest analytics revoke in each app did, for a resend of it to replay (4b):
-- {"<app>": {"client_key", "at", "previous_at", "stamped_ids"}}. A fence beside the marker: the
-- server writes it, authenticated holds no UPDATE on it, and it goes with the account.
alter table public.profiles add column if not exists analytics_revoke_receipt jsonb;

comment on column public.profiles.analytics_revoke_receipt is
  'GOO-969: per app, the answer of the latest analytics revoke ({app: {client_key, at, '
  'previous_at, stamped_ids}}), written with analytics_revoked_at by revoke_analytics_consent. '
  'A resend under the same client key replays it; any other revoke replaces it.';

-- 3. grant_consent -------------------------------------------------------------------------------

create or replace function public.grant_consent(
  p_kind text,
  p_app text,
  p_version text,
  p_disclosure_sha256 text,
  p_channel text,
  p_client_key text,
  p_granted_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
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
    -- whose clock runs fast, can still land live. The client narrows it by refusing to send a
    -- grant when its ledger shows a revoked row it had not seen; closing it fully needs a
    -- server-side comparison by row id, tracked in GOO-1015.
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
$$;

comment on function public.grant_consent(text, text, text, text, text, text, timestamptz) is
  'GOO-893, GOO-836, GOO-969: record the caller''s (auth.uid()) grant of one registered '
  'disclosure. Refused while a governing scope is withdrawn in the same app (collection: '
  'collection; sharing: optional_sharing; analytics: either), and for a grant older than any '
  'withdrawal of a governing scope in that app, reinstated or not (processing_withdrawn either '
  'way). An analytics grant no later than the latest analytics revoke the account holder made in '
  'that app (own or carried row, or its profiles.analytics_revoked_at marker) is refused as '
  'analytics_grant_superseded. '
  'Idempotent on (account, client key), and an existing live grant of the same disclosure '
  'is returned unchanged. Returns {id, kind, app, version, granted_at, recorded_at, revoked_at}.';

-- 4. revoke_analytics_consent ------------------------------------------------------------------

-- Turning analytics off in one app: stamps the caller's live analytics rows, their own and those a
-- claim carried to them (as stamp_consents_on_withdrawal does), and writes the marker whether or
-- not a row was live. Files no withdrawal. Answers with what it did, and replays that answer for a
-- resend of the same client key, so a device whose first answer was lost learns what its own off
-- stamped rather than what another device's did.
create or replace function public.revoke_analytics_consent(p_app text, p_client_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo856_app_arg constant boolean := private.require_app_arg(p_app);
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_at timestamptz;
  v_last jsonb;
  v_previous timestamptz;
  v_ids jsonb;
  v_answer jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if p_app is null or p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals') then
    raise exception 'unknown_consent_app' using errcode = '22023';
  end if;
  if p_client_key is not null and length(p_client_key) not between 1 and 128 then
    raise exception 'invalid_consent_client_key' using errcode = '22023';
  end if;

  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);

  select p.analytics_revoke_receipt -> p_app, (p.analytics_revoked_at ->> p_app)::timestamptz
    into v_last, v_previous
    from public.profiles p
   where p.user_id = v_uid;
  -- A resend of the latest off: its answer again, and nothing stamped twice.
  if p_client_key is not null and v_last ->> 'client_key' = p_client_key then
    return v_last - 'client_key';
  end if;
  -- Taken under the lock, not at transaction start: an off that started first but got the lock
  -- second is still stamped after the one it follows, so the marker never moves back and the
  -- answer never names a previous_at later than its at.
  v_at := greatest(clock_timestamp(), v_previous + interval '1 microsecond');

  with stamped as (
    update public.consents c
       set revoked_at = greatest(v_at, c.recorded_at),
           revoked_by = 'account_holder'
     where (c.user_id = v_uid or c.carried_to = v_uid)
       and c.kind = 'analytics' and c.app = p_app and c.revoked_at is null
    returning c.id
  )
  select coalesce(jsonb_agg(stamped.id order by stamped.id), '[]'::jsonb) into v_ids from stamped;

  v_answer := jsonb_build_object('at', v_at, 'previous_at', v_previous, 'stamped_ids', v_ids);
  -- The off itself, stamped row or not: grant_consent refuses an analytics grant no later.
  insert into public.profiles (user_id, analytics_revoked_at, analytics_revoke_receipt)
    values (v_uid, jsonb_build_object(p_app, v_at),
            jsonb_build_object(p_app, v_answer || jsonb_build_object('client_key', p_client_key)))
  on conflict (user_id) do update
    set analytics_revoked_at = coalesce(public.profiles.analytics_revoked_at, '{}'::jsonb)
                               || jsonb_build_object(p_app, greatest(
                                    (public.profiles.analytics_revoked_at ->> p_app)::timestamptz,
                                    v_at)),
        analytics_revoke_receipt = coalesce(public.profiles.analytics_revoke_receipt, '{}'::jsonb)
                                   || excluded.analytics_revoke_receipt;
  return v_answer;
end;
$$;

comment on function public.revoke_analytics_consent(text, text) is
  'GOO-969: the caller (auth.uid()) turns analytics off in one app. Stamps their live analytics '
  'rows, own and carried, files no withdrawal, and records the off in '
  'profiles.analytics_revoked_at even when no row was live. Returns {at, previous_at, '
  'stamped_ids}: when it took force, the marker it replaced (null for none) and the rows it '
  'stamped. A resend under the client key of the latest off in that app replays its answer '
  'without stamping again.';

-- Caller-scoped like revoke_connector_sharing: service_role holds no EXECUTE (GOO-926).
revoke all on function public.revoke_analytics_consent(text, text) from public, anon, authenticated, service_role;
grant execute on function public.revoke_analytics_consent(text, text) to authenticated;

-- 4a. revoke_consent ----------------------------------------------------------------------------

-- collection and sharing are withdrawals of the app named, through the one door its gates read.
-- analytics and sms_verification are stamped directly: no withdrawal is filed. analytics goes
-- through revoke_analytics_consent (4), so there is one analytics off.
create or replace function public.revoke_consent(p_kind text, p_app text)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo856_app_arg constant boolean := private.require_app_arg(p_app);
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if p_kind is null or p_kind not in ('collection', 'sharing', 'sms_verification', 'analytics') then
    raise exception 'unknown_consent_kind' using errcode = '22023';
  end if;
  if p_app is null or p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals') then
    raise exception 'unknown_consent_app' using errcode = '22023';
  end if;

  if p_kind in ('collection', 'sharing') then
    -- Asserts the expected caller and takes the account lock itself.
    return public.withdraw_account_processing(
      case p_kind when 'collection' then 'collection' else 'optional_sharing' end, p_app);
  end if;
  if p_kind = 'analytics' then
    -- Asserts the expected caller and takes the account lock itself.
    return (public.revoke_analytics_consent(p_app, null) ->> 'at')::timestamptz;
  end if;

  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  update public.consents c
     set revoked_at = greatest(now(), c.recorded_at),
         revoked_by = 'account_holder'
   where c.user_id = v_uid and c.kind = p_kind and c.app = p_app and c.revoked_at is null;
  return now();
end;
$$;

comment on function public.revoke_consent(text, text) is
  'GOO-893, GOO-836, GOO-969: the caller (auth.uid()) revokes a consent kind in one app. '
  'collection and sharing delegate to withdraw_account_processing(scope, p_app), so the '
  'withdrawal of that app is the revoke; revoking collection stops all collection in that app, '
  'not only cloud transcription. analytics goes through revoke_analytics_consent(p_app, null) and '
  'sms_verification is stamped directly; neither files a withdrawal: turning analytics off '
  'leaves the journal working, also revokes an analytics grant a claim carried to the account, '
  'and records the off in profiles.analytics_revoked_at even when no row was live. Returns when '
  'the revoke took force.';

-- 5. A withdrawal revokes analytics too ----------------------------------------------------------

-- The same app's rows only (the account's own and those a claim carried to it). analytics is
-- covered by a withdrawal of either scope.
create or replace function public.stamp_consents_on_withdrawal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    update public.consents c
       set revoked_at = greatest(now(), c.recorded_at),
           revoked_by = 'withdrawal',
           revoke_withdrawal_id = new.id
     where (c.user_id = new.user_id or c.carried_to = new.user_id)
       and c.revoked_at is null
       and c.app = new.app
       and (c.kind = case new.scope when 'collection' then 'collection'
                                    when 'optional_sharing' then 'sharing' end
            or c.kind = 'analytics');
  exception
    -- No uid in the message: warnings reach the database log.
    when others then
      raise warning 'consents not stamped for withdrawal % (%)', new.id, sqlstate;
  end;
  return null;
end;
$$;

revoke all on function public.stamp_consents_on_withdrawal() from public, anon, authenticated;

-- 20261007000060's body; the claim branch also stamps a carried analytics row for a withdrawal of
-- either scope in its app.
create or replace function public.retain_consents_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_destination uuid;
begin
  begin
    if exists (
      select 1
        from public.account_merge_claims c
       where c.anon_user_id = old.id
         and c.consumed_at is not null
    ) then
      v_destination := auth.uid();
      if v_destination is not null and v_destination <> old.id then
        update public.consents c
           set carried_to = v_destination,
               carried_at = now()
         where c.user_id = old.id or c.carried_to = old.id;

        update public.consents c
           set revoked_at = greatest(now(), c.recorded_at),
               revoked_by = 'withdrawal',
               revoke_withdrawal_id = w.id
          from public.processing_withdrawals w
         where c.carried_to = v_destination
           and c.revoked_at is null
           and w.user_id = v_destination
           and w.reinstated_at is null
           and w.app = c.app
           and (w.scope = case c.kind when 'collection' then 'collection'
                                      when 'sharing' then 'optional_sharing' end
                or c.kind = 'analytics');
        return old;
      end if;
      -- No destination to link to: a deletion like any other, below.
    end if;

    update public.consents c
       set revoked_at = coalesce(c.revoked_at, greatest(now(), c.recorded_at)),
           revoked_by = coalesce(c.revoked_by, 'account_deleted'),
           account_deleted_at = coalesce(c.account_deleted_at, now()),
           evidence = case when c.kind = 'sms_verification' then null else c.evidence - 'ip' end
     where c.user_id = old.id or c.carried_to = old.id;
  exception
    when others then
      raise warning 'consents not retained during account deletion (%)', sqlstate;
  end;
  return old;
end;
$$;

revoke all on function public.retain_consents_on_user_delete() from public, anon, authenticated;

reset statement_timeout;
reset lock_timeout;
