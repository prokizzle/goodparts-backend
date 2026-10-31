-- GOO-914 — a notice email the person chose, and their E-SIGN consent to legal notices by email.
--
-- WHY
--   Gap 2 of the breach runbook (context/compliance/breach-runbook.md). Under the strictest reading
--   nobody has a sufficient direct channel today, so every breach needs substitute notice: HBNR
--   16 CFR 318.5(a)(1) counts email only where the person "specified electronic mail as the primary
--   method of communication", and the state laws want electronic notice consistent with E-SIGN,
--   15 U.S.C. 7001(c), which needs the consumer's consent on file (NY 899-aa(5)(b): express consent).
--
-- WHAT THIS DOES (decisions: Nick via goodparts-18, 2026-10-30, on the bead)
--   1. A fifth ledger kind, 'legal_notices', in consent_disclosures_kind_check and
--      consents_kind_check. Each is dropped and re-added NOT VALID under its name, then validated in
--      its own statement, as 20261008000200 did.
--   2. Its disclosure: ('legal_notices', 'goodparts', '2026-10-30'), the sha256 of the app's
--      LEGAL_NOTICES_DISCLOSURE_TEXT (apps/goodparts/src/services/legalNoticesDisclosure.ts), which
--      Nick signed on 2026-10-30. The manifest carries the same row.
--   3. private.notice_contacts: one email per account and app, with the consent row it was given
--      under. RLS on, no client grant; read and written only through the RPCs below.
--   4. set_notice_contact, clear_notice_contact and my_notice_contact, GoodParts only (Q3), for
--      anonymous accounts too: an anonymous journal is the one with no channel at all.
--      - set_notice_contact records the consent itself, on the ledger's rules (disclosure
--        published, not retired, hash matching; idempotent on the client key; the consents rate
--        limit; granted_at clamped), revokes the previous legal-notices consent, and stores the
--        address, in one transaction. A new address is a new consent.
--      - The consent's evidence holds {email_sha256}, never the address, and only while that
--        address is stored. Every path that deletes the address strips the hash from the consent it
--        revokes: a new address, turning it off, the GoodParts delete, a claim whose destination has
--        its own, and the account delete (5d, as retain_consents_on_user_delete strips 'ip'). The
--        consent row itself outlives the account as the proof of consent.
--      - Not grant_consent: its withdrawal rules do not apply. A breach notice is a legal duty to
--        the person, so a processing withdrawal neither refuses nor revokes this consent, and
--        stamp_consents_on_withdrawal already leaves other kinds alone.
--      - No confirmation email (Q2, risk accepted by Nick): no sender is configured.
--   5. Both exports gain `notice_contact`. delete_app_data_goodparts deletes it and revokes its
--      consent. The account delete cascades it; the consent stays, revoked, with the hash.
--      claim_anonymous_data moves it when the destination has none, and otherwise drops the
--      anonymous one and revokes its consent: the signed-in account's own choice stands.
--
-- DEPLOY ORDER
--   This applies first. Old app bundles never call these RPCs, and their ledger read drops a kind
--   it does not know (consentLedgerState KNOWN_KINDS). A new bundle before this lands sees the RPC
--   missing, and its screen says the address could not be saved.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The kind --------------------------------------------------------------------------------------
alter table public.consent_disclosures drop constraint if exists consent_disclosures_kind_check;

alter table public.consent_disclosures
  add constraint consent_disclosures_kind_check
  check (kind in ('collection', 'sharing', 'sms_verification', 'analytics', 'legal_notices')) not valid;

-- squawk assumes one transaction (.squawk.toml), where VALIDATE would hold the ADD's lock. The
-- CLI runs these as separate statements, so it does not.
alter table public.consent_disclosures
  -- squawk-ignore constraint-missing-not-valid
  validate constraint consent_disclosures_kind_check;

alter table public.consents drop constraint if exists consents_kind_check;

alter table public.consents
  add constraint consents_kind_check
  check (kind in ('collection', 'sharing', 'sms_verification', 'analytics', 'legal_notices')) not valid;

-- Validated for the same reason, in its own statement for the same reason.
alter table public.consents
  -- squawk-ignore constraint-missing-not-valid
  validate constraint consents_kind_check;

-- 2. The disclosure --------------------------------------------------------------------------------
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('legal_notices', 'goodparts', '2026-10-30',
        '06eb93612ff619513fc8aae29ddfaa4bfd884ea83b7d7068ec6fa514d73b8a95',
        '2026-10-30 23:44:11+00')
on conflict (kind, app, version) do nothing;

-- 3. The address -----------------------------------------------------------------------------------
create table if not exists private.notice_contacts (
  user_id uuid not null references auth.users (id) on delete cascade,
  -- GoodParts only for now: delete_app_data_goodparts deletes every row of the account. The Simple
  -- Rituals follow-up widens this check and gives each app's delete its own filter.
  app text not null check (app = 'goodparts'),
  email text not null
    check (length(email) between 3 and 254
           and email = lower(btrim(email))
           and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  consent_id bigint not null references public.consents (id),
  set_at timestamptz not null default now(),
  primary key (user_id, app)
);

create index if not exists notice_contacts_consent on private.notice_contacts (consent_id);

alter table private.notice_contacts enable row level security;
revoke all on table private.notice_contacts from public, anon, authenticated, service_role;

comment on table private.notice_contacts is
  'GOO-914: the email each account chose for legal notices (breach notices among them), per app, '
  'and the legal_notices consent it was given under. Written only by set_notice_contact and '
  'clear_notice_contact; read by my_notice_contact, the exports and the breach runbook''s operator '
  'query. Goes with the account; delete_app_data deletes it.';

-- 4. The RPCs --------------------------------------------------------------------------------------
create or replace function public.set_notice_contact(
  p_app text,
  p_email text,
  p_version text,
  p_disclosure_sha256 text,
  p_client_key text,
  p_granted_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo856_app_arg constant boolean := private.require_app_arg(p_app);
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_today date := current_date;
  v_email text := lower(btrim(p_email));
  v_disclosure public.consent_disclosures%rowtype;
  v_contact private.notice_contacts%rowtype;
  v_consent public.consents%rowtype;
  v_granted_at timestamptz;
  v_count integer;
  -- grant_consent's limit, on the same bucket: one account's consent records a day.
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
  if p_app is distinct from 'goodparts' then
    raise exception 'unknown_app' using errcode = '22023';
  end if;
  if v_email is null
     or length(v_email) not between 3 and 254
     or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'invalid_notice_email' using errcode = '22023';
  end if;
  if p_client_key is null or length(p_client_key) not between 1 and 128 then
    raise exception 'invalid_consent_client_key' using errcode = '22023';
  end if;
  if p_disclosure_sha256 is null then
    raise exception 'disclosure_mismatch' using errcode = '22023';
  end if;

  select * into v_disclosure
    from public.consent_disclosures d
   where d.kind = 'legal_notices' and d.app = p_app and d.version = p_version;
  if not found then
    raise exception 'unknown_consent_disclosure' using errcode = '22023';
  end if;
  if v_disclosure.retired_at is not null and v_disclosure.retired_at <= now() then
    raise exception 'consent_disclosure_retired' using errcode = '22023';
  end if;
  if v_disclosure.published_at > now() then
    raise exception 'consent_disclosure_not_published' using errcode = '22023';
  end if;
  if lower(p_disclosure_sha256) <> v_disclosure.text_sha256 then
    raise exception 'disclosure_mismatch' using errcode = '22023';
  end if;

  select * into v_contact from private.notice_contacts c where c.user_id = v_uid and c.app = p_app;

  -- A resend of a save that already landed, or the same address under the same live consent:
  -- nothing changes.
  if found and (
       exists (select 1 from public.consents c
                where c.user_id = v_uid and c.client_key = p_client_key and c.id = v_contact.consent_id)
       or (v_contact.email = v_email
           and exists (select 1 from public.consents c
                        where c.id = v_contact.consent_id and c.version = p_version
                          and c.revoked_at is null))
     ) then
    return jsonb_build_object('email', v_contact.email, 'version', p_version,
                              'set_at', v_contact.set_at, 'consent_id', v_contact.consent_id);
  end if;
  -- A client key already used for another record cannot stand for this one.
  if exists (select 1 from public.consents c where c.user_id = v_uid and c.client_key = p_client_key) then
    raise exception 'invalid_consent_client_key' using errcode = '22023';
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

  -- The earlier choice ends here: one live legal-notices consent per account and app, own or
  -- carried by a claim.
  update public.consents c
     set revoked_at = greatest(now(), c.recorded_at),
         revoked_by = 'account_holder',
         evidence = c.evidence - 'email_sha256'
   where (c.user_id = v_uid or c.carried_to = v_uid)
     and c.kind = 'legal_notices'
     and c.app = p_app
     and c.revoked_at is null;

  -- Never later than the server's now, never earlier than the text existed.
  v_granted_at := greatest(least(coalesce(p_granted_at, now()), now()), v_disclosure.published_at);

  insert into public.consents
    (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at, evidence)
  values
    (v_uid, 'legal_notices', p_app, p_version, lower(p_disclosure_sha256), 'app_settings',
     p_client_key, v_granted_at,
     jsonb_build_object('email_sha256', encode(sha256(convert_to(v_email, 'UTF8')), 'hex')))
  returning * into v_consent;

  insert into private.notice_contacts (user_id, app, email, consent_id, set_at)
  values (v_uid, p_app, v_email, v_consent.id, now())
  on conflict (user_id, app) do update
    set email = excluded.email, consent_id = excluded.consent_id, set_at = excluded.set_at
  returning * into v_contact;

  return jsonb_build_object('email', v_contact.email, 'version', v_consent.version,
                            'set_at', v_contact.set_at, 'consent_id', v_consent.id);
end;
$$;

comment on function public.set_notice_contact(text, text, text, text, text, timestamptz) is
  'GOO-914: save the caller''s (auth.uid()) email for legal notices and record their '
  'legal_notices consent to the named disclosure, revoking the previous one. Idempotent on the '
  'client key and on an unchanged address. Not governed by processing withdrawals. Returns '
  '{email, version, set_at, consent_id}.';

revoke all on function public.set_notice_contact(text, text, text, text, text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.set_notice_contact(text, text, text, text, text, timestamptz)
  to authenticated;

create or replace function public.clear_notice_contact(p_app text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo856_app_arg constant boolean := private.require_app_arg(p_app);
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  -- A claim that committed while this waited moved the address and its consent to the
  -- destination; the anonymous session's token must not turn the destination's off.
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  if p_app is distinct from 'goodparts' then
    raise exception 'unknown_app' using errcode = '22023';
  end if;

  update public.consents c
     set revoked_at = greatest(now(), c.recorded_at),
         revoked_by = 'account_holder',
         evidence = c.evidence - 'email_sha256'
   where (c.user_id = v_uid or c.carried_to = v_uid)
     and c.kind = 'legal_notices'
     and c.app = p_app
     and c.revoked_at is null;
  delete from private.notice_contacts where user_id = v_uid and app = p_app;
end;
$$;

comment on function public.clear_notice_contact(text) is
  'GOO-914: turn legal notices by email off for the caller: revoke the legal_notices consent and '
  'delete the address. Idempotent.';

revoke all on function public.clear_notice_contact(text) from public, anon, authenticated, service_role;
grant execute on function public.clear_notice_contact(text) to authenticated;

create or replace function public.my_notice_contact(p_app text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo856_app_arg constant boolean := private.require_app_arg(p_app);
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  return (
    select jsonb_build_object('email', n.email, 'version', c.version, 'set_at', n.set_at,
                              'consent_id', n.consent_id)
      from private.notice_contacts n
      join public.consents c on c.id = n.consent_id
     where n.user_id = v_uid and n.app = p_app
  );
end;
$$;

comment on function public.my_notice_contact(text) is
  'GOO-914: the caller''s email for legal notices in the app, {email, version, set_at, '
  'consent_id}, or null when none is set.';

revoke all on function public.my_notice_contact(text) from public, anon, authenticated, service_role;
grant execute on function public.my_notice_contact(text) to authenticated;

-- 5a. Both exports carry it ------------------------------------------------------------------------
do $$
declare
  v_fn regprocedure;
  v_def text;
  v_anchor constant text := E'    ''simplerituals'', public.export_account_data_simplerituals(v_uid),\n';
  v_splice constant text :=
       E'    -- GOO-914: the email chosen for legal notices, per app.\n'
    || E'    ''notice_contact'', coalesce((\n'
    || E'      select jsonb_agg(jsonb_build_object(''app'', t.app, ''email'', t.email,\n'
    || E'                                          ''consent_id'', t.consent_id, ''set_at'', t.set_at)\n'
    || E'               order by t.app)\n'
    || E'        from private.notice_contacts t where t.user_id = v_uid), ''[]''::jsonb),\n'
    || v_anchor;
begin
  foreach v_fn in array array[to_regprocedure('public.export_account_data()'),
                              to_regprocedure('public.export_account_data_sealed()')] loop
    continue when v_fn is null;
    v_def := pg_get_functiondef(v_fn);
    continue when position('''notice_contact''' in v_def) > 0;
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
      raise exception '%: the simplerituals anchor is not there exactly once', v_fn;
    end if;
    execute replace(v_def, v_anchor, v_splice);
  end loop;
end
$$;

-- 5b. The GoodParts delete takes it ----------------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure);
  v_anchor constant text := E'  delete from private.mcp_disclosures where user_id = p_uid;\n';
  v_splice constant text :=
       v_anchor
    || E'  -- GOO-914: the notice email goes, and with it the consent it was given under.\n'
    || E'  update public.consents c\n'
    || E'     set revoked_at = greatest(now(), c.recorded_at), revoked_by = ''account_holder'',\n'
    || E'         evidence = c.evidence - ''email_sha256''\n'
    || E'   where (c.user_id = p_uid or c.carried_to = p_uid)\n'
    || E'     and c.kind = ''legal_notices'' and c.app = ''goodparts'' and c.revoked_at is null;\n'
    || E'  delete from private.notice_contacts where user_id = p_uid;\n';
begin
  if position('private.notice_contacts' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_app_data_goodparts: the mcp_disclosures anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 5c. A claim carries it ---------------------------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_anchor constant text :=
    E'  update public.llm_calls            set user_id = v_uid where user_id = v_anon;\n';
  v_splice constant text :=
       v_anchor
    || E'  -- GOO-914: the notice email. The destination''s own choice stands: the anonymous one moves\n'
    || E'  -- only to an app where the destination has none; otherwise it goes, and its consent is\n'
    || E'  -- revoked before the account delete carries that consent to the destination.\n'
    || E'  update public.consents c\n'
    || E'     set revoked_at = greatest(now(), c.recorded_at), revoked_by = ''account_holder'',\n'
    || E'         evidence = c.evidence - ''email_sha256''\n'
    || E'    from private.notice_contacts a\n'
    || E'   where a.user_id = v_anon and c.id = a.consent_id and c.revoked_at is null\n'
    || E'     and exists (select 1 from private.notice_contacts d where d.user_id = v_uid and d.app = a.app);\n'
    || E'  delete from private.notice_contacts a\n'
    || E'   where a.user_id = v_anon\n'
    || E'     and exists (select 1 from private.notice_contacts d where d.user_id = v_uid and d.app = a.app);\n'
    || E'  update private.notice_contacts      set user_id = v_uid where user_id = v_anon;\n';
begin
  if position('private.notice_contacts' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'claim_anonymous_data: the llm_calls anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 5d. The account delete: the consents stay as the record of consent, without the address's hash.
-- The privacy policy lists what such records hold (dates, the kind and version, an account
-- reference), and an address hash is not among them; it is only needed while notices can be sent.
do $$
declare
  v_def text := pg_get_functiondef('public.retain_consents_on_user_delete()'::regprocedure);
  v_anchor constant text := $a$else c.evidence - 'ip' end$a$;
begin
  if position('email_sha256' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'retain_consents_on_user_delete: the evidence anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, $a$else c.evidence - 'ip' - 'email_sha256' end$a$);
end
$$;

reset lock_timeout;
reset statement_timeout;
