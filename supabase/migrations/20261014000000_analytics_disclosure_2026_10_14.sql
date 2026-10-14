-- Publish the GoodParts analytics disclosure 2026-10-14 and retire 2026-10-08 for new grants
-- (GOO-1102).
--
-- The event list grows by the five onboarding step events (decision 039): each onboarding step
-- viewed, completed or skipped, each answer to a permission asked during onboarding, and leaving
-- the app during onboarding. The text names them and what they carry (the step, or the permission
-- and its answer). Every other sentence of 2026-10-08 is unchanged word for word. The hash covers
-- the app's ANALYTICS_DISCLOSURE_TEXT (apps/goodparts/src/services/analyticsDisclosure.ts).
--
-- published_at is when this text was first committed; Nick re-signs the wording before the PR
-- merges, and no build shows it before that. The manifest carries the same row
-- (backend/scripts/consent-disclosures.test.mjs) and the app's analyticsDisclosure.test.ts holds the
-- hash to the shipped text.
--
-- Strict re-consent, as 20261008000300 did for collection (decision 023): the app counts only an
-- analytics grant of ANALYTICS_CONSENT_VERSION (2026-10-14), so a 2026-10-08 grant no longer opens
-- the gate, and the person is asked once more (decision 039). Live 2026-10-08 grants stay live as
-- evidence and 2026-10-08 stays in the registry with its hash, so they stay verifiable. Retirement
-- refuses only NEW grants of 2026-10-08.
--
-- Deploy order: this applies minutes after merge and the OTA publishes separately.
--   * New bundle before this lands: a 2026-10-14 grant is refused as unknown_consent_disclosure;
--     the app classifies that as rejected, keeps the grant, reports once and resends it, and it
--     records once this lands (granted_at clamped to at least published_at). Until then the gate
--     stays closed, so nothing is sent on a grant the ledger has not recorded.
--   * Old bundle after this lands: a 2026-10-08 grant is refused as consent_disclosure_retired
--     (the retirement check runs before the idempotent lookup). The app classifies it as rejected:
--     kept on the device, reported once to Sentry, no ledger row, until the OTA reaches that
--     install, which drops it unsent and asks again. Nothing is sent to PostHog without a ledger
--     row.
--
-- One idempotent insert and one idempotent update; safe to re-run. The Supabase CLI applies
-- migrations statement by statement, not in one transaction: the insert comes first, so if the
-- update never ran both versions stay grantable, which is no worse than the state before this
-- migration.
set lock_timeout = '5s';
set statement_timeout = '30s';

insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('analytics', 'goodparts', '2026-10-14',
        '220f343cb71883297be7bcc8ff6c5213808a5ed1e7090e4e820a08bb5250a473',
        '2026-10-14 19:04:24+00')
on conflict (kind, app, version) do nothing;

-- greatest(): retired_at may not precede published_at (consent_disclosures_retired_after_published).
update public.consent_disclosures d
   set retired_at = greatest(now(), d.published_at)
 where d.kind = 'analytics' and d.app = 'goodparts' and d.version = '2026-10-08'
   and d.retired_at is null;

reset statement_timeout;
reset lock_timeout;
