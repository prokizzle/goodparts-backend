-- GOO-1020 part A: private.has_live_collection_grant and the collection_grant_gate switch
-- (…_collection_grant_gate.sql).
--
-- What the migration promises, and what this file holds it to:
--   1. The helper is true only for the account's own, unrevoked, non-carried, not-deleted
--      collection row for the app, at a version that is published and not retired. Each other case
--      is a row that differs from the live one in exactly that one respect: revoked, carried from a
--      claimed anonymous account (false for the anonymous account and for the account that claimed
--      it), stamped by account deletion, at a retired version, at a version not yet published, of
--      another kind, of another app. No row and a null uid are false too.
--   2. No client and no service role may call it.
--   3. The switch: collection_grant_gate is a valid key, seeded for GoodParts with enabled = false,
--      and private.feature_enabled reads it as off. Nothing else changed: the five earlier GoodParts
--      switches keep their values.
-- Versions are read from the registry, not pinned, so a later disclosure bump does not break this.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(19);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
select ('c1020000-0000-0000-0000-0000000000' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'kit1020-' || n || '@test.dev', now(), now(), n = 'a5'
  from unnest(array['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'b1', 'b2']) as n;

-- A version that is registered but not yet published.
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('collection', 'goodparts', 'kit1020-unpublished', repeat('a', 64), now() + interval '1 day');

-- One row per case. Each differs from a1's live grant in one respect only.
with cur as (
  select version, text_sha256 from public.consent_disclosures
   where kind = 'collection' and app = 'goodparts' and retired_at is null and published_at <= now()
)
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at,
   revoked_at, revoked_by, carried_to, carried_at, account_deleted_at)
select c.uid::uuid, 'collection', 'goodparts', cur.version, cur.text_sha256, 'app_onboarding',
       'kit1020:' || c.uid, now(), c.revoked_at, c.revoked_by, c.carried_to::uuid, c.carried_at,
       c.account_deleted_at
  from cur, (values
    -- a1: the live grant.
    ('c1020000-0000-0000-0000-0000000000a1', null::timestamptz, null, null, null::timestamptz, null::timestamptz),
    -- a2: revoked.
    ('c1020000-0000-0000-0000-0000000000a2', now(), 'account_holder', null, null, null),
    -- a5: an anonymous account's grant, carried to a6 by a claim.
    ('c1020000-0000-0000-0000-0000000000a5', null, null, 'c1020000-0000-0000-0000-0000000000a6', now(), null),
    -- a7: stamped by account deletion.
    ('c1020000-0000-0000-0000-0000000000a7', null, null, null, null, now())
  ) as c(uid, revoked_at, revoked_by, carried_to, carried_at, account_deleted_at);

-- a3: a live grant of a retired version (build 100's 2026-10-01 is one).
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
select 'c1020000-0000-0000-0000-0000000000a3', 'collection', 'goodparts', d.version, d.text_sha256,
       'app_onboarding', 'kit1020:retired', d.published_at
  from public.consent_disclosures d
 where d.kind = 'collection' and d.app = 'goodparts' and d.retired_at is not null
 order by d.published_at
 limit 1;

-- a4: a live grant of the version not yet published (written directly; grant_consent refuses it).
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
values ('c1020000-0000-0000-0000-0000000000a4', 'collection', 'goodparts', 'kit1020-unpublished',
        repeat('a', 64), 'app_onboarding', 'kit1020:unpublished', now());

-- a8: a live sharing grant only.
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
select 'c1020000-0000-0000-0000-0000000000a8', d.kind, d.app, d.version, d.text_sha256,
       'app_settings', 'kit1020:sharing', now()
  from public.consent_disclosures d
 where d.kind = 'sharing' and d.app = 'goodparts' and d.retired_at is null and d.published_at <= now()
 limit 1;

-- b1: a live collection grant for another app, at a version registered for it here.
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('collection', 'becomingone', 'kit1020-bo', repeat('b', 64), now() - interval '1 day')
on conflict do nothing;
insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
values ('c1020000-0000-0000-0000-0000000000b1', 'collection', 'becomingone', 'kit1020-bo',
        repeat('b', 64), 'app_onboarding', 'kit1020:bo', now());

-- ---- 1. The helper ------------------------------------------------------------------------------

select is((select count(*)::int from public.consents where user_id::text like 'c1020000-%'), 8,
  'fixture: one row per case (a1, a2, a3, a4, a5, a7, a8, b1)');

select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a1', 'goodparts'), true,
  'own, unrevoked, current published version: true');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a2', 'goodparts'), false,
  'revoked: false');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a3', 'goodparts'), false,
  'a live grant of a retired version: false (no grandfathering)');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a4', 'goodparts'), false,
  'a version not yet published: false');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a5', 'goodparts'), false,
  'the claimed anonymous account''s carried row: false for it');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a6', 'goodparts'), false,
  'a grant carried in by a claim does not count for the account that claimed it');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a7', 'goodparts'), false,
  'stamped by account deletion: false');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a8', 'goodparts'), false,
  'a sharing grant is not a collection grant');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000b1', 'goodparts'), false,
  'another app''s collection grant does not count for GoodParts');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000b1', 'becomingone'), true,
  'the app argument selects the app');
select is(private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000b2', 'goodparts'), false,
  'no rows: false');
select is(private.has_live_collection_grant(null, 'goodparts'), false, 'a null uid: false');

-- ---- 2. Who may call it -------------------------------------------------------------------------

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1020000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select throws_ok(
  $$ select private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a1', 'goodparts') $$,
  '42501', null, 'authenticated cannot call the helper');
reset role;

set local role service_role;
select throws_ok(
  $$ select private.has_live_collection_grant('c1020000-0000-0000-0000-0000000000a1', 'goodparts') $$,
  '42501', null, 'service_role cannot call the helper');
reset role;

select is(
  (select count(*)::int from information_schema.routine_privileges
    where routine_schema = 'private' and routine_name = 'has_live_collection_grant'
      and grantee in ('PUBLIC', 'anon', 'authenticated', 'service_role')),
  0, 'no execute grant to PUBLIC, anon, authenticated or service_role');

-- ---- 3. The switch ------------------------------------------------------------------------------

select is(
  (select enabled from public.kill_switches where app = 'goodparts' and key = 'collection_grant_gate'),
  false, 'collection_grant_gate is seeded for GoodParts, off');
select is(private.feature_enabled('goodparts', 'collection_grant_gate'), false,
  'feature_enabled reads the seeded switch as off: the gate is inert');
select set_eq(
  $$ select key || ':' || enabled from public.kill_switches
      where app = 'goodparts' and key in ('paywall', 'recording', 'cloud_voice', 'vault_reads', 'vault_writes') $$,
  array['paywall:true', 'recording:true', 'cloud_voice:true', 'vault_reads:false', 'vault_writes:false'],
  'the earlier GoodParts switches keep their seeded values');

select * from finish();
rollback;
