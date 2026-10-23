-- GOO-1020 part D: public.collection_grant_refused(uid), the gate the four GoodParts edge functions
-- ask with the service key (…_collection_grant_refused_rpc.sql).
--
-- What this file holds it to:
--   1. Grants: service_role may execute it; PUBLIC, anon and authenticated may not.
--   2. Switch off (as seeded): false for every account, so nothing changes on merge.
--   3. Switch on: true for an account with no grant and for one with only a carried grant; false
--      for one with its own live grant at the current version.
--   4. It runs for service_role, through the definer, although service_role has no USAGE on
--      schema private.
-- Versions are read from the registry, not pinned. Synthetic names and ids only (GOO-943).
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select ('c1020d00-0000-0000-0000-0000000000' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'kit1020d-' || n || '@test.dev', now(), now()
  from unnest(array['a1', 'a2', 'a3', 'a4']) as n;
-- a1: no grant. a2: its own live grant. a3: only a grant carried in from a claimed account (a4).

insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at, carried_to, carried_at)
select g.uid::uuid, 'collection', 'goodparts', d.version, d.text_sha256, 'app_onboarding',
       'kit1020d:' || g.uid, greatest(d.published_at, now() - interval '1 minute'),
       g.carried_to::uuid, case when g.carried_to is null then null else now() end
  from public.consent_disclosures d,
       (values ('c1020d00-0000-0000-0000-0000000000a2', null),
               ('c1020d00-0000-0000-0000-0000000000a4', 'c1020d00-0000-0000-0000-0000000000a3'))
         as g(uid, carried_to)
 where d.kind = 'collection' and d.app = 'goodparts' and d.retired_at is null and d.published_at <= now();

-- ---- 1. Grants -------------------------------------------------------------------------------------

select ok(has_function_privilege('service_role', 'public.collection_grant_refused(uuid)', 'execute'),
  'service_role may execute collection_grant_refused');
select ok(not has_function_privilege('authenticated', 'public.collection_grant_refused(uuid)', 'execute'),
  'authenticated may not');
select ok(not has_function_privilege('anon', 'public.collection_grant_refused(uuid)', 'execute'),
  'anon may not');
select is(
  (select prosecdef from pg_proc where oid = 'public.collection_grant_refused(uuid)'::regprocedure),
  true, 'it is SECURITY DEFINER, as has_withdrawn_processing is');

-- ---- 2. Switch off ---------------------------------------------------------------------------------

select is(public.collection_grant_refused('c1020d00-0000-0000-0000-0000000000a1'), false,
  'switch off: an account with no grant is not refused');

-- ---- 3. Switch on ----------------------------------------------------------------------------------

update public.kill_switches set enabled = true where app = 'goodparts' and key = 'collection_grant_gate';

select is(public.collection_grant_refused('c1020d00-0000-0000-0000-0000000000a1'), true,
  'switch on: an account with no grant is refused');
select is(public.collection_grant_refused('c1020d00-0000-0000-0000-0000000000a3'), true,
  'switch on: a grant carried in by a claim does not count');
select is(public.collection_grant_refused('c1020d00-0000-0000-0000-0000000000a2'), false,
  'switch on: an account with its own live grant is not refused');

-- ---- 4. As service_role ------------------------------------------------------------------------------

select ok(not has_schema_privilege('service_role', 'private', 'usage'),
  'service_role holds no USAGE on schema private');
set local role service_role;
select is(public.collection_grant_refused('c1020d00-0000-0000-0000-0000000000a1'), true,
  'service_role: runs through the definer and refuses an account with no grant');
select is(public.collection_grant_refused('c1020d00-0000-0000-0000-0000000000a2'), false,
  'service_role: and admits one with its own live grant');
reset role;

select * from finish();
rollback;
