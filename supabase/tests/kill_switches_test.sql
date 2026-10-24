-- GOO-1019: server-side kill switches (…_kill_switches.sql).
--
-- What the migration promises, and what this file holds it to:
--   1. public.kill_switches: one row per (app, key), seeded for GoodParts with every feature on.
--      Keys are paywall, recording and cloud_voice. RLS is on and clients hold no privilege;
--      service_role may only read (the transcribe edge function's check).
--   2. Clients read through current_kill_switches(p_app), authenticated only.
--   3. private.feature_enabled(app, key): a missing row reads as on; no client or service role
--      may call it.
--   4. The paywall switch off lets a never-subscribed account past the 5-take trial in both
--      submit_entry and submit_audio_entry; on, the trial is enforced exactly as before. The
--      other switches never change what the RPCs admit.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(24);

-- ---- 1. The table -------------------------------------------------------------------------------

select set_eq(
  $$ select app || ':' || key || ':' || enabled from public.kill_switches $$,
  array['goodparts:paywall:true', 'goodparts:recording:true', 'goodparts:cloud_voice:true',
        -- GOO-1034: the vault rollout switches, off until the app PRs ship.
        'goodparts:vault_reads:false', 'goodparts:vault_writes:false',
        -- GOO-1020: the collection-grant gate, off until build 100 is gone from devices.
        'goodparts:collection_grant_gate:false',
        -- GOO-1132: the claim's fold after the rekey, off until step 15 (GOO-1036).
        'goodparts:claim_fold_after_rekey:false'],
  'seeded: GoodParts paywall, recording and cloud_voice, all on; vault_reads, vault_writes, collection_grant_gate and claim_fold_after_rekey, off');

select is((select relrowsecurity from pg_class where oid = 'public.kill_switches'::regclass), true, 'RLS is on');

select is(
  (select count(*)::int from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'kill_switches'
      and grantee in ('anon', 'authenticated', 'public')),
  0, 'anon and authenticated hold no privilege on the table');

select set_eq(
  $$ select privilege_type::text from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'kill_switches' and grantee = 'service_role' $$,
  array['SELECT'], 'service_role may only read');

select throws_ok(
  $$ insert into public.kill_switches (app, key, enabled) values ('goodparts', 'unknown_feature', true) $$,
  '23514', null, 'only the three known keys');

-- ---- 2. Clients cannot write, and read through the RPC -------------------------------------------

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1019000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true),
  ('c1019000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
insert into public.profiles (user_id, subscription_status, trial_entries_used) values
  ('c1019000-0000-0000-0000-0000000000a1', null, 5),
  ('c1019000-0000-0000-0000-0000000000b2', null, 5)
on conflict (user_id) do update set subscription_status = excluded.subscription_status,
                                    trial_entries_used = excluded.trial_entries_used;

create function pg_temp.as_user(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'role', 'authenticated', 'app', 'goodparts')::text, true)
$$;

select pg_temp.as_user('c1019000-0000-0000-0000-0000000000a1');
set local role authenticated;

select throws_ok(
  $$ update public.kill_switches set enabled = false where key = 'paywall' $$,
  '42501', null, 'authenticated cannot update a switch');
select throws_ok(
  $$ insert into public.kill_switches (app, key, enabled) values ('becomingone', 'paywall', false) $$,
  '42501', null, 'authenticated cannot insert a switch');
select throws_ok(
  $$ delete from public.kill_switches $$,
  '42501', null, 'authenticated cannot delete a switch');
select throws_ok(
  $$ select * from public.kill_switches $$,
  '42501', null, 'authenticated cannot read the table directly');

select set_eq(
  $$ select key || ':' || enabled from public.current_kill_switches('goodparts') $$,
  array['paywall:true', 'recording:true', 'cloud_voice:true', 'vault_reads:false', 'vault_writes:false',
        'collection_grant_gate:false', 'claim_fold_after_rekey:false'],
  'current_kill_switches returns every GoodParts switch');
select throws_ok(
  $$ select * from public.current_kill_switches('becomingone') $$,
  '42501', 'app_mismatch', 'a GoodParts session cannot read another app''s switches');

reset role;
set local role anon;
select throws_ok(
  $$ select * from public.current_kill_switches('goodparts') $$,
  '42501', null, 'anon cannot read the switches');
reset role;

select throws_ok(
  $$ select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
     set local role authenticated;
     select * from public.current_kill_switches('goodparts') $$,
  '28000', null, 'a session with no user is refused');
reset role;

-- ---- 3. The helper -----------------------------------------------------------------------------

select is(private.feature_enabled('goodparts', 'paywall'), true, 'feature_enabled: a seeded switch that is on');
select is(private.feature_enabled('becomingone', 'paywall'), true, 'feature_enabled: a missing row reads as on');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, 'private.feature_enabled(text,text)', 'EXECUTE')),
  0, 'no client role or service_role may call feature_enabled');

-- ---- 4. The paywall switch and the trial gate -----------------------------------------------------

select pg_temp.as_user('c1019000-0000-0000-0000-0000000000a1');
set local role authenticated;
select throws_ok(
  $$ select public.submit_entry('a synthetic take past the trial', 12, null, 'goo1019-on') $$,
  'P0001', 'trial_exhausted', 'paywall on: submit_entry still refuses take 6');
select throws_ok(
  $$ select public.submit_audio_entry('c1019000-0000-0000-0000-0000000000a1/on.wav', 12) $$,
  'P0001', 'trial_exhausted', 'paywall on: submit_audio_entry still refuses take 6');
reset role;

-- An old stamp first, past the trigger, so the flip below can only pass by restamping it: the
-- column default alone would leave this value in place.
alter table public.kill_switches disable trigger kill_switches_updated_at;
update public.kill_switches set updated_at = '2026-01-01T00:00:00Z' where app = 'goodparts' and key = 'paywall';
alter table public.kill_switches enable trigger kill_switches_updated_at;
update public.kill_switches set enabled = false, reason = 'synthetic test' where app = 'goodparts' and key = 'paywall';
select is(
  (select updated_at from public.kill_switches where app = 'goodparts' and key = 'paywall'),
  now(), 'a flip stamps updated_at with the time of the change (the trigger, not the default)');

select pg_temp.as_user('c1019000-0000-0000-0000-0000000000a1');
set local role authenticated;
select lives_ok(
  $$ select public.submit_entry('a synthetic take past the trial', 12, null, 'goo1019-off') $$,
  'paywall off: submit_entry lets a never-subscribed account past the trial');
select lives_ok(
  $$ select public.submit_audio_entry('c1019000-0000-0000-0000-0000000000a1/off.wav', 12) $$,
  'paywall off: submit_audio_entry lets it past too');
reset role;

update public.kill_switches set enabled = true where app = 'goodparts' and key = 'paywall';
update public.kill_switches set enabled = false where app = 'goodparts' and key in ('recording', 'cloud_voice');

select pg_temp.as_user('c1019000-0000-0000-0000-0000000000b2');
set local role authenticated;
select throws_ok(
  $$ select public.submit_entry('another synthetic take past the trial', 12, null, 'goo1019-other') $$,
  'P0001', 'trial_exhausted', 'recording and cloud_voice off change nothing the trial gate decides');
reset role;

update public.kill_switches set enabled = true where app = 'goodparts' and key = 'cloud_voice';
select pg_temp.as_user('c1019000-0000-0000-0000-0000000000b2');
update public.profiles set trial_entries_used = 0 where user_id = 'c1019000-0000-0000-0000-0000000000b2';
set local role authenticated;
select lives_ok(
  $$ select public.submit_entry('a synthetic take inside the trial', 12, null, 'goo1019-inside') $$,
  'recording off is app-side only: the server still admits a take (queued takes still save)');
reset role;

select is(
  (select count(*)::int from public.entries where user_id = 'c1019000-0000-0000-0000-0000000000a1'),
  2, 'the two takes admitted with the paywall off were stored');

select * from finish();
rollback;
