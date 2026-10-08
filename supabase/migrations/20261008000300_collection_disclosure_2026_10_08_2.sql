-- Publish the GoodParts cloud collection disclosure 2026-10-08.2 and retire 2026-10-08 for new
-- grants (GOO-918).
--
-- The consent covers storing and analysing the journal, not only transcribing it, so its title
-- changes from "Transcribe in the cloud?" to "Store and analyse your journal in the cloud?". The
-- summary and the full text behind "See details" are unchanged byte for byte. The hash covers the
-- app's CLOUD_DISCLOSURE_TEXT (apps/goodparts/src/services/cloudDisclosure.ts): title, summary
-- and full text joined by blank lines, as since 2026-10-08 (GOO-1003). The title alone moves it.
--
-- The version is "2026-10-08.2" because 2026-10-08 is taken by the text it replaces. Consent
-- versions are opaque: grant_consent, my_consents, the app (cloudConsentFor, reconcileWithLedger)
-- and goodparts-web compare them only for equality, never by order, and the registry allows any
-- length from 1 to 64.
--
-- published_at is when Nick's signed decision on this wording was recorded on GOO-918
-- (2026-10-08 18:42:57 UTC), before any commit or OTA could show it. The manifest carries the same
-- row (scripts/consent-disclosures.test.mjs) and the app's consentLedgerState.test.ts holds the
-- hash to the shipped text.
--
-- Strict re-consent, as 20261008000010 did for 2026-10-07 (decision 023): the app's
-- CLOUD_CONSENT_VERSION moves to 2026-10-08.2, a device grant or ledger row of any other version no
-- longer counts, and the person is asked once more. Live 2026-10-08 grants stay live as evidence
-- and 2026-10-08 stays in the registry with its hash, so they stay verifiable. Retirement refuses
-- only NEW grants of 2026-10-08.
--
-- Deploy order: this applies minutes after merge and the OTA publishes separately.
--   * New bundle before this lands: a 2026-10-08.2 grant is refused as unknown_consent_disclosure;
--     the app classifies that as rejected, keeps the grant, reports once and resends it, and it
--     records once this lands (granted_at clamped to at least published_at).
--   * Old bundle after this lands: a 2026-10-08 grant, new or a resend under a client key already
--     recorded, is refused as consent_disclosure_retired (the retirement check runs before the
--     idempotent lookup). The app classifies it as rejected: kept on the device, reported once to
--     Sentry, no ledger row, until the OTA reaches that install. Processing is unaffected; only
--     withdrawals gate it.
--
-- One idempotent insert and one idempotent update; safe to re-run. The Supabase CLI applies
-- migrations statement by statement, not in one transaction: the insert comes first, so if the
-- update never ran both versions stay grantable, which is no worse than the state before this
-- migration.
set lock_timeout = '5s';
set statement_timeout = '30s';

insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('collection', 'goodparts', '2026-10-08.2',
        'eab0d5c5760bdd1ea879061b3f516b0d694f3e6a27764e32cf4b9fbb43b36480',
        '2026-10-08 18:42:57+00')
on conflict (kind, app, version) do nothing;

-- greatest(): retired_at may not precede published_at (consent_disclosures_retired_after_published).
update public.consent_disclosures d
   set retired_at = greatest(now(), d.published_at)
 where d.kind = 'collection' and d.app = 'goodparts' and d.version = '2026-10-08'
   and d.retired_at is null;

reset statement_timeout;
reset lock_timeout;
