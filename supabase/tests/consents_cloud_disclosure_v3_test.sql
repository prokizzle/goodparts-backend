-- The GoodParts cloud collection disclosure 2026-10-08, the layered consent (GOO-1003), from
-- 20261008000010_cloud_collection_disclosure_layered.sql:
--   * the registry holds ('collection', 'goodparts', '2026-10-08') with the hash of the title,
--     summary and full text joined (the manifest's row) and the time it was written; GOO-918
--     (20261008000300) has since retired it, so the grant checks below re-open it inside this
--     transaction to replay the window in which it was the live version
--     (consents_cloud_disclosure_v4_test.sql covers its retirement);
--   * 2026-10-07 stays in the registry with its hash, retired: a new grant of it is refused;
--   * a grant already recorded under 2026-10-07 stays live as evidence; re-consent comes from
--     the app's version bump, not from a server revoke (decision 023);
--   * a 2026-10-08 grant is recorded, never before the text was written, and a retry with the
--     same client key returns the same row;
--   * a hash other than the registered one, including 2026-10-07's, is refused.
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1003000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit1003@test.dev', now(), now(), false),
       ('c1003000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit1003b@test.dev', now(), now(), false);

-- A grant of 2026-10-07 recorded before the migration ran. Written directly: grant_consent now
-- refuses that version.
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
values ('c1003000-0000-0000-0000-0000000000a2', 'collection', 'goodparts', '2026-10-07',
        '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7', 'app_onboarding',
        'cloud:2026-10-07:1', '2026-10-07 23:00:00+00');

select is(
  (select text_sha256 || ' ' || published_at::text
     from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and version = '2026-10-08'),
  '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583 2026-10-08 01:11:49+00',
  'the layered cloud disclosure is seeded with its text''s hash and when it was written');

-- Replay the window between 20261008000010 and 20261008000300, when 2026-10-08 was live.
update public.consent_disclosures set retired_at = null
 where kind = 'collection' and app = 'goodparts' and version = '2026-10-08';
select is(
  (select text_sha256 || ' ' || (retired_at is not null)::text
          || ' ' || (retired_at >= published_at)::text
     from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and version = '2026-10-07'),
  '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7 true true',
  '2026-10-07 is kept with its hash, so a grant of it stays verifiable, and is retired');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1003000-0000-0000-0000-0000000000a2","role":"authenticated"}';

select results_eq(
  $$ select version, disclosure_sha256, revoked_at is null from public.my_consents() $$,
  $$ values ('2026-10-07'::text, '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7'::text, true) $$,
  'retirement leaves a recorded 2026-10-07 grant live as evidence; the app asks again instead');

set local "request.jwt.claims" = '{"sub":"c1003000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-07',
       '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7',
       'app_record_prompt', 'cloud:2026-10-07:2', now()) $$,
  '22023', 'consent_disclosure_retired', 'a new grant of the retired single-paragraph text is refused');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08', repeat('e', 64),
       'app_record_prompt', 'cloud:2026-10-08:1', now()) $$,
  '22023', 'disclosure_mismatch', 'a hash other than the registered text''s is refused');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08',
       '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7',
       'app_record_prompt', 'cloud:2026-10-08:1', now()) $$,
  '22023', 'disclosure_mismatch',
  'the full text''s hash alone does not attest the layered screen: it is refused for 2026-10-08');

select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08',
       '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583',
       'app_record_prompt', 'cloud:2026-10-08:1', now() - interval '30 days') $$,
  'the app records a 2026-10-08 grant');
select results_eq(
  $$ select kind, app, version, channel, revoked_at is null from public.my_consents() $$,
  $$ values ('collection'::text, 'goodparts'::text, '2026-10-08'::text, 'app_record_prompt'::text, true) $$,
  'one live collection grant of 2026-10-08');
select ok(
  (select granted_at >= '2026-10-08 01:11:49+00'::timestamptz from public.my_consents()),
  'never granted before the text was written, even when the device says earlier');
select is(
  (public.grant_consent('collection', 'goodparts', '2026-10-08',
     '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583',
     'app_record_prompt', 'cloud:2026-10-08:1', now()) ->> 'id')::bigint,
  (select id from public.my_consents()),
  'a resent grant with the same client key returns the row already recorded');
select is(
  (select count(*)::integer from public.my_consents()), 1, 'and records nothing new');

select * from finish();
rollback;
