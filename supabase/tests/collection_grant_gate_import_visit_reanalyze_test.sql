-- GOO-1020 part C2: import_entries, create_visit and reanalyze_entry refuse journal text without a
-- live collection grant, behind the collection_grant_gate switch
-- (…_collection_grant_gate_import_visit_reanalyze.sql). C1's test covers the take admits.
--
-- What this file holds them to:
--   1. Switch off (as seeded): an account with no grant at all imports, saves a Visit and asks for
--      reanalysis, as before GOO-1020.
--   2. Switch on: each refuses that account with collection_grant_missing (P0001) and writes
--      nothing; a grant carried in from a claimed anonymous account is refused too; an account with
--      its own live grant at the current version is admitted by all three.
--   3. In all three bodies the grant check comes after the withdrawal check.
-- The paywall switch is turned off so the trial plays no part in the setup takes. Versions are
-- read from the registry, not pinned. Synthetic names and ids only (GOO-943).
begin;
select plan(13);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select ('c1020c20-0000-0000-0000-0000000000' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'kit1020c2-' || n || '@test.dev', now(), now()
  from unnest(array['a1', 'a2', 'a3', 'a4']) as n;
-- a1: no grant. a2: its own live grant at the current version. a3: only a grant carried in from a
-- claimed anonymous account (a4).

update public.kill_switches set enabled = false where app = 'goodparts' and key = 'paywall';

insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at, carried_to, carried_at)
select g.uid::uuid, 'collection', 'goodparts', d.version, d.text_sha256, 'app_onboarding',
       'kit1020c2:' || g.uid, greatest(d.published_at, now() - interval '1 minute'),
       g.carried_to::uuid, case when g.carried_to is null then null else now() end
  from public.consent_disclosures d,
       (values ('c1020c20-0000-0000-0000-0000000000a2', null),
               ('c1020c20-0000-0000-0000-0000000000a4', 'c1020c20-0000-0000-0000-0000000000a3'))
         as g(uid, carried_to)
 where d.kind = 'collection' and d.app = 'goodparts' and d.retired_at is null and d.published_at <= now();

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values ('c1020c2a-0000-0000-0000-0000000000a1', 'c1020c20-0000-0000-0000-0000000000a1',
        'The Planner', 'the_planner', 'MANAGER', 1, now(), now()),
       ('c1020c2a-0000-0000-0000-0000000000a2', 'c1020c20-0000-0000-0000-0000000000a2',
        'The Planner', 'the_planner', 'MANAGER', 1, now(), now());

create function pg_temp.as_user(p_uid text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

create function pg_temp.import(p_tag text) returns text language sql as $$
  select format($q$ select public.import_entries('text',
    '[{"text":"An imported page about a quiet week at the lake, kept for the grant gate"}]'::jsonb,
    'kit1020c2-import-%s') $q$, p_tag)
$$;

create function pg_temp.visit(p_part text, p_tag text) returns text language sql as $$
  select format($q$ select public.create_visit('part', %L, 'unblend-manager-feel',
    now() - interval '10 minutes', now() - interval '5 minutes', 'curious', null,
    'A synthetic note for the grant gate.', 'kit1020c2-visit-%s') $q$, p_part, p_tag)
$$;

create function pg_temp.reanalyze(p_uid text) returns text language sql as $$
  select format($q$ select public.reanalyze_entry(%L) $q$,
    (select id from public.entries where user_id = p_uid::uuid order by created_at limit 1))
$$;

-- One take each, admitted with the switch off, for reanalysis to work on.
select pg_temp.as_user('c1020c20-0000-0000-0000-0000000000a1');
set local role authenticated;
select public.submit_entry('a take that will be reanalysed for the grant gate');
reset role;
select pg_temp.as_user('c1020c20-0000-0000-0000-0000000000a2');
set local role authenticated;
select public.submit_entry('a take that will be reanalysed for the grant gate');
reset role;

-- ---- 1. Switch off: admitted as before ----------------------------------------------------------

select pg_temp.as_user('c1020c20-0000-0000-0000-0000000000a1');
set local role authenticated;
select lives_ok(pg_temp.import('off'), 'switch off: import_entries admits an account with no grant');
select lives_ok(pg_temp.visit('c1020c2a-0000-0000-0000-0000000000a1', 'off'),
  'switch off: create_visit admits it');
select lives_ok(pg_temp.reanalyze('c1020c20-0000-0000-0000-0000000000a1'),
  'switch off: reanalyze_entry admits it');
reset role;

-- ---- 2. Switch on --------------------------------------------------------------------------------

update public.kill_switches set enabled = true where app = 'goodparts' and key = 'collection_grant_gate';

select pg_temp.as_user('c1020c20-0000-0000-0000-0000000000a1');
set local role authenticated;
select throws_ok(pg_temp.import('on'), 'P0001', 'collection_grant_missing',
  'switch on: import_entries refuses an account with no grant');
select throws_ok(pg_temp.visit('c1020c2a-0000-0000-0000-0000000000a1', 'on'), 'P0001', 'collection_grant_missing',
  'switch on: create_visit refuses it');
select throws_ok(pg_temp.reanalyze('c1020c20-0000-0000-0000-0000000000a1'), 'P0001', 'collection_grant_missing',
  'switch on: reanalyze_entry refuses it');
reset role;

select is((select count(*)::int from public.entries where user_id = 'c1020c20-0000-0000-0000-0000000000a1'),
  2, 'the refused import wrote nothing: the setup take and the switch-off import only');
select is((select count(*)::int from public.part_visits where user_id = 'c1020c20-0000-0000-0000-0000000000a1'),
  1, 'the refused Visit wrote nothing: the switch-off Visit only');

select pg_temp.as_user('c1020c20-0000-0000-0000-0000000000a3');
set local role authenticated;
select throws_ok(pg_temp.import('carried'), 'P0001', 'collection_grant_missing',
  'a grant carried in by a claim does not admit the claiming account');
reset role;

select pg_temp.as_user('c1020c20-0000-0000-0000-0000000000a2');
set local role authenticated;
select lives_ok(pg_temp.import('granted'), 'switch on: import_entries admits an account with its own live grant');
select lives_ok(pg_temp.visit('c1020c2a-0000-0000-0000-0000000000a2', 'granted'),
  'switch on: create_visit admits it');
select lives_ok(pg_temp.reanalyze('c1020c20-0000-0000-0000-0000000000a2'),
  'switch on: reanalyze_entry admits it');
reset role;

-- ---- 3. Order -------------------------------------------------------------------------------------

select is(
  (select count(*)::int from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname in ('import_entries_sealed', 'create_visit_sealed', 'reanalyze_entry')
      and position('has_withdrawn_processing' in prosrc) > 0
      and position('has_live_collection_grant' in prosrc)
          > position('has_withdrawn_processing' in prosrc)),
  3, 'all three bodies check the grant after the withdrawal check');

select * from finish();
rollback;
