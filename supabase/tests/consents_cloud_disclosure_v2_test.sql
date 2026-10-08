-- The GoodParts cloud collection disclosure 2026-10-07 (GOO-996), from
-- 20261007000100_cloud_collection_disclosure_v2.sql:
--   * the registry holds ('collection', 'goodparts', '2026-10-07') with the hash of the text that
--     names AWS as the worker host and the time it was written; GOO-1003 (20261008000010) has
--     since retired it, so the grant checks below re-open it inside this transaction to replay the
--     window in which it was the live version (consents_cloud_disclosure_v3_test.sql covers its
--     retirement);
--   * 2026-10-01 stays in the registry with its hash, retired: a new grant of it is refused;
--   * a grant already recorded under 2026-10-01 stays live as evidence; re-consent comes from
--     the app's version bump, not from a server revoke (decision 023);
--   * a 2026-10-07 grant is recorded, never before the text was written, and a retry with the
--     same client key returns the same row;
--   * a hash other than the registered one is refused.
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c9960000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit996@test.dev', now(), now(), false),
       ('c9960000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit996b@test.dev', now(), now(), false);

-- A grant of 2026-10-01 recorded before the migration ran. Written directly: grant_consent now
-- refuses that version.
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
values ('c9960000-0000-0000-0000-0000000000a2', 'collection', 'goodparts', '2026-10-01',
        'f5bb9ac42e7c6a790bbd950f11d149997dd3c86a40a94d9aeb1f64260b61be39', 'app_onboarding',
        'cloud:2026-10-01:1', '2026-10-03 12:00:00+00');

select is(
  (select text_sha256 || ' ' || published_at::text
     from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and version = '2026-10-07'),
  '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7 2026-10-07 21:58:56+00',
  'the AWS-worker cloud disclosure is seeded with its text''s hash and when it was written');

-- Replay the window between 20261007000100 and 20261008000010, when 2026-10-07 was live.
update public.consent_disclosures set retired_at = null
 where kind = 'collection' and app = 'goodparts' and version = '2026-10-07';
select is(
  (select text_sha256 || ' ' || (retired_at is not null)::text
          || ' ' || (retired_at >= published_at)::text
     from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and version = '2026-10-01'),
  'f5bb9ac42e7c6a790bbd950f11d149997dd3c86a40a94d9aeb1f64260b61be39 true true',
  '2026-10-01 is kept with its hash, so a grant of it stays verifiable, and is retired');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9960000-0000-0000-0000-0000000000a2","role":"authenticated"}';

select results_eq(
  $$ select version, disclosure_sha256, revoked_at is null from public.my_consents() $$,
  $$ values ('2026-10-01'::text, 'f5bb9ac42e7c6a790bbd950f11d149997dd3c86a40a94d9aeb1f64260b61be39'::text, true) $$,
  'retirement leaves a recorded 2026-10-01 grant live as evidence; the app asks again instead');

set local "request.jwt.claims" = '{"sub":"c9960000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-01',
       'f5bb9ac42e7c6a790bbd950f11d149997dd3c86a40a94d9aeb1f64260b61be39',
       'app_record_prompt', 'cloud:2026-10-01:2', now()) $$,
  '22023', 'consent_disclosure_retired', 'a new grant of the retired Google Cloud text is refused');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-07', repeat('e', 64),
       'app_record_prompt', 'cloud:2026-10-07:1', now()) $$,
  '22023', 'disclosure_mismatch', 'a hash other than the registered text''s is refused');

select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-07',
       '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7',
       'app_record_prompt', 'cloud:2026-10-07:1', now() - interval '30 days') $$,
  'the app records a 2026-10-07 grant');
select results_eq(
  $$ select kind, app, version, channel, revoked_at is null from public.my_consents() $$,
  $$ values ('collection'::text, 'goodparts'::text, '2026-10-07'::text, 'app_record_prompt'::text, true) $$,
  'one live collection grant of 2026-10-07');
select ok(
  (select granted_at >= '2026-10-07 21:58:56+00'::timestamptz from public.my_consents()),
  'never granted before the text was written, even when the device says earlier');
select is(
  (public.grant_consent('collection', 'goodparts', '2026-10-07',
     '471c35244fcbe46f5dbe0bc5e5f8f43eca5f9f14c7f374d1e57294e8408f64a7',
     'app_record_prompt', 'cloud:2026-10-07:1', now()) ->> 'id')::bigint,
  (select id from public.my_consents()),
  'a resent grant with the same client key returns the row already recorded');
select is(
  (select count(*)::integer from public.my_consents()), 1, 'and records nothing new');

select * from finish();
rollback;
