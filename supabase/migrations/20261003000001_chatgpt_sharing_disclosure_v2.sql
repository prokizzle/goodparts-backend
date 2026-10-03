-- Publish the ChatGPT connector's sharing disclosure 2026-10-03 and retire 2026-10-01 for new
-- grants (GOO-932).
--
-- 2026-10-01 (20261002000005, GOO-917) says get_entry returns, for each part, "the emotions,
-- behaviours, strategies and body sensations recorded". GOO-929 (20261002000011) dropped those
-- never-written entry_parts columns and the connector stopped selecting them, so that sentence
-- over-states what is shared. Versioned text is never edited in place: apps/goodparts-web's
-- SHARING_DISCLOSURE_PARAGRAPHS (src/lib/sharing-consent.ts) restates its first paragraph from
-- what the connector's tools return today (src/lib/mcp-journal-reads.ts) and keeps the other six
-- paragraphs, and this seeds the hash of the new visible text.
--
-- published_at is when that text was written (2026-10-03 18:07:57 UTC), before any commit or
-- deploy could show it, so it is a lower bound on when anyone saw it. The manifest carries the
-- same row (scripts/consent-disclosures.test.mjs) and the web's sharing-consent.test.ts holds
-- the hash to the rendered text.
--
-- 2026-10-03 is not only a narrowing. Besides dropping the four never-written fields it names,
-- for the first time, data the connector already returned under 2026-10-01: entry titles, dates
-- and mood scores; each part's sentiment, description, summary, frequency and first/last seen;
-- each person's relationship, frequency and mention dates; per-mention context in a person's
-- history; the entries supporting each insight; and open reflection prompts. Read strictly
-- (MHMDA, CCPA sensitive personal information, GDPR Art. 9: consent names the categories
-- shared), a 2026-10-01 grant did not specifically cover those, so it cannot stand as consent to
-- them. Decision 023: a version that discloses anything the previous one did not name may not
-- leave older grants live.
--
-- Retirement alone does not close a grant: grant_consent refuses NEW grants of a retired
-- version, nothing else reads retired_at, and no gate compares a grant's version with the latest
-- (decision 023: "No gate requires an active consent row"). So this refuses to run while any live
-- sharing grant of 2026-10-01 exists; those people would need to be revoked (OAuth grant and
-- ledger row, as revoke_connector_sharing does) or asked again first. Production held no sharing
-- grant and no live OAuth consent when this was written, and the connector is off (GOO-862), so
-- the check passes and nobody needs to consent again. 2026-10-01 stays in the registry with its
-- hash, so any historical grant of it stays verifiable.
--
-- Deploy order: this applies minutes after merge and the web deploys separately. Until both
-- have landed, Allow on the consent page fails closed: the old page sends the retired
-- 2026-10-01 (consent_disclosure_retired), or the new page sends 2026-10-03 before it is seeded
-- (unknown_consent_disclosure). A refused grant approves nothing, so no connection is made
-- without a recorded consent. Keep the connector off (GOO-862) until both are live.
--
-- One guard, one idempotent insert and one idempotent update; safe to re-run. The Supabase CLI
-- applies migrations statement by statement, not in one transaction: if the update never ran,
-- the old version stays grantable beside the new one, which is the state before this migration.
set lock_timeout = '5s';
set statement_timeout = '30s';

do $$
begin
  if exists (
    select 1 from public.consents c
     where c.kind = 'sharing' and c.app = 'goodparts' and c.version = '2026-10-01'
       and c.revoked_at is null
  ) then
    raise exception 'live 2026-10-01 sharing grants exist; 2026-10-03 names data they did not cover, so revoke them or re-consent before publishing it (GOO-932, decision 023)'
      using errcode = '55000';
  end if;
end
$$;

insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('sharing', 'goodparts', '2026-10-03',
        '54b4eaf20766eca42fde72e1c5d9e9b27913f82f44a67f4d1231e0b3ee03f711',
        '2026-10-03 18:07:57+00')
on conflict (kind, app, version) do nothing;

-- greatest(): retired_at may not precede published_at (consent_disclosures_retired_after_published).
update public.consent_disclosures d
   set retired_at = greatest(now(), d.published_at)
 where d.kind = 'sharing' and d.app = 'goodparts' and d.version = '2026-10-01'
   and d.retired_at is null;

reset statement_timeout;
reset lock_timeout;
