-- Register the ChatGPT connector's sharing disclosure in the consent ledger (GOO-917, the GOO-893
-- follow-up named in decision 023).
--
-- 20261002000001 seeded no sharing text: the OAuth consent page's wording was JSX with links, not
-- one versioned string, so nothing could record a grant of it. apps/goodparts-web now renders that
-- wording from SHARING_DISCLOSURE_PARAGRAPHS (src/lib/sharing-consent.ts) and records
-- grant_consent('sharing', 'goodparts', '2026-10-01', <this hash>, 'web_oauth_consent',
-- <authorization id>, now()) before it approves the authorization. The hash is of the visible
-- text of those seven paragraphs, joined by a blank line: link targets and emphasis are not text,
-- and the line naming the OAuth client and the requested-scope line, which vary per request, are
-- outside it.
--
-- published_at is the commit that set this exact text on main (63f95161, #765,
-- 2026-10-01 18:59:42 -0500, which changed its last sentence); no one can have seen it earlier.
-- backend/supabase/manifests/consent-disclosures.json carries the same row
-- (scripts/consent-disclosures.test.mjs), and the web's sharing-consent.test.ts holds the hash to
-- the rendered text.
--
-- One idempotent insert; safe to re-run, and nothing else changes. The Supabase CLI applies
-- migrations statement by statement, not in one transaction.
set lock_timeout = '5s';
set statement_timeout = '30s';

insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('sharing', 'goodparts', '2026-10-01',
        'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718',
        '2026-10-01 23:59:42+00')
on conflict (kind, app, version) do nothing;

reset statement_timeout;
reset lock_timeout;
