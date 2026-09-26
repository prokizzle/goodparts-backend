-- reconcile_part dates a part by the entry's effective date (GOO-620, decision 017 §2;
-- migration 20260926000002): first_seen = least(first_seen, effective) and
-- last_seen = greatest(last_seen, effective), where effective = coalesce(occurred_at, created_at).
-- A map built from 2023 writing is never "first seen today", a take's last_seen is its admit time
-- rather than its processing time, and a re-analysis no longer moves last_seen to today.
--
-- The 8-argument signature is unchanged: the deployed worker calls it positionally
-- (worker/src/stages/analyze.ts).
begin;
select plan(13);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a6200000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'v620@test.dev', now(), now(), false);

insert into public.entry_imports (id, user_id, source_kind, entry_count, client_key)
values ('b6200000-0000-0000-0000-0000000000b1', 'a6200000-0000-0000-0000-0000000000b1', 'text', 3, 'kr');

insert into public.entries (id, user_id, transcript, status, source, import_id, occurred_at, created_at)
values
  -- E23 and E22: imports dated 2023 and 2022. EU: an undated import admitted two days ago.
  ('e6200000-0000-0000-0000-000000000023', 'a6200000-0000-0000-0000-0000000000b1', 'e23', 'received',
   'import', 'b6200000-0000-0000-0000-0000000000b1', '2023-03-01 12:00:00+00', now()),
  ('e6200000-0000-0000-0000-000000000022', 'a6200000-0000-0000-0000-0000000000b1', 'e22', 'received',
   'import', 'b6200000-0000-0000-0000-0000000000b1', '2022-06-01 12:00:00+00', now()),
  ('e6200000-0000-0000-0000-0000000000e0', 'a6200000-0000-0000-0000-0000000000b1', 'eu', 'received',
   'import', 'b6200000-0000-0000-0000-0000000000b1', null, now() - interval '2 days'),
  -- ET: a take admitted an hour ago and analyzed now.
  ('e6200000-0000-0000-0000-0000000000f0', 'a6200000-0000-0000-0000-0000000000b1', 'et', 'analyzing',
   'take', null, null, now() - interval '1 hour');

-- A part from before seen dates were written: both NULL.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values ('c6200000-0000-0000-0000-0000000000b1', 'a6200000-0000-0000-0000-0000000000b1',
        'The Sleeper', 'the_sleeper', 'MANAGER', 1, null, null);

select has_function('public', 'reconcile_part',
  array['uuid', 'uuid', 'text', 'role_category', 'text', 'numeric', 'text', 'text'],
  'reconcile_part keeps its 8-argument signature, so the deployed worker''s call is untouched');
select ok(not has_function_privilege('authenticated',
  'public.reconcile_part(uuid,uuid,text,public.role_category,text,numeric,text,text)', 'execute'),
  'and it is still service-only');

select * from public.reconcile_part('a6200000-0000-0000-0000-0000000000b1',
  'e6200000-0000-0000-0000-000000000023', 'The Worrier', 'MANAGER', 'worries ahead', 0.1, 'q', null);
select results_eq(
  $$ select first_seen, last_seen from public.parts
      where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_worrier' $$,
  $$ values ('2023-03-01 12:00:00+00'::timestamptz, '2023-03-01 12:00:00+00'::timestamptz) $$,
  'a part minted from a 2023 import is first and last seen in 2023, not today');

select * from public.reconcile_part('a6200000-0000-0000-0000-0000000000b1',
  'e6200000-0000-0000-0000-0000000000f0', 'The Worrier', 'MANAGER', null, 0.1, 'q', null);
select is(
  (select last_seen from public.parts
    where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_worrier'),
  now() - interval '1 hour',
  'a take moves last_seen to the take''s admit time, not to the time it was analyzed');
select is(
  (select first_seen from public.parts
    where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_worrier'),
  '2023-03-01 12:00:00+00'::timestamptz, 'and leaves the older first_seen alone');

select * from public.reconcile_part('a6200000-0000-0000-0000-0000000000b1',
  'e6200000-0000-0000-0000-000000000022', 'The Worrier', 'MANAGER', null, 0.1, 'q', null);
select is(
  (select first_seen from public.parts
    where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_worrier'),
  '2022-06-01 12:00:00+00'::timestamptz,
  'an older import analyzed later moves first_seen back to its date');
select is(
  (select last_seen from public.parts
    where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_worrier'),
  now() - interval '1 hour', 'and never pulls last_seen backwards');
select is(
  (select frequency from public.parts
    where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_worrier'),
  3, 'frequency still counts every appearance');

-- A re-analysis of the take.
select * from public.reconcile_part('a6200000-0000-0000-0000-0000000000b1',
  'e6200000-0000-0000-0000-0000000000f0', 'The Worrier', 'MANAGER', null, 0.1, 'q', null);
select is(
  (select last_seen from public.parts
    where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_worrier'),
  now() - interval '1 hour', 're-analyzing an old take no longer moves last_seen to today');

select * from public.reconcile_part('a6200000-0000-0000-0000-0000000000b1',
  'e6200000-0000-0000-0000-0000000000e0', 'The Planner', 'MANAGER', null, 0.1, 'q', null);
select results_eq(
  $$ select first_seen, last_seen from public.parts
      where user_id = 'a6200000-0000-0000-0000-0000000000b1' and canonical_name = 'the_planner' $$,
  $$ values (now() - interval '2 days', now() - interval '2 days') $$,
  'an undated import dates its part by the admit time');

select * from public.reconcile_part('a6200000-0000-0000-0000-0000000000b1',
  'e6200000-0000-0000-0000-000000000023', 'The Sleeper', 'MANAGER', null, 0.1, 'q', null);
select results_eq(
  $$ select first_seen, last_seen from public.parts where id = 'c6200000-0000-0000-0000-0000000000b1' $$,
  $$ values ('2023-03-01 12:00:00+00'::timestamptz, '2023-03-01 12:00:00+00'::timestamptz) $$,
  'a legacy part with NULL dates takes the entry''s date on both ends (least/greatest skip NULL)');

select throws_ok(
  $$ select * from public.reconcile_part('a6200000-0000-0000-0000-0000000000b2',
       'e6200000-0000-0000-0000-000000000023', 'The Worrier', 'MANAGER', null, 0.1, 'q', null) $$,
  'P0002', 'entry_not_found', 'another account''s entry is still refused');
select is(
  (select count(*)::int from public.parts where user_id = 'a6200000-0000-0000-0000-0000000000b2'),
  0, 'and nothing was written for that account');

select * from finish();
rollback;
