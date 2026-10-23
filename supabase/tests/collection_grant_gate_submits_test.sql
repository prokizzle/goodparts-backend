-- GOO-1020 part C1: the take admits refuse journal text without a live collection grant, behind
-- the collection_grant_gate switch (…_collection_grant_gate_submits.sql).
--
-- Five doors, two bodies: submit_entry (both overloads) and submit_letter_entry run
-- submit_entry_sealed; submit_audio_entry and submit_audio_letter_entry run submit_audio_entry.
-- What this file holds them to:
--   1. Switch off (as seeded): an account with no grant at all is admitted at every door, as
--      before GOO-1020.
--   2. Switch on: every door refuses that account with collection_grant_missing (P0001), and the
--      refusals write nothing. A grant carried from a claimed anonymous account and a live grant of
--      a retired version are refused too. An account with its own live grant at the current
--      version is admitted at every door.
--   3. Order: a withdrawn account still gets processing_withdrawn, and the gate comes after the
--      withdrawal check in both bodies.
-- The paywall switch is turned off so the 5-take trial plays no part. Versions are read from the
-- registry, not pinned. Synthetic names and ids only (GOO-943).
begin;
select plan(21);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select ('c1020c00-0000-0000-0000-0000000000' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'kit1020c-' || n || '@test.dev', now(), now()
  from unnest(array['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) as n;
-- a1: no grant. a2: its own live grant at the current version. a3: only a grant carried in from a
-- claimed anonymous account (a6). a4: only a live grant of a retired version. a5: withdrawn, no
-- grant.

update public.kill_switches set enabled = false where app = 'goodparts' and key = 'paywall';

insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at, carried_to, carried_at)
select g.uid::uuid, 'collection', 'goodparts', d.version, d.text_sha256, 'app_onboarding',
       'kit1020c:' || g.uid, greatest(d.published_at, now() - interval '1 minute'),
       g.carried_to::uuid, case when g.carried_to is null then null else now() end
  from public.consent_disclosures d,
       (values ('c1020c00-0000-0000-0000-0000000000a2', null),
               ('c1020c00-0000-0000-0000-0000000000a6', 'c1020c00-0000-0000-0000-0000000000a3'))
         as g(uid, carried_to)
 where d.kind = 'collection' and d.app = 'goodparts' and d.retired_at is null and d.published_at <= now();

insert into public.consents
  (user_id, kind, app, version, disclosure_sha256, channel, client_key, granted_at)
select 'c1020c00-0000-0000-0000-0000000000a4', 'collection', 'goodparts', d.version, d.text_sha256,
       'app_onboarding', 'kit1020c:retired', d.published_at
  from public.consent_disclosures d
 where d.kind = 'collection' and d.app = 'goodparts' and d.retired_at is not null
 order by d.published_at
 limit 1;

-- The five doors, as one account calls them. %1$s is the caller's uid, %2$s a per-call suffix.
create function pg_temp.door(p_door text, p_uid text, p_tag text) returns text language sql as $$
  select case p_door
    when 'submit_entry/3' then format(
      $q$ select public.submit_entry('a take for the grant gate %s') $q$, p_tag)
    when 'submit_entry/6' then format(
      $q$ select public.submit_entry('a keyed take for the grant gate', 12, null, 'kit1020c-%s', null, null) $q$, p_tag)
    when 'submit_letter_entry' then format(
      $q$ select public.submit_letter_entry('a letter from a part for the grant gate', 12, null,
           'kit1020c-letter-%s', null, null, 'from_part', null, null, 'The Gatekeeper') $q$, p_tag)
    when 'submit_audio_entry' then format(
      $q$ select public.submit_audio_entry('%s/kit1020c-%s.wav', 30, null, null, null) $q$,
      p_uid, p_tag)
    when 'submit_audio_letter_entry' then format(
      $q$ select public.submit_audio_letter_entry('%s/kit1020c-letter-%s.wav', 30, null,
           null, null, 'from_part', null, null, 'The Gatekeeper') $q$, p_uid, p_tag)
  end
$$;

create function pg_temp.as_user(p_uid text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

-- ---- 1. Switch off: admitted as before ----------------------------------------------------------

select pg_temp.as_user('c1020c00-0000-0000-0000-0000000000a1');
set local role authenticated;
select lives_ok(pg_temp.door('submit_entry/3', 'c1020c00-0000-0000-0000-0000000000a1', 'off'),
  'switch off: submit_entry admits an account with no grant');
select lives_ok(pg_temp.door('submit_entry/6', 'c1020c00-0000-0000-0000-0000000000a1', 'off'),
  'switch off: keyed submit_entry admits it');
select lives_ok(pg_temp.door('submit_letter_entry', 'c1020c00-0000-0000-0000-0000000000a1', 'off'),
  'switch off: submit_letter_entry admits it');
select lives_ok(pg_temp.door('submit_audio_entry', 'c1020c00-0000-0000-0000-0000000000a1', 'off'),
  'switch off: submit_audio_entry admits it');
select lives_ok(pg_temp.door('submit_audio_letter_entry', 'c1020c00-0000-0000-0000-0000000000a1', 'off'),
  'switch off: submit_audio_letter_entry admits it');
reset role;

-- ---- 2. Switch on --------------------------------------------------------------------------------

update public.kill_switches set enabled = true where app = 'goodparts' and key = 'collection_grant_gate';

select pg_temp.as_user('c1020c00-0000-0000-0000-0000000000a1');
set local role authenticated;
select throws_ok(pg_temp.door('submit_entry/3', 'c1020c00-0000-0000-0000-0000000000a1', 'on'),
  'P0001', 'collection_grant_missing', 'switch on: submit_entry refuses an account with no grant');
select throws_ok(pg_temp.door('submit_entry/6', 'c1020c00-0000-0000-0000-0000000000a1', 'on'),
  'P0001', 'collection_grant_missing', 'switch on: keyed submit_entry refuses it');
select throws_ok(pg_temp.door('submit_letter_entry', 'c1020c00-0000-0000-0000-0000000000a1', 'on'),
  'P0001', 'collection_grant_missing', 'switch on: submit_letter_entry refuses it');
select throws_ok(pg_temp.door('submit_audio_entry', 'c1020c00-0000-0000-0000-0000000000a1', 'on'),
  'P0001', 'collection_grant_missing', 'switch on: submit_audio_entry refuses it');
select throws_ok(pg_temp.door('submit_audio_letter_entry', 'c1020c00-0000-0000-0000-0000000000a1', 'on'),
  'P0001', 'collection_grant_missing', 'switch on: submit_audio_letter_entry refuses it');
reset role;

select is((select count(*)::int from public.entries where user_id = 'c1020c00-0000-0000-0000-0000000000a1'),
  5, 'the refusals wrote nothing: only the five switch-off takes are stored');

select pg_temp.as_user('c1020c00-0000-0000-0000-0000000000a3');
set local role authenticated;
select throws_ok(pg_temp.door('submit_entry/3', 'c1020c00-0000-0000-0000-0000000000a3', 'carried'),
  'P0001', 'collection_grant_missing', 'a grant carried in by a claim does not admit the claiming account');
reset role;

select pg_temp.as_user('c1020c00-0000-0000-0000-0000000000a4');
set local role authenticated;
select throws_ok(pg_temp.door('submit_audio_entry', 'c1020c00-0000-0000-0000-0000000000a4', 'retired'),
  'P0001', 'collection_grant_missing', 'a live grant of a retired version does not admit (no grandfathering)');
reset role;

select pg_temp.as_user('c1020c00-0000-0000-0000-0000000000a2');
set local role authenticated;
select lives_ok(pg_temp.door('submit_entry/3', 'c1020c00-0000-0000-0000-0000000000a2', 'granted'),
  'switch on: submit_entry admits an account with its own live grant');
select lives_ok(pg_temp.door('submit_entry/6', 'c1020c00-0000-0000-0000-0000000000a2', 'granted'),
  'switch on: keyed submit_entry admits it');
select lives_ok(pg_temp.door('submit_letter_entry', 'c1020c00-0000-0000-0000-0000000000a2', 'granted'),
  'switch on: submit_letter_entry admits it');
select lives_ok(pg_temp.door('submit_audio_entry', 'c1020c00-0000-0000-0000-0000000000a2', 'granted'),
  'switch on: submit_audio_entry admits it');
select lives_ok(pg_temp.door('submit_audio_letter_entry', 'c1020c00-0000-0000-0000-0000000000a2', 'granted'),
  'switch on: submit_audio_letter_entry admits it');
reset role;

-- ---- 3. Order -------------------------------------------------------------------------------------

select pg_temp.as_user('c1020c00-0000-0000-0000-0000000000a5');
set local role authenticated;
select lives_ok($$ select public.withdraw_account_processing('collection') $$,
  'an account with no grant withdraws collection');
select throws_ok(pg_temp.door('submit_entry/3', 'c1020c00-0000-0000-0000-0000000000a5', 'withdrawn'),
  'P0001', 'processing_withdrawn', 'a withdrawn account still gets processing_withdrawn, not the grant code');
reset role;

select is(
  (select count(*)::int from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname in ('submit_entry_sealed', 'submit_audio_entry')
      and position('has_live_collection_grant' in prosrc)
          > position('has_withdrawn_processing' in prosrc)
      and position('has_withdrawn_processing' in prosrc) > 0),
  2, 'both bodies check the grant after the withdrawal check');

select * from finish();
rollback;
