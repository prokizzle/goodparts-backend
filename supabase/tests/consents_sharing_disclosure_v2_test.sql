-- The ChatGPT connector's sharing disclosure 2026-10-03 (GOO-932), from
-- 20261003000001_chatgpt_sharing_disclosure_v2.sql:
--   * the registry holds ('sharing', 'goodparts', '2026-10-03') with the hash of the consent
--     page's corrected text and the time it was written, and it is live;
--   * 2026-10-01 stays in the registry with its hash, retired: a new grant of it is refused;
--   * retirement alone does not close a grant recorded under 2026-10-01, which is why the
--     migration refuses to run while one is live (decision 023: a version that names more may
--     not leave older grants standing);
--   * the consent page's call records a live grant of 2026-10-03 on web_oauth_consent, keyed by
--     the OAuth authorization id, and a retried Allow returns the same row;
--   * a hash other than the registered one is refused.
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c9320000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit932@test.dev', now(), now(), false),
       ('c9320000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit932b@test.dev', now(), now(), false);

-- A grant of 2026-10-01 written after the migration ran (the migration's guard refuses to run
-- over a live one). Written directly: grant_consent now refuses that version.
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
values ('c9320000-0000-0000-0000-0000000000a2', 'sharing', 'goodparts', '2026-10-01',
        'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718', 'web_oauth_consent',
        '7d0b4f3a-5e1c-4c55-9a51-3f1d2c4b5a01', '2026-10-02 12:00:00+00');

select is(
  (select text_sha256 || ' ' || published_at::text || ' ' || (retired_at is null)::text
     from public.consent_disclosures
    where kind = 'sharing' and app = 'goodparts' and version = '2026-10-03'),
  '54b4eaf20766eca42fde72e1c5d9e9b27913f82f44a67f4d1231e0b3ee03f711 2026-10-03 18:07:57+00 true',
  'the corrected sharing disclosure is seeded with its text''s hash and when it was written, live');
select is(
  (select text_sha256 || ' ' || (retired_at is not null)::text from public.consent_disclosures
    where kind = 'sharing' and app = 'goodparts' and version = '2026-10-01'),
  'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718 true',
  '2026-10-01 is kept with its hash, so a grant of it stays verifiable, and is retired');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9320000-0000-0000-0000-0000000000a2","role":"authenticated"}';

select results_eq(
  $$ select version, disclosure_sha256, revoked_at is null from public.my_consents() $$,
  $$ values ('2026-10-01'::text, 'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718'::text, true) $$,
  'retirement alone leaves a 2026-10-01 grant live, so the migration guards against one instead');

set local "request.jwt.claims" = '{"sub":"c9320000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select throws_ok(
  $$ select public.grant_consent('sharing', 'goodparts', '2026-10-01',
       'a6f7a5837742bc0fe647f1241cef78038567b5cd721bc125ca282804e0cfa718',
       'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) $$,
  '22023', 'consent_disclosure_retired', 'a new grant of the retired 2026-10-01 text is refused');
select throws_ok(
  $$ select public.grant_consent('sharing', 'goodparts', '2026-10-03', repeat('e', 64),
       'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) $$,
  '22023', 'disclosure_mismatch', 'a hash other than the registered text''s is refused');

select lives_ok(
  $$ select public.grant_consent('sharing', 'goodparts', '2026-10-03',
       '54b4eaf20766eca42fde72e1c5d9e9b27913f82f44a67f4d1231e0b3ee03f711',
       'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) $$,
  'the consent page records the 2026-10-03 sharing grant before approving');
select results_eq(
  $$ select kind, app, version, channel, revoked_at is null from public.my_consents() $$,
  $$ values ('sharing'::text, 'goodparts'::text, '2026-10-03'::text, 'web_oauth_consent'::text, true) $$,
  'one live sharing grant of 2026-10-03, from the OAuth consent page');
select ok(
  (select granted_at >= '2026-10-03 18:07:57+00'::timestamptz from public.my_consents()),
  'never granted before the text was written');
select is(
  (public.grant_consent('sharing', 'goodparts', '2026-10-03',
     '54b4eaf20766eca42fde72e1c5d9e9b27913f82f44a67f4d1231e0b3ee03f711',
     'web_oauth_consent', '0b6f1c1e-7e0a-4c55-9a51-3f1d2c4b5a69', now()) ->> 'id')::bigint,
  (select id from public.my_consents()),
  'a retried Allow for the same authorization returns the row already recorded');
select is(
  (select count(*)::integer from public.my_consents()), 1, 'and records nothing new');

select * from finish();
rollback;
