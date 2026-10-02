-- The ChatGPT connector's sharing disclosure (GOO-917), from
-- 20261002000005_chatgpt_sharing_disclosure.sql:
--   * the registry holds ('sharing', 'goodparts', '2026-10-01') with the hash of the consent
--     page's text and the time that text was set, and it is not retired;
--   * the consent page's call records a live sharing grant on channel web_oauth_consent, keyed by
--     the OAuth authorization id, and a retried Allow returns the same row;
--   * a hash other than the registered one is refused.
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c9170000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit917@test.dev', now(), now(), false);

select is(
  (select text_sha256 || ' ' || published_at::text from public.consent_disclosures
    where kind = 'sharing' and app = 'goodparts' and version = '2026-10-01'),
  'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718 2026-10-01 23:59:42+00',
  'the connector''s sharing disclosure is seeded with the consent page text''s hash and the commit that set it');
select ok(
  (select retired_at is null from public.consent_disclosures
    where kind = 'sharing' and app = 'goodparts' and version = '2026-10-01'),
  'and it is not retired');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9170000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select throws_ok(
  $$ select public.grant_consent('sharing', 'goodparts', '2026-10-01', repeat('e', 64),
       'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) $$,
  '22023', 'disclosure_mismatch', 'a hash other than the registered text''s is refused');

select lives_ok(
  $$ select public.grant_consent('sharing', 'goodparts', '2026-10-01',
       'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718',
       'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) $$,
  'the consent page records the sharing grant before approving');

select results_eq(
  $$ select kind, app, version, channel, revoked_at is null from public.my_consents() $$,
  $$ values ('sharing'::text, 'goodparts'::text, '2026-10-01'::text, 'web_oauth_consent'::text, true) $$,
  'one live sharing grant, from the OAuth consent page');

select is(
  (public.grant_consent('sharing', 'goodparts', '2026-10-01',
     'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718',
     'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) ->> 'id')::bigint,
  (select id from public.my_consents()),
  'a retried Allow for the same authorization returns the row already recorded');
select is(
  (select count(*)::integer from public.my_consents()), 1, 'and records nothing new');

select * from finish();
rollback;
