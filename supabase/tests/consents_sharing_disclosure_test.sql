-- The ChatGPT connector's sharing disclosure (GOO-917), from
-- 20261002000005_chatgpt_sharing_disclosure.sql:
--   * the registry holds ('sharing', 'goodparts', '2026-10-01') with the hash of the consent
--     page's text and the time that text was set;
--   * a new grant of it is refused (retired, which grant_consent checks before the hash).
-- Since GOO-932 (20261003000001) 2026-10-01 is retired for new grants; the grant flow is tested
-- against its successor in consents_sharing_disclosure_v2_test.sql, and the retirement there.
begin;
select plan(3);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c9170000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit917@test.dev', now(), now(), false);

select is(
  (select text_sha256 || ' ' || published_at::text from public.consent_disclosures
    where kind = 'sharing' and app = 'goodparts' and version = '2026-10-01'),
  'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718 2026-10-01 23:59:42+00',
  'the connector''s sharing disclosure is seeded with the consent page text''s hash and the commit that set it');
select ok(
  (select retired_at is not null from public.consent_disclosures
    where kind = 'sharing' and app = 'goodparts' and version = '2026-10-01'),
  'and it is retired for new grants by its successor (GOO-932)');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9170000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select throws_ok(
  $$ select public.grant_consent('sharing', 'goodparts', '2026-10-01',
       'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718',
       'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) $$,
  '22023', 'consent_disclosure_retired', 'a new grant of it, even with its own hash, is refused');

select * from finish();
rollback;
