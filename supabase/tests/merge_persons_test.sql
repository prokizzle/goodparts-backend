-- merge_persons RPC: auth gating, cross-user isolation, self-merge guard, and
-- the fold semantics (frequency sum, entry_persons repoint+dedup, alias union,
-- p_summary override, first/last_mentioned widening incl. null-skipping, and
-- GOO-479's relationship_set_by ownership fold + survival of a confident
-- re-detection), mirroring part_mutations_test's merge coverage for persons (pgTAP).
begin;
select plan(20);

-- Two users.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice's persons: "Mom" (primary) + "Mother" (secondary, with an alias), one
-- entry that mentioned BOTH (for the dedup), and a Bob person for isolation.
-- Plus "Cat" (null timestamps) + "Kitty" for the null-widening check.
insert into public.persons (id, user_id, name, canonical_name, relationship, frequency, name_aliases, first_mentioned, last_mentioned)
values
  ('c0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'Mom', 'mom', 'parent', 3, '{}', '2026-01-01', '2026-03-01'),
  ('c0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'Mother', 'mother', null, 2, '{Mama}', '2025-12-01', '2026-04-01'),
  ('c0000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111',
   'Cat', 'cat', 'pet', 1, '{}', null, null),
  ('c0000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111',
   'Kitty', 'kitty', 'pet', 1, '{}', '2026-02-01', '2026-02-05'),
  ('c0000000-0000-0000-0000-0000000000bb', 'b2222222-2222-2222-2222-222222222222',
   'Bob Friend', 'bob_friend', 'friend', 1, '{}', now(), now());

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000ee', 'a1111111-1111-1111-1111-111111111111', 'entry', 'enriched');

insert into public.entry_persons (user_id, entry_id, person_id, name)
values
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-0000000000ee',
   'c0000000-0000-0000-0000-000000000001', 'Mom'),
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-0000000000ee',
   'c0000000-0000-0000-0000-000000000002', 'Mother');

-- ---- Cross-user isolation: Bob cannot merge Alice's persons ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$ select public.merge_persons('c0000000-0000-0000-0000-000000000001','c0000000-0000-0000-0000-000000000002') $$,
  '28000', 'session_mismatch', 'a stale Alice request is rejected under Bob''s replacement session'
);
set local request.headers = '{}';
select throws_ok(
  $$ select public.merge_persons('c0000000-0000-0000-0000-000000000001','c0000000-0000-0000-0000-000000000002') $$,
  'P0002', 'person_not_found', 'Bob cannot merge Alice''s persons'
);

-- ---- Become Alice ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- self-merge is rejected
select throws_ok(
  $$ select public.merge_persons('c0000000-0000-0000-0000-000000000001','c0000000-0000-0000-0000-000000000001') $$,
  'P0001', 'cannot_merge_self', 'a person cannot be merged into itself'
);

-- merge Mother -> Mom, with an explicit merged summary (p_summary override)
select lives_ok(
  $$ select public.merge_persons('c0000000-0000-0000-0000-000000000001','c0000000-0000-0000-0000-000000000002','My parent') $$,
  'Alice can merge her two persons'
);

set local role postgres;
select is((select count(*)::int from public.persons where id = 'c0000000-0000-0000-0000-000000000002'),
          0, 'merge deleted the secondary person');
select is((select frequency from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
          5, 'merge summed frequency (3 + 2)');
select is(
  (select count(*)::int from public.entry_persons
   where entry_id = 'e0000000-0000-0000-0000-0000000000ee'
     and person_id = 'c0000000-0000-0000-0000-000000000001'),
  1, 'merge repointed + deduped the shared entry to a single primary mention'
);
select ok(
  (select 'Mother' = any(name_aliases) and 'Mama' = any(name_aliases)
   from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
  'merged-away name + its aliases folded into the primary name_aliases'
);
select is((select summary from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
          'My parent', 'p_summary override wrote the merged summary');
-- Timestamp widening (both sides non-null): least first_mentioned, greatest last.
select is((select first_mentioned from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
          '2025-12-01'::timestamptz, 'first_mentioned widened to the earliest (least)');
select is((select last_mentioned from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
          '2026-04-01'::timestamptz, 'last_mentioned widened to the latest (greatest)');

-- ---- Null-widening: merge Kitty (has dates) into Cat (null dates) ----
-- Proves least()/greatest() SKIP nulls in Postgres (result is the non-null side,
-- not null) — the primary's null timestamps take the secondary's values.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_persons('c0000000-0000-0000-0000-000000000003','c0000000-0000-0000-0000-000000000004') $$,
  'Alice can merge Kitty into Cat'
);
set local role postgres;
select is((select first_mentioned from public.persons where id = 'c0000000-0000-0000-0000-000000000003'),
          '2026-02-01'::timestamptz, 'null first_mentioned took the secondary value (least ignores null)');
select is((select last_mentioned from public.persons where id = 'c0000000-0000-0000-0000-000000000003'),
          '2026-02-05'::timestamptz, 'null last_mentioned took the secondary value (greatest ignores null)');

-- ---- GOO-479: user-set relationship ownership (GOO-457) survives merge ----
insert into public.persons (id, user_id, name, canonical_name, relationship, relationship_set_by, frequency)
values
  ('c0000000-0000-0000-0000-000000000005', 'a1111111-1111-1111-1111-111111111111',
   'Cora', 'cora', null, 'model', 1),
  ('c0000000-0000-0000-0000-000000000006', 'a1111111-1111-1111-1111-111111111111',
   'Cora Work', 'cora_work', 'friend', 'user', 1);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_persons('c0000000-0000-0000-0000-000000000005','c0000000-0000-0000-0000-000000000006') $$,
  'Alice can merge a user-corrected secondary into a blank primary'
);
set local role postgres;

select is(
  (select relationship from public.persons where id = 'c0000000-0000-0000-0000-000000000005'),
  'friend', 'merge copied the user-set relationship from the secondary');
select is(
  (select relationship_set_by from public.persons where id = 'c0000000-0000-0000-0000-000000000005'),
  'user', 'merge preserved user ownership when the secondary was user-corrected');

-- A confident re-detection must not stomp the merged user label.
select lives_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'Cora', 'person', 'coworker',
      0.5, 0.9, 0.95, 'e0000000-0000-0000-0000-0000000000ee', 'work again', '{}', null, null)$$,
  'post-merge re-detection runs');

select is(
  (select relationship from public.persons where id = 'c0000000-0000-0000-0000-000000000005'),
  'friend', 'merged user-set relationship survives a confident re-detection');

-- ---- anon is blocked at the execute grant (revoke from anon) ----
set local role anon;
set local "request.jwt.claims" = '';
select throws_ok(
  $$ select public.merge_persons('c0000000-0000-0000-0000-000000000001','c0000000-0000-0000-0000-0000000000bb') $$,
  '42501', null, 'anon cannot execute merge_persons (blocked by the execute grant)'
);

select * from finish();
rollback;
