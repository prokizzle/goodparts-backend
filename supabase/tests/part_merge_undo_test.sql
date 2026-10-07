-- GOO-312 — part merge undo: snapshot capture + round-trip restore, double-undo
-- guard, and cross-user isolation (pgTAP).
begin;
select plan(19);

-- Two users.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice: two parts, one entry that detected BOTH (exercises the merge dedup), and
-- a self-referencing relationship (exercises the self-loop delete + its restore).
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('c0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'The Critic', 'critic', 'MANAGER', 3, '2026-01-01', '2026-03-01'),
  ('c0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'Inner Voice', 'inner_voice', 'EXILE', 2, '2025-12-01', '2026-04-01');

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000ee', 'a1111111-1111-1111-1111-111111111111', 'entry', 'enriched');

insert into public.entry_parts (id, user_id, entry_id, part_id, name, role_category, created_at)
values
  ('ef000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'e0000000-0000-0000-0000-0000000000ee', 'c0000000-0000-0000-0000-000000000001', 'The Critic', 'MANAGER', '2026-01-01'),
  ('ef000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'e0000000-0000-0000-0000-0000000000ee', 'c0000000-0000-0000-0000-000000000002', 'Inner Voice', 'EXILE', '2026-01-02');

insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength)
values
  ('11000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'c0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002', 'protects', 0.5);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values ('11000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-0000000000ee',
        'a1111111-1111-1111-1111-111111111111', 'lived_take', 'protective');

-- ---- Become Alice ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- Merge Inner Voice INTO The Critic.
select lives_ok(
  $$ select public.merge_parts(
       'c0000000-0000-0000-0000-000000000001',
       'c0000000-0000-0000-0000-000000000002', 'The Critic', null) $$,
  'merge_parts folds the secondary into the primary');

-- Post-merge: secondary gone, primary frequency summed, entry deduped to one row.
select is((select count(*)::int from public.parts where id = 'c0000000-0000-0000-0000-000000000002'),
          0, 'secondary part is deleted by the merge');
select is((select frequency from public.parts where id = 'c0000000-0000-0000-0000-000000000001'),
          5, 'primary frequency is the sum (3 + 2)');
select is((select count(*)::int from public.entry_parts where entry_id = 'e0000000-0000-0000-0000-0000000000ee'),
          1, 'the duplicate detection is deduped away by the merge');
select is((select count(*)::int from public.part_relationships
             where source_part_id = 'c0000000-0000-0000-0000-000000000001'
               and target_part_id = 'c0000000-0000-0000-0000-000000000002'),
          0, 'the self-loop relationship is removed by the merge');

-- A history row is recorded and surfaced by get_undoable_merge.
select isnt((select merge_id from public.get_undoable_merge('c0000000-0000-0000-0000-000000000001')),
            null, 'get_undoable_merge returns the recorded merge');
select is((select secondary_name from public.get_undoable_merge('c0000000-0000-0000-0000-000000000001')),
          'Inner Voice', 'the undoable merge is labeled with the absorbed part name');

-- Capture the merge id via the RPC (part_merge_history isn't directly readable by
-- the authenticated role — it's reached only through the security-definer RPCs) so
-- the double-undo check below can reference the same merge after it's consumed.
create temp table _merge as
  select merge_id from public.get_undoable_merge('c0000000-0000-0000-0000-000000000001');

-- Undo it.
select lives_ok(
  $$ select public.undo_merge((select merge_id from _merge)) $$,
  'undo_merge restores the pre-merge state');

-- Post-undo: both parts restored to their original metadata.
select is((select frequency || '|' || canonical_name from public.parts
             where id = 'c0000000-0000-0000-0000-000000000002'),
          '2|inner_voice', 'the secondary part is recreated with its original frequency + canonical');
select is((select frequency || '|' || canonical_name from public.parts
             where id = 'c0000000-0000-0000-0000-000000000001'),
          '3|critic', 'the primary part is restored to its pre-merge frequency + canonical');

-- Post-undo: both detections back, attributed to their original parts.
select is((select count(*)::int from public.entry_parts where entry_id = 'e0000000-0000-0000-0000-0000000000ee'),
          2, 'both entry_parts detections are restored');
select is((select part_id from public.entry_parts where id = 'ef000000-0000-0000-0000-000000000002'),
          'c0000000-0000-0000-0000-000000000002'::uuid,
          'the repointed detection is reattributed to the secondary part');

-- Post-undo: the relationship is back.
select is((select strength from public.part_relationships
             where id = '11000000-0000-0000-0000-000000000001'),
          0.5, 'the relationship is restored with its original strength');
select is((select count(*)::int from public.part_relationship_evidence
             where relationship_id = '11000000-0000-0000-0000-000000000001'
               and entry_id = 'e0000000-0000-0000-0000-0000000000ee'),
          1, 'undo_merge restores the relationship source evidence');
select is((select type from public.part_relationship_evidence
             where relationship_id = '11000000-0000-0000-0000-000000000001'
               and entry_id = 'e0000000-0000-0000-0000-0000000000ee'),
          'protective', 'undo_merge restores the type the entry asserted (GOO-975)');

-- The consumed merge no longer surfaces as undoable.
select is((select merge_id from public.get_undoable_merge('c0000000-0000-0000-0000-000000000001')),
          null, 'the merge is no longer offered as undoable once reversed');

-- A second undo of the same (now-undone) merge is rejected.
select throws_ok(
  $$ select public.undo_merge((select merge_id from _merge)) $$,
  'P0002', 'merge_not_found',
  'a merge cannot be undone twice');

-- Cross-user isolation: re-merge (as Alice) to get a fresh, live merge, then Bob
-- must not be able to undo it — undo_merge is scoped to auth.uid().
select public.merge_parts(
  'c0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002', 'The Critic', null);
create temp table _merge2 as
  select merge_id from public.get_undoable_merge('c0000000-0000-0000-0000-000000000001');

set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  $$ select public.undo_merge((select merge_id from _merge2)) $$,
  'P0002', 'merge_not_found',
  'Bob cannot undo Alice''s merge');

-- undo_conflict: a new part now holds the absorbed part's freed canonical_name, so
-- the restore can't re-insert it — this surfaces as a clean undo_conflict rather
-- than a raw unique_violation.
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
-- Staged as the privileged role, not as `authenticated`. 20260805000001 revoked client
-- INSERT on parts, so doing this as the caller now raises 42501 and aborts the transaction
-- before the assertion below ever runs. That is not a loss of coverage: a part that squats
-- on a freed canonical_name arrives from the pipeline under service_role, never from a
-- client, so seeding it this way is closer to how the conflict actually occurs. The role is
-- restored immediately, because the undo_merge call under test must run as Alice.
set local role postgres;
insert into public.parts (user_id, name, canonical_name, role_category)
  values ('a1111111-1111-1111-1111-111111111111', 'Reused', 'inner_voice', 'UNKNOWN');
set local role authenticated;
select throws_ok(
  $$ select public.undo_merge((select merge_id from _merge2)) $$,
  'P0001', 'undo_conflict',
  'undo surfaces a clean conflict when the pre-merge state can''t be restored');

select * from finish();
rollback;
