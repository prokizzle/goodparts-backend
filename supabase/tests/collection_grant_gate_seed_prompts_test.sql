-- GOO-1020 part C3: seed_prompts refuses without a live collection grant, behind the
-- collection_grant_gate switch (…_collection_grant_gate_seed_prompts.sql).
--
-- What this file holds it to:
--   1. Switch off (as seeded): an account with no grant is seeded, as before GOO-1020.
--   2. Switch on: an account with no grant is refused with collection_grant_missing (P0001) and
--      nothing is claimed; a grant carried in from a claimed anonymous account is refused too; an
--      account with its own live grant at the current version is seeded.
--   3. A withdrawn account still gets processing_withdrawn, and the grant check comes after the
--      withdrawal check in the body.
-- Versions are read from the registry, not pinned. Synthetic names and ids only (GOO-943).
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select ('c1020c30-0000-0000-0000-0000000000' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'kit1020c3-' || n || '@test.dev', now(), now()
  from unnest(array['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) as n;
-- a1, a2: no grant. a3: only a grant carried in from a claimed anonymous account (a5). a4: its own
-- live grant at the current version. a6: withdrawn, no grant.

insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at, carried_to, carried_at)
select g.uid::uuid, 'collection', 'goodparts', d.version, d.text_sha256, 'app_onboarding',
       'kit1020c3:' || g.uid, greatest(d.published_at, now() - interval '1 minute'),
       g.carried_to::uuid, case when g.carried_to is null then null else now() end
  from public.consent_disclosures d,
       (values ('c1020c30-0000-0000-0000-0000000000a4', null),
               ('c1020c30-0000-0000-0000-0000000000a5', 'c1020c30-0000-0000-0000-0000000000a3'))
         as g(uid, carried_to)
 where d.kind = 'collection' and d.app = 'goodparts' and d.retired_at is null and d.published_at <= now();

create function pg_temp.as_user(p_uid text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

-- ---- 1. Switch off ---------------------------------------------------------------------------------

select pg_temp.as_user('c1020c30-0000-0000-0000-0000000000a1');
set local role authenticated;
select is(public.seed_prompts('The Planner', 'calm'), true,
  'switch off: an account with no grant is seeded, as before');
reset role;

-- ---- 2. Switch on ----------------------------------------------------------------------------------

update public.kill_switches set enabled = true where app = 'goodparts' and key = 'collection_grant_gate';

select pg_temp.as_user('c1020c30-0000-0000-0000-0000000000a2');
set local role authenticated;
select throws_ok($$ select public.seed_prompts('The Planner', 'calm') $$,
  'P0001', 'collection_grant_missing', 'switch on: an account with no grant is refused');
reset role;
select is(
  (select count(*)::int from public.profiles
    where user_id = 'c1020c30-0000-0000-0000-0000000000a2' and prompts_seeded_at is not null),
  0, 'the refusal claimed nothing: no seeded profile');

select pg_temp.as_user('c1020c30-0000-0000-0000-0000000000a3');
set local role authenticated;
select throws_ok($$ select public.seed_prompts('The Planner', 'calm') $$,
  'P0001', 'collection_grant_missing', 'a grant carried in by a claim does not count');
reset role;

select pg_temp.as_user('c1020c30-0000-0000-0000-0000000000a4');
set local role authenticated;
select is(public.seed_prompts('The Planner', 'calm'), true,
  'switch on: an account with its own live grant is seeded');
reset role;

-- ---- 3. Order --------------------------------------------------------------------------------------

select pg_temp.as_user('c1020c30-0000-0000-0000-0000000000a6');
set local role authenticated;
select lives_ok($$ select public.withdraw_account_processing('collection') $$,
  'an account with no grant withdraws collection');
select throws_ok($$ select public.seed_prompts('The Planner', 'calm') $$,
  'P0001', 'processing_withdrawn', 'a withdrawn account still gets processing_withdrawn, not the grant code');
reset role;

select ok(
  (select position('has_live_collection_grant' in prosrc) > position('has_withdrawn_processing' in prosrc)
          and position('has_withdrawn_processing' in prosrc) > 0
     from pg_proc where oid = 'public.seed_prompts(text,text)'::regprocedure),
  'the grant check comes after the withdrawal check');
select ok(
  (select position('has_live_collection_grant' in prosrc) < position('insert into public.profiles' in prosrc)
     from pg_proc where oid = 'public.seed_prompts(text,text)'::regprocedure),
  'and before the first write');

select * from finish();
rollback;
