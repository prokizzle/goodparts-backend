-- reconcile_person dates a mention by the entry's effective date (GOO-620; migration
-- 20260926000002), the same change reconcile_part gets: first_mentioned =
-- least(first_mentioned, effective) and last_mentioned = greatest(last_mentioned, effective),
-- where effective = coalesce(occurred_at, created_at). The import lane runs person detection too,
-- so without this every person in a 2023 import would read "last mentioned today".
--
-- The 10-argument signature is unchanged: the deployed worker calls it positionally
-- (worker/src/stages/detect-persons.ts).
begin;
select plan(13);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a6200000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'pu620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'pv620@test.dev', now(), now(), false);

insert into public.entry_imports (id, user_id, source_kind, entry_count, client_key)
values ('b6200000-0000-0000-0000-0000000000c1', 'a6200000-0000-0000-0000-0000000000c1', 'text', 3, 'kp');

insert into public.entries (id, user_id, transcript, status, source, import_id, occurred_at, created_at)
values
  ('e6200000-0000-0000-0000-0000000c0023', 'a6200000-0000-0000-0000-0000000000c1', 'e23', 'received',
   'import', 'b6200000-0000-0000-0000-0000000000c1', '2023-03-01 12:00:00+00', now()),
  ('e6200000-0000-0000-0000-0000000c0022', 'a6200000-0000-0000-0000-0000000000c1', 'e22', 'received',
   'import', 'b6200000-0000-0000-0000-0000000000c1', '2022-06-01 12:00:00+00', now()),
  ('e6200000-0000-0000-0000-0000000c00e0', 'a6200000-0000-0000-0000-0000000000c1', 'eu', 'received',
   'import', 'b6200000-0000-0000-0000-0000000000c1', null, now() - interval '2 days'),
  ('e6200000-0000-0000-0000-0000000c00f0', 'a6200000-0000-0000-0000-0000000000c1', 'et', 'analyzing',
   'take', null, null, now() - interval '1 hour');

-- A person from before mention dates were written: both NULL.
insert into public.persons (id, user_id, name, canonical_name, kind, frequency, first_mentioned, last_mentioned)
values ('d6200000-0000-0000-0000-0000000000c1', 'a6200000-0000-0000-0000-0000000000c1',
        'Rex', 'rex', 'person', 1, null, null);

select has_function('public', 'reconcile_person',
  array['uuid', 'text', 'mention_kind', 'text', 'numeric', 'numeric', 'numeric', 'uuid', 'text', 'text[]', 'bytea', 'integer'],
  'reconcile_person keeps its 12-argument signature (GOO-1155), so the deployed worker''s call is untouched');
select ok(not has_function_privilege('authenticated',
  'public.reconcile_person(uuid,text,public.mention_kind,text,numeric,numeric,numeric,uuid,text,text[],bytea,integer)', 'execute'),
  'and it is still service-only');

select * from public.reconcile_person('a6200000-0000-0000-0000-0000000000c1', 'Sam', 'person', 'friend', 0.2,
  0.9, 0.9, 'e6200000-0000-0000-0000-0000000c0023', 'had coffee with Sam', '{}', null, null);
select results_eq(
  $$ select first_mentioned, last_mentioned from public.persons
      where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'sam' $$,
  $$ values ('2023-03-01 12:00:00+00'::timestamptz, '2023-03-01 12:00:00+00'::timestamptz) $$,
  'a person minted from a 2023 import is first and last mentioned in 2023, not today');

select * from public.reconcile_person('a6200000-0000-0000-0000-0000000000c1', 'Sam', 'person', null, null,
  0.9, 0, 'e6200000-0000-0000-0000-0000000c00f0', null, '{}', null, null);
select is(
  (select last_mentioned from public.persons
    where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'sam'),
  now() - interval '1 hour',
  'a take moves last_mentioned to the take''s admit time, not to the time it was analyzed');
select is(
  (select first_mentioned from public.persons
    where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'sam'),
  '2023-03-01 12:00:00+00'::timestamptz, 'and leaves the older first_mentioned alone');

select * from public.reconcile_person('a6200000-0000-0000-0000-0000000000c1', 'Sam', 'person', null, null,
  0.9, 0, 'e6200000-0000-0000-0000-0000000c0022', null, '{}', null, null);
select is(
  (select first_mentioned from public.persons
    where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'sam'),
  '2022-06-01 12:00:00+00'::timestamptz,
  'an older import analyzed later moves first_mentioned back to its date');
select is(
  (select last_mentioned from public.persons
    where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'sam'),
  now() - interval '1 hour', 'and never pulls last_mentioned backwards');
select is(
  (select frequency from public.persons
    where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'sam'),
  3, 'frequency still counts every mention');

-- A re-analysis of the take.
select * from public.reconcile_person('a6200000-0000-0000-0000-0000000000c1', 'Sam', 'person', null, null,
  0.9, 0, 'e6200000-0000-0000-0000-0000000c00f0', null, '{}', null, null);
select is(
  (select last_mentioned from public.persons
    where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'sam'),
  now() - interval '1 hour', 're-analyzing an old take no longer moves last_mentioned to today');

select * from public.reconcile_person('a6200000-0000-0000-0000-0000000000c1', 'Jo', 'person', null, null,
  0.9, 0, 'e6200000-0000-0000-0000-0000000c00e0', null, '{}', null, null);
select results_eq(
  $$ select first_mentioned, last_mentioned from public.persons
      where user_id = 'a6200000-0000-0000-0000-0000000000c1' and canonical_name = 'jo' $$,
  $$ values (now() - interval '2 days', now() - interval '2 days') $$,
  'an undated import dates its person by the admit time');

select * from public.reconcile_person('a6200000-0000-0000-0000-0000000000c1', 'Rex', 'person', null, null,
  0.9, 0, 'e6200000-0000-0000-0000-0000000c0023', null, '{}', null, null);
select results_eq(
  $$ select first_mentioned, last_mentioned from public.persons where id = 'd6200000-0000-0000-0000-0000000000c1' $$,
  $$ values ('2023-03-01 12:00:00+00'::timestamptz, '2023-03-01 12:00:00+00'::timestamptz) $$,
  'a legacy person with NULL dates takes the entry''s date on both ends (least/greatest skip NULL)');

select throws_ok(
  $$ select * from public.reconcile_person('a6200000-0000-0000-0000-0000000000c2', 'Sam', 'person', null, null,
       0.9, 0, 'e6200000-0000-0000-0000-0000000c0023', null, '{}', null, null) $$,
  'P0002', 'entry_not_found', 'another account''s entry is still refused');
select is(
  (select count(*)::int from public.persons where user_id = 'a6200000-0000-0000-0000-0000000000c2'),
  0, 'and nothing was written for that account');

select * from finish();
rollback;
