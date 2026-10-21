-- part_mutations RPCs: rename / delete / merge — auth gating, cross-user
-- isolation, collision signaling, and merge fold semantics (pgTAP).
begin;
select plan(17);

-- Two users.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice's data: two parts, one entry that detected BOTH (for the merge dedup),
-- and a Bob part for the isolation checks.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('c0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'The Critic', 'critic', 'MANAGER', 3, '2026-01-01', '2026-03-01'),
  ('c0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'Inner Voice', 'inner_voice', 'EXILE', 2, '2025-12-01', '2026-04-01'),
  ('c0000000-0000-0000-0000-0000000000bb', 'b2222222-2222-2222-2222-222222222222',
   'Bob Part', 'bob_part', 'UNKNOWN', 1, now(), now());

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000ee', 'a1111111-1111-1111-1111-111111111111', 'entry', 'enriched');

insert into public.entry_parts (user_id, entry_id, part_id, name, role_category)
values
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-0000000000ee',
   'c0000000-0000-0000-0000-000000000001', 'The Critic', 'MANAGER'),
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-0000000000ee',
   'c0000000-0000-0000-0000-000000000002', 'Inner Voice', 'EXILE');

-- ---- Become Alice ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- rename (no collision)
select is(
  (select collision from public.rename_part('c0000000-0000-0000-0000-000000000001', 'The Judge')),
  false, 'rename with a fresh name does not signal a collision'
);
set local role postgres;
select is((select name from public.parts where id = 'c0000000-0000-0000-0000-000000000001'),
          'The Judge', 'rename applied the new display name');
select is((select canonical_name from public.parts where id = 'c0000000-0000-0000-0000-000000000001'),
          'the_judge', 'rename recomputed canonical_name like the worker');

-- rename collision: renaming p2 to p1's canonical signals a merge, no mutation
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select collision from public.rename_part('c0000000-0000-0000-0000-000000000002', 'The Judge')),
  true, 'renaming onto another owned part signals a collision'
);
select is(
  (select collision_part_id from public.rename_part('c0000000-0000-0000-0000-000000000002', 'The Judge')),
  'c0000000-0000-0000-0000-000000000001'::uuid, 'collision returns the existing part id'
);
set local role postgres;
select is((select name from public.parts where id = 'c0000000-0000-0000-0000-000000000002'),
          'Inner Voice', 'collision did NOT mutate the part');

-- The pre-check SELECT + UPDATE leave a race window: a concurrent same-canonical
-- write between them would trip UNIQUE(user_id, canonical_name). rename_part wraps
-- the UPDATE in an EXCEPTION WHEN unique_violation handler that converts that 23505
-- into the same collision signal (GOO-299, backported from rename_person). The race
-- can't be reproduced in a single serial test, so guard the handler structurally.
-- Case-insensitive + whitespace-tolerant regex ((?i) + \s+) so keyword-casing or
-- whitespace differences in pg_get_functiondef output across Postgres versions
-- don't cause a false failure — the assertion is about the handler existing.
-- GOO-1145: rename_part calls rename_part_sealed with no sealed form; the body is there.
select matches(
  pg_get_functiondef('public.rename_part_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], text[])'::regprocedure),
  '(?i)exception\s+when\s+unique_violation',
  'rename_part catches unique_violation and converts it to a collision signal (GOO-299)'
);

-- GOO-304: when the colliding part is deleted mid-race the handler re-attempts the
-- (now-free) rename in a bounded loop, so collision=true always carries a non-null
-- id except under relentless churn. The race isn't serially reproducible; guard the
-- retry loop structurally.
select matches(
  pg_get_functiondef('public.rename_part_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], text[])'::regprocedure),
  '(?i)for\s+\w+\s+in\s+1\s*\.\.\s*\d+\s+loop',
  'rename_part retries the rename in a bounded loop on a vanished-collider race (GOO-304)'
);

-- ---- Cross-user isolation: Bob cannot touch Alice's parts ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok($$ select public.rename_part('c0000000-0000-0000-0000-000000000001', 'Hijack') $$,
                 'P0002', 'part_not_found', 'Bob cannot rename Alice''s part');
select throws_ok($$ select public.delete_part('c0000000-0000-0000-0000-000000000001') $$,
                 'P0002', 'part_not_found', 'Bob cannot delete Alice''s part');
select throws_ok($$ select public.merge_parts('c0000000-0000-0000-0000-000000000001','c0000000-0000-0000-0000-000000000002') $$,
                 'P0002', 'part_not_found', 'Bob cannot merge Alice''s parts');

-- ---- Merge p2 into p1 (Alice) ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_parts('c0000000-0000-0000-0000-000000000001','c0000000-0000-0000-0000-000000000002') $$,
  'Alice can merge her two parts'
);
set local role postgres;
select is((select count(*)::int from public.parts where id = 'c0000000-0000-0000-0000-000000000002'),
          0, 'merge deleted the secondary part');
select is((select frequency from public.parts where id = 'c0000000-0000-0000-0000-000000000001'),
          5, 'merge summed frequency (3 + 2)');
select is(
  (select count(*)::int from public.entry_parts
   where entry_id = 'e0000000-0000-0000-0000-0000000000ee'
     and part_id = 'c0000000-0000-0000-0000-000000000001'),
  1, 'merge repointed + deduped the shared entry to a single primary detection'
);

-- ---- Delete (Alice) — history survives ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok($$ select public.delete_part('c0000000-0000-0000-0000-000000000001') $$,
                'Alice can delete her part');
set local role postgres;
select is(
  (select count(*)::int from public.entry_parts
   where entry_id = 'e0000000-0000-0000-0000-0000000000ee' and part_id is null),
  1, 'delete nulled the detection part_id (entry history survives)'
);

select * from finish();
rollback;
