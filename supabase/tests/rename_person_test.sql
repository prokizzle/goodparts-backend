-- rename_person RPC: auth gating, cross-user isolation, canonical recompute, and
-- collision-signal (no mutation) semantics, mirroring rename_part coverage for
-- persons (pgTAP).
begin;
select plan(11);

-- Two users.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice's persons: "Mom" + "Dad"; a Bob person for the isolation check.
insert into public.persons (id, user_id, name, canonical_name, frequency, first_mentioned, last_mentioned)
values
  ('c0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'Mom', 'mom', 3, now(), now()),
  ('c0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'Dad', 'dad', 2, now(), now()),
  ('c0000000-0000-0000-0000-0000000000bb', 'b2222222-2222-2222-2222-222222222222',
   'Bob Friend', 'bob_friend', 1, now(), now());

-- ---- Become Alice ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- rename with a fresh name — no collision
select is(
  (select collision from public.rename_person('c0000000-0000-0000-0000-000000000001', 'Mommy')),
  false, 'rename with a fresh name does not signal a collision'
);
set local role postgres;
select is((select name from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
          'Mommy', 'rename applied the new display name');
select is((select canonical_name from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
          'mommy', 'rename recomputed canonical_name like the worker');

-- rename collision: renaming Mom onto Dad's canonical signals a merge, no mutation
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select collision from public.rename_person('c0000000-0000-0000-0000-000000000001', 'Dad')),
  true, 'renaming onto another owned person signals a collision'
);
select is(
  (select collision_person_id from public.rename_person('c0000000-0000-0000-0000-000000000001', 'Dad')),
  'c0000000-0000-0000-0000-000000000002'::uuid, 'collision returns the existing person id'
);
set local role postgres;
select is((select name from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
          'Mommy', 'collision did NOT mutate the person');

-- canonical strips a role suffix, matching the worker's shared canonicalize
-- (via canonicalize_part_name) — proves persons + parts canonicalize identically.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select canonical_name from public.rename_person('c0000000-0000-0000-0000-000000000001', 'Granny (MANAGER)')),
  'granny', 'canonical strips the role suffix like the worker'
);

-- ---- Cross-user isolation: Bob cannot rename Alice's person ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  $$ select public.rename_person('c0000000-0000-0000-0000-000000000001', 'Hijack') $$,
  'P0002', 'person_not_found', 'Bob cannot rename Alice''s person'
);

-- ---- anon is blocked at the execute grant ----
set local role anon;
set local "request.jwt.claims" = '';
select throws_ok(
  $$ select public.rename_person('c0000000-0000-0000-0000-000000000001', 'Nope') $$,
  '42501', null, 'anon cannot execute rename_person (blocked by the execute grant)'
);

-- Structural guards on the unique_violation handler (the race isn't serially
-- reproducible): rename_person catches 23505 and, per GOO-304, re-attempts the
-- rename in a bounded loop when the collider vanishes mid-race so collision=true
-- always carries a non-null id (except under relentless churn).
select matches(
  pg_get_functiondef('public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure),
  '(?i)exception\s+when\s+unique_violation',
  'rename_person catches unique_violation and converts it to a collision signal'
);
select matches(
  pg_get_functiondef('public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure),
  '(?i)for\s+\w+\s+in\s+1\s*\.\.\s*\d+\s+loop',
  'rename_person retries the rename in a bounded loop on a vanished-collider race (GOO-304)'
);

select * from finish();
rollback;
