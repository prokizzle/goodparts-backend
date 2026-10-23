-- GOO-1149: what a free account past the trial can still read. The trial reveal's "stays yours"
-- line (apps/goodparts/src/services/trialReveal.ts, STAYS_READABLE_AFTER_TRIAL) claims that
-- everything recorded stays readable without a subscription; this file is the evidence. Only the
-- admit paths check the trial. Every read below, direct (RLS, which the vault's table reads use
-- with the caller's token) and RPC, must still answer with the paywall switch on.
-- If one of these has to change because a read is gated, set STAYS_READABLE_AFTER_TRIAL to false
-- and file the gap. Synthetic names and ids only (GOO-943).
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1149000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
-- Never subscribed, every free take used. 'expired' would read the same: neither is active.
insert into public.profiles (user_id, subscription_status, trial_entries_used) values
  ('c1149000-0000-0000-0000-0000000000a1', null, 5)
on conflict (user_id) do update set subscription_status = excluded.subscription_status,
                                    trial_entries_used = excluded.trial_entries_used;

insert into public.entries (id, user_id, status, transcript, title) values
  ('c1149000-0000-0000-0000-0000000000e1', 'c1149000-0000-0000-0000-0000000000a1', 'enriched', 'a synthetic take', 'One'),
  ('c1149000-0000-0000-0000-0000000000e2', 'c1149000-0000-0000-0000-0000000000a1', 'enriched', 'another synthetic take', 'Two');
insert into public.parts (id, user_id, name, canonical_name, role_category) values
  ('c1149000-0000-0000-0000-0000000000b1', 'c1149000-0000-0000-0000-0000000000a1', 'The Planner', 'the planner', 'MANAGER'),
  ('c1149000-0000-0000-0000-0000000000b2', 'c1149000-0000-0000-0000-0000000000a1', 'The Quiet One', 'the quiet one', 'EXILE');
insert into public.insights (id, user_id, type, title, body, priority) values
  ('c1149000-0000-0000-0000-0000000000c1', 'c1149000-0000-0000-0000-0000000000a1', 'pattern', 'A synthetic insight', 'Its body.', 1);
-- Two distinct source entries clear the default evidence floor (system_relationship_reads_test.sql).
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength) values
  ('c1149000-0000-0000-0000-0000000000d1', 'c1149000-0000-0000-0000-0000000000a1',
   'c1149000-0000-0000-0000-0000000000b1', 'c1149000-0000-0000-0000-0000000000b2', 'supportive', 0.8);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type) values
  ('c1149000-0000-0000-0000-0000000000d1', 'c1149000-0000-0000-0000-0000000000e1', 'c1149000-0000-0000-0000-0000000000a1', 'lived_take', 'supportive'),
  ('c1149000-0000-0000-0000-0000000000d1', 'c1149000-0000-0000-0000-0000000000e2', 'c1149000-0000-0000-0000-0000000000a1', 'lived_take', 'supportive');

select is(
  (select enabled from public.kill_switches where app = 'goodparts' and key = 'paywall'), true,
  'the paywall switch is on, so the trial applies');

set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub":"c1149000-0000-0000-0000-0000000000a1","role":"authenticated","app":"goodparts","is_anonymous":true}', true);

-- The fixture really is past the trial: a new take is refused.
select throws_ok(
  $$ select public.submit_entry('a synthetic take past the trial', 12, null, 'goo1149-past-trial') $$,
  'P0001', 'trial_exhausted', 'the account is past the trial: take 6 is refused');

-- And everything already recorded still reads.
select is((select count(*)::int from public.entries), 2, 'entries still read');
select is((select count(*)::int from public.parts), 2, 'parts still read');
select is((select count(*)::int from public.insights), 1, 'insights still read directly');
select is((select count(*)::int from public.vault_insights()), 1, 'insights still read through the vault');
select is((select count(*)::int from public.system_edges()), 1, 'the system view still reads');
select is((select count(*)::int from public.system_edges_for_part('c1149000-0000-0000-0000-0000000000b1')), 1,
  'a part''s system edges still read');
select is((select count(*)::int from public.vault_system_edges()), 1, 'the system view still reads through the vault');
select is((select title from public.entries where id = 'c1149000-0000-0000-0000-0000000000e1'), 'One',
  'an entry''s content still reads');

select * from finish();
rollback;
