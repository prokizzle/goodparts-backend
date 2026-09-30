-- merge_parts and undo_merge with parts.triggers and parts.beliefs (GOO-785, 20260930000004).
--
-- What this file guarantees:
--   * a merge unions the absorbed part's triggers and beliefs onto the survivor, and repoints
--     part_suggestions.existing_part_id and resolved_part_id from the absorbed part to the
--     survivor instead of letting the delete null them;
--   * undo_merge restores both parts' lists;
--   * undo_merge still works on a merge recorded before the two columns existed, whose snapshot
--     has no triggers or beliefs key (NOT NULL columns, and `select *` bypasses their default).
begin;
select plan(8);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('a7850000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'merge785@test.dev', now(), now());

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen, triggers, beliefs)
values
  ('c7850000-0000-0000-0000-0000000ee001', 'a7850000-0000-0000-0000-00000000e001', 'The Critic', 'the_critic',
   'MANAGER', 2, '2026-01-01', '2026-02-01', array['deadlines'], '{}'),
  ('c7850000-0000-0000-0000-0000000ee002', 'a7850000-0000-0000-0000-00000000e001', 'Inner Voice', 'inner_voice',
   'EXILE', 1, '2026-01-05', '2026-01-05', array['Deadlines', 'mornings'], array['rest is lazy']),
  ('c7850000-0000-0000-0000-0000000ee003', 'a7850000-0000-0000-0000-00000000e001', 'Worrier', 'worrier',
   'MANAGER', 1, '2026-01-05', '2026-01-05', array['news'], '{}'),
  ('c7850000-0000-0000-0000-0000000ee004', 'a7850000-0000-0000-0000-00000000e001', 'Old Worrier', 'old_worrier',
   'MANAGER', 1, '2026-01-06', '2026-01-06', '{}', '{}');

insert into public.entries (id, user_id, transcript, status)
values ('e7850000-0000-0000-0000-0000000ee001', 'a7850000-0000-0000-0000-00000000e001', 'entry', 'enriched');
insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('b7850000-0000-0000-0000-0000000ee0a1', 'a7850000-0000-0000-0000-00000000e001', 'journal_export', 1, 'test-1');
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence, existing_part_id, status, resolved_part_id, resolved_at)
values
  ('d7850000-0000-0000-0000-0000000ee001', 'a7850000-0000-0000-0000-00000000e001', 'b7850000-0000-0000-0000-0000000ee0a1',
   'journal_export', 'Inner Voice', 'inner_voice', '[{"entry_id":"e7850000-0000-0000-0000-0000000ee001"}]', 0.8,
   null, 'confirmed', 'c7850000-0000-0000-0000-0000000ee002', now()),
  ('d7850000-0000-0000-0000-0000000ee002', 'a7850000-0000-0000-0000-00000000e001', 'b7850000-0000-0000-0000-0000000ee0a1',
   'journal_export', 'Quiet Voice', 'quiet_voice', '[{"entry_id":"e7850000-0000-0000-0000-0000000ee001"}]', 0.8,
   'c7850000-0000-0000-0000-0000000ee002', 'open', null, null);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-00000000e001","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_parts('c7850000-0000-0000-0000-0000000ee001', 'c7850000-0000-0000-0000-0000000ee002') $$,
  'merge Inner Voice into The Critic');
reset role;
-- The merge ids, read as the owner: part_merge_history is not a client table.
create temporary table _merges on commit drop as select id, secondary_part_id from public.part_merge_history
  where user_id = 'a7850000-0000-0000-0000-00000000e001';
grant select on _merges to authenticated;
select results_eq(
  $$ select triggers, beliefs from public.parts where id = 'c7850000-0000-0000-0000-0000000ee001' $$,
  $$ values (array['deadlines', 'mornings'], array['rest is lazy']) $$,
  'the survivor holds both parts'' lists, unioned, first spelling kept');
select results_eq(
  $$ select id, existing_part_id, resolved_part_id from public.part_suggestions
      where run_id = 'b7850000-0000-0000-0000-0000000ee0a1' order by id $$,
  $$ values ('d7850000-0000-0000-0000-0000000ee001'::uuid, null::uuid, 'c7850000-0000-0000-0000-0000000ee001'::uuid),
            ('d7850000-0000-0000-0000-0000000ee002'::uuid, 'c7850000-0000-0000-0000-0000000ee001'::uuid, null::uuid) $$,
  'suggestions that named the absorbed part now name the survivor, not null');

set local role authenticated;
select lives_ok(
  $$ select public.undo_merge((select id from _merges where secondary_part_id = 'c7850000-0000-0000-0000-0000000ee002')) $$,
  'undo the merge');
reset role;
select results_eq(
  $$ select id, triggers, beliefs from public.parts
      where id in ('c7850000-0000-0000-0000-0000000ee001', 'c7850000-0000-0000-0000-0000000ee002') order by id $$,
  $$ values ('c7850000-0000-0000-0000-0000000ee001'::uuid, array['deadlines'], '{}'::text[]),
            ('c7850000-0000-0000-0000-0000000ee002'::uuid, array['Deadlines', 'mornings'], array['rest is lazy']) $$,
  'undo restores each part''s own lists');

-- A merge recorded before 20260930000002: its snapshot has no triggers or beliefs key.
set local role authenticated;
select lives_ok(
  $$ select public.merge_parts('c7850000-0000-0000-0000-0000000ee003', 'c7850000-0000-0000-0000-0000000ee004') $$,
  'merge Old Worrier into Worrier');
reset role;
update public.part_merge_history
   set snapshot = snapshot #- '{secondary,triggers}' #- '{secondary,beliefs}'
                           #- '{primary,triggers}' #- '{primary,beliefs}'
 where secondary_part_id = 'c7850000-0000-0000-0000-0000000ee004';
insert into _merges select id, secondary_part_id from public.part_merge_history
 where secondary_part_id = 'c7850000-0000-0000-0000-0000000ee004';
set local role authenticated;
select lives_ok(
  $$ select public.undo_merge((select id from _merges where secondary_part_id = 'c7850000-0000-0000-0000-0000000ee004')) $$,
  'a merge whose snapshot predates the lists can still be undone');
reset role;
select results_eq(
  $$ select id, triggers, beliefs from public.parts
      where id in ('c7850000-0000-0000-0000-0000000ee003', 'c7850000-0000-0000-0000-0000000ee004') order by id $$,
  $$ values ('c7850000-0000-0000-0000-0000000ee003'::uuid, array['news'], '{}'::text[]),
            ('c7850000-0000-0000-0000-0000000ee004'::uuid, '{}'::text[], '{}'::text[]) $$,
  'the restored part gets empty lists, and the survivor keeps what it holds');

select * from finish();
rollback;
