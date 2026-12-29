-- The server consent ledger: evidence of each affirmative grant, per kind, app and disclosure
-- version (GOO-893, GOO-668 C5).
--
-- THE GAP. The cloud-processing grant (CLOUD_DISCLOSURE, version 2026-10-01) lived on the device
-- only, in apps/goodparts/src/services/transcriptionPreferenceState.ts. There was no server
-- record that a person consented, against which text, or when; a reinstall lost it; and
-- Washington's My Health My Data Act asks for consent to collection and consent to sharing that
-- are separate and that we can evidence. This migration gives those grants a home.
--
-- TWO TABLES, ONE AUTHORITY. processing_withdrawals (20260920000020) stays the ONLY enforcement
-- authority: every gate keeps reading has_withdrawn_processing, and none changes here. consents
-- is the EVIDENCE of affirmative grants and no gate reads it. Folding withdrawals into consent
-- rows would mean restating about thirteen gate migrations, the worker and the web connector, for
-- nothing. The two are reconciled by one invariant and one precedence:
--
--   INVARIANT  no active consent row coexists with an active withdrawal of the matching scope
--              (kind collection <-> scope collection, kind sharing <-> scope optional_sharing),
--              whether the row is the account's own or carried to it by a claim. Enforced from
--              every side: grant_consent refuses while withdrawn; an AFTER INSERT trigger on
--              processing_withdrawals stamps the matching active rows revoked, own and carried;
--              and a claim that links an anonymous journal's rows to an account that has
--              withdrawn stamps them as it links them. The trigger covers every door a withdrawal
--              comes through: the account holder's RPC, the operator's, and claim_anonymous_data's
--              carry (20261001000003), which re-creates the anonymous side's active episodes as
--              NEW rows.
--   PRECEDENCE active withdrawal > server revoke > server grant > device grant.
--
-- Reinstating does NOT re-grant. reinstate_account_processing closes the withdrawal; the consent
-- row it revoked stays revoked, and the app asks for a fresh grant (decision 003, GOO-893
-- amendment). A grant given BEFORE a withdrawal and sent after it (offline, or a device grant an
-- older bundle never sent) is superseded too: grant_consent refuses any grant older than a
-- withdrawal of its scope, reinstated or not, with the same processing_withdrawn marker, so the
-- app drops it and asks again. Until GOO-836 gives withdrawals an app dimension, the trigger stamps the matching
-- kind for EVERY app, the safe over-revoke; GOO-836 narrows it.
--
-- WHAT IS ADDED, all new objects:
--
--   1. consent_disclosures: the registry of what a person could have seen, keyed by
--      (kind, app, version) with the sha256 of the exact text. Seeded with the cloud disclosure
--      the app shows today. No ChatGPT-connector sharing text is seeded: that screen's wording is
--      not yet a single versioned string (GOO-893 follow-up), so the ledger supports a sharing
--      grant and nothing writes one yet.
--   2. consents: one row per grant. NO foreign key to auth.users, like rights_requests: it is
--      evidence that outlives the account. A BEFORE DELETE trigger on auth.users stamps it when
--      the account goes (or links it to the claim destination when a claim deletes it).
--   3. grant_consent, revoke_consent and my_consents for authenticated (which includes an
--      anonymous session). The table itself stays closed; service_role reads it and nothing more.
--   4. Two triggers: stamp_consents_on_withdrawal on processing_withdrawals, and
--      retain_consents_on_user_delete on auth.users.
--
-- OWNER READ IS AN RPC, NOT A TABLE POLICY. GOO-893 asks for "RLS owner-read". This follows the
-- repo's convention instead (processing_withdrawals, rights_requests): my_consents() is the door,
-- so evidence (an IP, a phone hash for GOO-852's SMS kind) and the idempotency key are never
-- readable by a client, and client_grant_surface_test.sql keeps asserting no table privilege.
--
-- app IS CLIENT-SUPPLIED until the JWT carries an app claim (022 / GOO-857). It is validated
-- against the registry, so it can only name a disclosure that exists; it must then be checked
-- against the claim.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction (see
-- 20261001000004's header). Every statement is safe to re-run: `if not exists`,
-- `create or replace`, `on conflict do nothing`, and `drop trigger if exists` before each trigger.
-- Each table is locked down in the statements right after it is created.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The disclosure registry -------------------------------------------------------------------

create table if not exists public.consent_disclosures (
  kind text not null
    constraint consent_disclosures_kind_check
      check (kind in ('collection', 'sharing', 'sms_verification')),
  app text not null
    constraint consent_disclosures_app_check
      check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals')),
  version text not null
    constraint consent_disclosures_version_check check (length(version) between 1 and 64),
  -- Lowercase hex sha256 of the exact UTF-8 text shown. A disclosure edited without a version
  -- bump no longer matches, and apps/goodparts' consentLedgerState test fails on it in CI.
  text_sha256 text not null
    constraint consent_disclosures_sha_check check (text_sha256 ~ '^[0-9a-f]{64}$'),
  -- The earliest moment a person could have seen this text. grant_consent never records a grant
  -- earlier than this, so a backfill keeps a real grant time but cannot invent an earlier one,
  -- and refuses a version whose publication is still ahead.
  published_at timestamptz not null default now(),
  -- Set when a newer version replaces this one; grant_consent refuses a retired version.
  retired_at timestamptz,
  constraint consent_disclosures_pkey primary key (kind, app, version),
  constraint consent_disclosures_retired_after_published
    check (retired_at is null or retired_at >= published_at)
);

alter table public.consent_disclosures enable row level security;
revoke all on table public.consent_disclosures from public, anon, authenticated, service_role;
grant select on table public.consent_disclosures to service_role;

comment on table public.consent_disclosures is
  'GOO-893: every consent disclosure a person could have been shown, by (kind, app, version), '
  'with the sha256 of its exact text and when it was published. consents rows reference it. '
  'service_role may read; nothing may write but a migration.';

-- The cloud disclosure of apps/goodparts/src/services/cloudDisclosure.ts. published_at is the
-- commit that set this exact text (013e9d71, #770, 2026-10-01 19:53:59 -0500); #770 records that
-- no build had granted the earlier wording of the same version, so no grant predates it.
-- backend/supabase/manifests/consent-disclosures.json carries the same row; the app's copy of it
-- is generated, and its test holds the sha to the shipped text.
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('collection', 'goodparts', '2026-10-01',
        'f5bb9ac42e7c6a790bbd950f11d149997dd3c86a40a94d9aeb1f64260b61be39',
        '2026-10-02 00:53:59+00')
on conflict (kind, app, version) do nothing;

-- 2. The ledger --------------------------------------------------------------------------------

create table if not exists public.consents (
  id bigint generated always as identity primary key,
  -- No FK to auth.users: the row is evidence that outlives the account (rights_requests'
  -- reason). retain_consents_on_user_delete stamps it when the account goes.
  user_id uuid not null,
  -- collection: GOO-669's scope collection. sharing: optional onward sharing (scope
  -- optional_sharing). sms_verification: GOO-852's stored SMS consent, service-only. A new kind
  -- replaces this check and the registry's.
  kind text not null
    constraint consents_kind_check check (kind in ('collection', 'sharing', 'sms_verification')),
  app text not null default 'goodparts'
    constraint consents_app_check
      check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals')),
  version text not null,
  -- What the client attested it showed; equal to the registry's text_sha256 when present.
  disclosure_sha256 text
    constraint consents_disclosure_sha_check
      check (disclosure_sha256 is null or disclosure_sha256 ~ '^[0-9a-f]{64}$'),
  channel text not null
    constraint consents_channel_check
      check (channel in ('app_onboarding', 'app_settings', 'app_record_prompt',
                         'app_queued_prompt', 'device_backfill', 'web_oauth_consent',
                         'sms_phone_field', 'operator')),
  -- Idempotency, per account (submit_entry's p_client_key pattern). The app derives it from the
  -- stored grant itself, so a retried send is the same key.
  client_key text not null
    constraint consents_client_key_check check (length(client_key) between 1 and 128),
  -- Client-claimed, clamped by grant_consent to [the version's published_at, now()].
  granted_at timestamptz not null,
  -- The server's own time.
  recorded_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by text
    constraint consents_revoked_by_check
      check (revoked_by is null
             or revoked_by in ('account_holder', 'operator', 'withdrawal', 'account_deleted')),
  -- The processing_withdrawals episode that revoked it, when one did. No FK: that row cascades
  -- with the account and this one does not.
  revoke_withdrawal_id bigint,
  -- The claim link (decision 003): a claimed anonymous account's rows stay under its uid, and
  -- name the account that claimed it. The destination gets no copy of the grant.
  carried_to uuid,
  carried_at timestamptz,
  account_deleted_at timestamptz,
  -- Kind-specific proof (GOO-852: phone hash, IP, method). Never returned to a client; nulled on
  -- account deletion for kinds whose retention says so.
  evidence jsonb,
  constraint consents_disclosure_fkey foreign key (kind, app, version)
    references public.consent_disclosures (kind, app, version),
  constraint consents_revoked_after_recorded check (revoked_at is null or revoked_at >= recorded_at),
  constraint consents_revocation_named check ((revoked_at is null) = (revoked_by is null)),
  constraint consents_granted_not_after_recorded
    check (granted_at <= recorded_at + interval '5 minutes'),
  constraint consents_carry_complete check ((carried_to is null) = (carried_at is null))
);

-- Locked down before anything else runs, as rights_requests is: service_role keeps SELECT only,
-- so the service key the worker and edge functions hold cannot write around the RPCs.
alter table public.consents enable row level security;
revoke all on table public.consents from public, anon, authenticated, service_role;
grant select on table public.consents to service_role;
revoke all on sequence public.consents_id_seq from public, anon, authenticated, service_role;

create unique index if not exists consents_client_key
  on public.consents (user_id, client_key);

-- One live grant per account, kind, app and version; history is unbounded. Also serves the
-- withdrawal trigger's (user_id, kind) lookup.
create unique index if not exists consents_active
  on public.consents (user_id, kind, app, version) where revoked_at is null;

create index if not exists consents_user_history
  on public.consents (user_id, recorded_at desc);

-- my_consents' carried rows, and a claim chain handing them on.
create index if not exists consents_carried_to
  on public.consents (carried_to) where carried_to is not null;

-- The FK's referencing side, so a registry row cannot be checked by a scan.
create index if not exists consents_disclosure
  on public.consents (kind, app, version);

comment on table public.consents is
  'GOO-893: the consent ledger, one row per affirmative grant. Evidence only: no gate reads it; '
  'processing_withdrawals stays the enforcement authority, and an active withdrawal revokes the '
  'matching active rows (stamp_consents_on_withdrawal). No FK to auth.users: rows outlive the '
  'account. Clients use grant_consent, revoke_consent and my_consents; service_role may read.';

-- 3. grant_consent -----------------------------------------------------------------------------

-- The caller's grant of one disclosure. Order follows submit_rights_request: uid, expected
-- caller, account lock (the key claim_anonymous_data takes), account still there. Then the
-- disclosure, the withdrawal, idempotency, the rate limit and the insert. Returns the row, so a
-- retry of a grant already recorded is an ordinary success.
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
  v_uid uuid := auth.uid();
  v_today date := current_date;
  v_disclosure public.consent_disclosures%rowtype;
  v_row public.consents%rowtype;
  v_count integer;
  v_scope text := case p_kind when 'collection' then 'collection' else 'optional_sharing' end;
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
  if p_kind is null or p_kind not in ('collection', 'sharing') then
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

  -- The invariant's grant side, and the same marker the admit RPCs raise.
  if public.has_withdrawn_processing(v_uid, v_scope) then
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

    -- Superseded: a withdrawal of this scope taken after the grant was given, even one since
    -- reinstated. Reinstating does not re-grant, so a grant sent late (given offline, or held by
    -- an older bundle) must not come back live past it. The same marker as an active withdrawal:
    -- the app drops the grant and asks again. Strictly after: a grant clamped to the same instant
    -- as the withdrawal is not taken as older than it.
    if exists (
      select 1
        from public.processing_withdrawals w
       where w.user_id = v_uid
         and w.scope = v_scope
         and w.requested_at > v_granted_at
    ) then
      raise exception 'processing_withdrawn' using errcode = 'P0001';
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
  'GOO-893: record the caller''s (auth.uid()) grant of one registered disclosure. Refused while '
  'the matching scope is withdrawn, and for a grant older than any withdrawal of that scope, '
  'reinstated or not (processing_withdrawn either way). Idempotent on (account, client key), and an existing live '
  'grant of the same disclosure is returned unchanged. Returns {id, kind, app, version, '
  'granted_at, recorded_at, revoked_at}.';

revoke all on function public.grant_consent(text, text, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.grant_consent(text, text, text, text, text, text, timestamptz)
  to authenticated;

-- 4. revoke_consent ----------------------------------------------------------------------------

-- The caller revokes one kind. collection and sharing are withdrawals, and go through the one
-- door every gate reads (withdraw_account_processing), whose insert the trigger below turns into
-- the revoke stamp: two doors would be two chances to disagree. Until GOO-836 that withdrawal
-- covers every app, so p_app only selects the rows of a kind the ledger alone governs.
--
-- READ THIS BEFORE CALLING IT FOR collection OR sharing. revoke_consent('collection', <any app>)
-- IS withdraw_account_processing('collection'): it stops ALL journaling for the account, in every
-- app, not only cloud transcription and not only the app named. It is not an app-scoped or a
-- cloud-only revoke. The app does not call it today; GOO-836 is where it narrows.
create or replace function public.revoke_consent(p_kind text, p_app text)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if p_kind is null or p_kind not in ('collection', 'sharing', 'sms_verification') then
    raise exception 'unknown_consent_kind' using errcode = '22023';
  end if;
  if p_app is null or p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals') then
    raise exception 'unknown_consent_app' using errcode = '22023';
  end if;

  if p_kind in ('collection', 'sharing') then
    -- Asserts the expected caller and takes the account lock itself.
    return public.withdraw_account_processing(
      case p_kind when 'collection' then 'collection' else 'optional_sharing' end);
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
  'GOO-893: the caller (auth.uid()) revokes a consent kind. collection and sharing delegate to '
  'withdraw_account_processing, so the withdrawal is the revoke: revoking collection withdraws '
  'ALL processing for the account in every app (p_app is ignored for those two kinds until '
  'GOO-836), not only cloud transcription. Other kinds are stamped directly. Returns when the '
  'revoke took force.';

revoke all on function public.revoke_consent(text, text) from public, anon, authenticated;
grant execute on function public.revoke_consent(text, text) to authenticated;

-- 5. my_consents -------------------------------------------------------------------------------

-- The caller's own ledger, for the app's restore. Capped at 100 rows, live first: an account export
-- (GOO-892) must not be built on it alone, since history beyond the cap is cut; it pages or reads
-- through a service-side reader instead (decision 023). Never
-- evidence, the client key, or another account's id. carried marks a row recorded under an
-- anonymous journal this account claimed: it is shown, and it is never this account's own grant.
-- Pinned like active_processing_withdrawals (20260923000014): the header and the parameter are
-- each checked against the session, and the rows are read by auth.uid() alone.
create or replace function public.my_consents(p_expected_uid uuid default null)
returns table (
  id bigint,
  kind text,
  app text,
  version text,
  disclosure_sha256 text,
  channel text,
  granted_at timestamptz,
  recorded_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  carried boolean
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
  if p_expected_uid is not null and p_expected_uid <> v_uid then
    raise exception 'session_mismatch' using errcode = '28000';
  end if;

  -- Live rows first, so the cap can only ever drop history: at most one live row exists per
  -- kind, app and version.
  return query
    select c.id, c.kind, c.app, c.version, c.disclosure_sha256, c.channel, c.granted_at,
           c.recorded_at, c.revoked_at, c.revoked_by, c.user_id <> v_uid
      from public.consents c
     where c.user_id = v_uid or c.carried_to = v_uid
     order by (c.revoked_at is null) desc, c.recorded_at desc, c.id desc
     limit 100;
end;
$$;

comment on function public.my_consents(uuid) is
  'GOO-893: the caller''s (auth.uid()) consent ledger, live rows first, newest 100: never '
  'evidence, client key or account id. carried rows were recorded under an anonymous journal '
  'this account claimed.';

revoke all on function public.my_consents(uuid) from public, anon, authenticated;
grant execute on function public.my_consents(uuid) to authenticated;

-- 6. A withdrawal revokes the matching consents ------------------------------------------------

-- The account's own rows and the rows a claim carried to it: the destination's withdrawal covers
-- the takes the claim moved, and the invariant reads both.
--
-- AFTER INSERT of an ACTIVE episode only. An episode that already existed (the account holder's
-- `do nothing`, the operator's `least` update, the claim folding into the destination's row) had
-- revoked the rows when it was inserted, and grant_consent refuses while it stands. Best-effort:
-- a withdrawal must never fail on evidence bookkeeping, and no gate reads consents; the failure
-- is a warning and consents_test.sql asserts the invariant so drift is caught.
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
       and c.kind = case new.scope when 'collection' then 'collection'
                                   when 'optional_sharing' then 'sharing' end;
  exception
    -- No uid in the message: warnings reach the database log.
    when others then
      raise warning 'consents not stamped for withdrawal % (%)', new.id, sqlstate;
  end;
  return null;
end;
$$;

revoke all on function public.stamp_consents_on_withdrawal() from public, anon, authenticated;

drop trigger if exists stamp_consents_on_withdrawal on public.processing_withdrawals;

create trigger stamp_consents_on_withdrawal
  after insert on public.processing_withdrawals
  for each row
  when (new.reinstated_at is null)
  execute function public.stamp_consents_on_withdrawal();

-- 7. The ledger outlives the account -----------------------------------------------------------

-- BEFORE DELETE on auth.users, beside retain_withdrawal_history_on_user_delete and with the same
-- claim test (a consumed claim naming old.id) and the same best-effort contract: it always
-- returns old, because a BEFORE ROW trigger that returns NULL cancels the delete.
--
--   A claim handoff: the anonymous journal's rows stay under its uid and are linked to the
--     destination, auth.uid() inside claim_anonymous_data (20261001000005 relies on the same).
--     They are not revoked: decision 003 keeps the anonymous grant as the consent for the takes it
--     recorded, which the claim has just moved. Unless the destination has withdrawn that scope:
--     then the invariant holds and they are stamped revoked by its withdrawal as they are linked.
--     Rows an earlier claim linked to this account are handed on, so a claim chain stays visible
--     to the account at its end. A consumed claim with no destination session (an operator's
--     cleanup of a claimed journal) has nothing to link to, and is stamped as a deletion.
--   Any other deletion: every row of the account, its own and those carried to it, is stamped
--     account_deleted (live ones revoked), and evidence is nulled for sms_verification, which
--     GOO-852 says is deleted with the account. The row itself remains for service_role.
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
           and w.scope = case c.kind when 'collection' then 'collection'
                                     when 'sharing' then 'optional_sharing' end;
        return old;
      end if;
      -- No destination to link to: a deletion like any other, below.
    end if;

    update public.consents c
       set revoked_at = coalesce(c.revoked_at, greatest(now(), c.recorded_at)),
           revoked_by = coalesce(c.revoked_by, 'account_deleted'),
           account_deleted_at = coalesce(c.account_deleted_at, now()),
           evidence = case when c.kind = 'sms_verification' then null else c.evidence end
     where c.user_id = old.id or c.carried_to = old.id;
  exception
    when others then
      raise warning 'consents not retained during account deletion (%)', sqlstate;
  end;
  return old;
end;
$$;

revoke all on function public.retain_consents_on_user_delete() from public, anon, authenticated;

drop trigger if exists retain_consents_on_user_delete on auth.users;

create trigger retain_consents_on_user_delete
  before delete on auth.users
  for each row execute function public.retain_consents_on_user_delete();

reset statement_timeout;
reset lock_timeout;
