-- Publish the GoodParts cloud collection disclosure 2026-10-07 and retire 2026-10-01 for new
-- grants (GOO-996).
--
-- 2026-10-01 (20261002000001, GOO-893) says journal text is "processed by our worker on Google
-- Cloud". The worker moved to AWS EC2 in us-east-1 (GOO-945 cutover, 2026-10-07), so that
-- sentence names the wrong recipient. Versioned text is never edited in place: the app's
-- CLOUD_DISCLOSURE (apps/goodparts/src/services/cloudDisclosure.ts) now says "processed by our
-- worker and analysed by AI models on Amazon Bedrock, both on Amazon Web Services (AWS) in the US
-- East (N. Virginia) region, us-east-1", and this seeds the hash of that text.
--
-- published_at is when that text was written (2026-10-07 21:58:56 UTC), before any commit or
-- OTA could show it, so it is a lower bound on when anyone saw it. The manifest carries the
-- same row (scripts/consent-disclosures.test.mjs) and the app's consentLedgerState.test.ts holds
-- the hash to the shipped text.
--
-- Strict re-consent (option A): 2026-10-07 names a recipient 2026-10-01 did not, so a
-- 2026-10-01 grant must not count as consent to it (decision 023). The app enforces that by the
-- version bump alone: CLOUD_CONSENT_VERSION moves to 2026-10-07, a device grant or ledger row of
-- any other version no longer counts, cloud takes are parked, and the person is asked again.
-- Unlike 20261003000001 there is no guard refusing to run while live 2026-10-01 grants exist:
-- production holds such grants, a raising guard would block the automatic apply on merge, and
-- consents has no revoked_by value for "superseded". Those rows stay live as historical evidence
-- of what was agreed when; 2026-10-01 stays in the registry with its hash, so they stay
-- verifiable. Retirement refuses only NEW grants of 2026-10-01.
--
-- Deploy order: this applies minutes after merge and the OTA publishes separately.
--   * New bundle before this lands: a 2026-10-07 grant is refused as unknown_consent_disclosure;
--     the app classifies that as rejected, keeps the grant, reports once and resends it, and it
--     records once this lands (granted_at clamped to at least published_at).
--   * Old bundle after this lands: it still shows the 2026-10-01 text, and a new 2026-10-01
--     grant is refused as consent_disclosure_retired (rejected: kept on the device, reported
--     once to Sentry, no ledger row) until the OTA reaches that install. That text is now
--     inaccurate, so refusing new evidence for it is intended.
--   * A 2026-10-01 grant given BEFORE retirement but still in the outbox when this lands is
--     refused too, on purpose: grant_consent compares retired_at with now(), not with the
--     client-supplied p_granted_at, because trusting p_granted_at would let a client backdate a
--     grant past retirement. Processing is unaffected (only withdrawals gate it), and under strict
--     re-consent the missing ledger row for that grant is an accepted gap.
--
-- One idempotent insert and one idempotent update; safe to re-run. The Supabase CLI applies
-- migrations statement by statement, not in one transaction: the insert comes first, so if the
-- update never ran both versions stay grantable, which is no worse than the state before this
-- migration.
set lock_timeout = '5s';
set statement_timeout = '30s';

insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('collection', 'goodparts', '2026-10-07',
        '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7',
        '2026-10-07 21:58:56+00')
on conflict (kind, app, version) do nothing;

-- greatest(): retired_at may not precede published_at (consent_disclosures_retired_after_published).
update public.consent_disclosures d
   set retired_at = greatest(now(), d.published_at)
 where d.kind = 'collection' and d.app = 'goodparts' and d.version = '2026-10-01'
   and d.retired_at is null;

reset statement_timeout;
reset lock_timeout;
