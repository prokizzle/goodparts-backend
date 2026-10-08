-- The GoodParts cloud collection disclosure 2026-10-08.2 (GOO-918): the consent's title names
-- storing and analysing the journal, not only transcription. Summary and full text are unchanged.
--   * the registry holds ('collection', 'goodparts', '2026-10-08.2') with the hash of the title,
--     summary and full text joined (the manifest's row) and when Nick's decision was recorded,
--     and it is live;
--   * 2026-10-08 stays in the registry with its hash, retired;
--   * a grant already recorded under 2026-10-08 stays live as evidence; re-consent comes from the
--     app's version bump, not from a server revoke (decision 023);
--   * at the retired version grant_consent raises consent_disclosure_retired (22023) and records
--     nothing, for a new client key and for a resend of a grant already recorded alike, because
--     the retirement check runs before the idempotent lookup. Old OTA bundles keep sending
--     2026-10-08 grants; the app classifies that refusal as `rejected` (consentLedgerState.ts):
--     the grant stays on that device, is reported once, and processing is unaffected;
--   * a 2026-10-08.2 grant is recorded, never before its publication, and a retry with the same
--     client key returns the same row;
--   * 2026-10-08's hash is refused for 2026-10-08.2.
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c9180000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit918@test.dev', now(), now(), false),
       ('c9180000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit918b@test.dev', now(), now(), false);

-- A grant of 2026-10-08 recorded before the migration ran. Written directly: grant_consent now
-- refuses that version.
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
values ('c9180000-0000-0000-0000-0000000000a2', 'collection', 'goodparts', '2026-10-08',
        '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583', 'app_onboarding',
        'cloud:2026-10-08:1', '2026-10-08 12:00:00+00');

select is(
  (select text_sha256 || ' ' || published_at::text || ' ' || (retired_at is null)::text
     from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and version = '2026-10-08.2'),
  'eab0d5c5760bdd1ea879061b3f516b0d694f3e6a27764e32cf4b9fbb43b36480 2026-10-08 18:42:57+00 true',
  'the store-and-analyse disclosure is seeded with its text''s hash and its publication, live');
select is(
  (select text_sha256 || ' ' || (retired_at is not null)::text
          || ' ' || (retired_at >= published_at)::text
     from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and version = '2026-10-08'),
  '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583 true true',
  '2026-10-08 is kept with its hash, so a grant of it stays verifiable, and is retired');
select is(
  (select count(*)::integer from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and retired_at is null),
  1, 'exactly one GoodParts collection version is grantable');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9180000-0000-0000-0000-0000000000a2","role":"authenticated"}';

select results_eq(
  $$ select version, disclosure_sha256, revoked_at is null from public.my_consents() $$,
  $$ values ('2026-10-08'::text, '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583'::text, true) $$,
  'retirement leaves a recorded 2026-10-08 grant live as evidence; the app asks again instead');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08',
       '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583',
       'app_onboarding', 'cloud:2026-10-08:1', now()) $$,
  '22023', 'consent_disclosure_retired',
  'an old bundle resending a grant already recorded under the retired version is refused too');

set local "request.jwt.claims" = '{"sub":"c9180000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08',
       '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583',
       'app_record_prompt', 'cloud:2026-10-08:2', now()) $$,
  '22023', 'consent_disclosure_retired', 'a new grant of the transcription-titled text is refused');
select is(
  (select count(*)::integer from public.my_consents()), 0, 'and the refusal records nothing');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2',
       '6b92866d019935433ce2685f6bdd4139eb97fa74917f52d3fc7d71c787a24583',
       'app_onboarding', 'cloud:2026-10-08.2:1', now()) $$,
  '22023', 'disclosure_mismatch',
  'the transcription-titled text''s hash does not attest the new screen: it is refused for 2026-10-08.2');

select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2',
       'eab0d5c5760bdd1ea879061b3f516b0d694f3e6a27764e32cf4b9fbb43b36480',
       'app_onboarding', 'cloud:2026-10-08.2:1', now() - interval '30 days') $$,
  'the app records a 2026-10-08.2 grant');
select results_eq(
  $$ select kind, app, version, channel, revoked_at is null from public.my_consents() $$,
  $$ values ('collection'::text, 'goodparts'::text, '2026-10-08.2'::text, 'app_onboarding'::text, true) $$,
  'one live collection grant of 2026-10-08.2');
select ok(
  (select granted_at >= '2026-10-08 18:42:57+00'::timestamptz from public.my_consents()),
  'never granted before the disclosure was published, even when the device says earlier');
select is(
  (public.grant_consent('collection', 'goodparts', '2026-10-08.2',
     'eab0d5c5760bdd1ea879061b3f516b0d694f3e6a27764e32cf4b9fbb43b36480',
     'app_onboarding', 'cloud:2026-10-08.2:1', now()) ->> 'id')::bigint,
  (select id from public.my_consents()),
  'a resent grant with the same client key returns the row already recorded');

select * from finish();
rollback;
