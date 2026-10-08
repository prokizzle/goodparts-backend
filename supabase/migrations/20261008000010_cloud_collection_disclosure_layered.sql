-- Publish the GoodParts cloud collection disclosure 2026-10-08, the layered consent, and retire
-- 2026-10-07 for new grants (GOO-1003).
--
-- The cloud consent becomes a short first screen: a title, a summary naming the categories of
-- data (recordings, journal text, derived mental-health insights), the purpose, the category of
-- recipients (our cloud service providers) and how to withdraw, then "See details", which opens
-- 2026-10-07's text word for word. The person agrees on the first screen, so the hash now covers
-- what that screen and its details show: the app's CLOUD_DISCLOSURE_TEXT
-- (apps/goodparts/src/services/cloudDisclosure.ts) is the title, the summary and the full text
-- joined by blank lines, and this seeds the sha256 of that text. A hash of the full text alone
-- would attest a page the person may never have opened.
--
-- published_at is when that text was written (2026-10-08 01:11:49 UTC), before any commit or OTA
-- could show it, so it is a lower bound on when anyone saw it. The manifest carries the same row
-- (scripts/consent-disclosures.test.mjs) and the app's consentLedgerState.test.ts holds the hash
-- to the shipped text.
--
-- Strict re-consent, as 20261007000100 did for 2026-10-01 (decision 023): the app's
-- CLOUD_CONSENT_VERSION moves to 2026-10-08, a device grant or ledger row of any other version no
-- longer counts, cloud takes are parked, and the person is asked again on the new screen. There is
-- no guard against live 2026-10-07 grants: they stay live as historical evidence of what was
-- agreed when, and 2026-10-07 stays in the registry with its hash, so they stay verifiable.
-- Retirement refuses only NEW grants of 2026-10-07.
--
-- Deploy order: this applies minutes after merge and the OTA publishes separately.
--   * New bundle before this lands: a 2026-10-08 grant is refused as unknown_consent_disclosure;
--     the app classifies that as rejected, keeps the grant, reports once and resends it, and it
--     records once this lands (granted_at clamped to at least published_at).
--   * Old bundle after this lands: a new 2026-10-07 grant is refused as
--     consent_disclosure_retired (rejected: kept on the device, reported once to Sentry, no ledger
--     row) until the OTA reaches that install. Processing is unaffected; only withdrawals gate it.
--   * A 2026-10-07 grant given before retirement but still in the outbox when this lands is
--     refused too, on purpose: grant_consent compares retired_at with now(), never with the
--     client-supplied p_granted_at.
--
-- One idempotent insert and one idempotent update; safe to re-run. The Supabase CLI applies
-- migrations statement by statement, not in one transaction: the insert comes first, so if the
-- update never ran both versions stay grantable, which is no worse than the state before this
-- migration.
set lock_timeout = '5s';
set statement_timeout = '30s';

insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('collection', 'goodparts', '2026-10-08',
        '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583',
        '2026-10-08 01:11:49+00')
on conflict (kind, app, version) do nothing;

-- greatest(): retired_at may not precede published_at (consent_disclosures_retired_after_published).
update public.consent_disclosures d
   set retired_at = greatest(now(), d.published_at)
 where d.kind = 'collection' and d.app = 'goodparts' and d.version = '2026-10-07'
   and d.retired_at is null;

reset statement_timeout;
reset lock_timeout;
