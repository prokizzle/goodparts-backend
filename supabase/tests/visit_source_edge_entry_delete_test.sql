-- GOO-1045 with GOO-1040's single-entry delete: delete_entry deletes an edge that no evidence
-- supports any more. A Visit on that edge follows the pair to its other direction when that row
-- survives, and keeps its id (which then reads as gone) when the pair goes with it. The Visit itself
-- is never deleted. All names and text are synthetic.
begin;
select plan(8);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('0a145000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1045-edge-delete@test.dev', now(), now());
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a145000-0000-0000-0000-0000000000a1', 'active', 2);

-- X is the take under test; Y also supports the pair's other direction.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a145000-0000-0000-0000-0000000000e1', '0a145000-0000-0000-0000-0000000000a1',
        'synthetic take x', 'enriched', 'take', now(), now() - interval '2 days'),
       ('0a145000-0000-0000-0000-0000000000e2', '0a145000-0000-0000-0000-0000000000a1',
        'synthetic take y', 'enriched', 'take', now(), now() - interval '1 day');

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values ('0a145000-0000-0000-0000-0000000000a5', '0a145000-0000-0000-0000-0000000000a1',
        'The Planner', 'the_planner', 'MANAGER', 2, now(), now()),
       ('0a145000-0000-0000-0000-0000000000a6', '0a145000-0000-0000-0000-0000000000a1',
        'The Risk Taker', 'the_risk_taker', 'FIREFIGHTER', 2, now(), now()),
       ('0a145000-0000-0000-0000-0000000000a7', '0a145000-0000-0000-0000-0000000000a1',
        'The Dreamer', 'the_dreamer', 'MANAGER', 1, now(), now());

-- f5: Planner -> Risk Taker, evidence from X alone (deleted with X). f6: the same pair the other
-- way, evidence from Y (kept). f7: Planner -> Dreamer, evidence from X alone, no other row.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
values ('0a145000-0000-0000-0000-0000000000f5', '0a145000-0000-0000-0000-0000000000a1',
        '0a145000-0000-0000-0000-0000000000a5', '0a145000-0000-0000-0000-0000000000a6', 'polarized'),
       ('0a145000-0000-0000-0000-0000000000f6', '0a145000-0000-0000-0000-0000000000a1',
        '0a145000-0000-0000-0000-0000000000a6', '0a145000-0000-0000-0000-0000000000a5', 'polarized'),
       ('0a145000-0000-0000-0000-0000000000f7', '0a145000-0000-0000-0000-0000000000a1',
        '0a145000-0000-0000-0000-0000000000a5', '0a145000-0000-0000-0000-0000000000a7', 'polarized');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values ('0a145000-0000-0000-0000-0000000000f5', '0a145000-0000-0000-0000-0000000000e1', '0a145000-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a145000-0000-0000-0000-0000000000f6', '0a145000-0000-0000-0000-0000000000e2', '0a145000-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a145000-0000-0000-0000-0000000000f7', '0a145000-0000-0000-0000-0000000000e1', '0a145000-0000-0000-0000-0000000000a1', 'lived_take');

insert into public.part_visits (id, user_id, kind, prompt_id, started_at, completed_at, note, source_edge_id)
values ('0a145000-0000-0000-0000-0000000000b1', '0a145000-0000-0000-0000-0000000000a1', 'both_sides',
        'both-sides-note', now() - interval '1 hour', now() - interval '59 minutes', 'A synthetic note.',
        '0a145000-0000-0000-0000-0000000000f5'),
       ('0a145000-0000-0000-0000-0000000000b2', '0a145000-0000-0000-0000-0000000000a1', 'both_sides',
        'both-sides-note', now() - interval '1 hour', now() - interval '59 minutes', null,
        '0a145000-0000-0000-0000-0000000000f7');

-- PR1 ships begin_entry_delete with no client grant; the app path is granted here, inside the
-- rolled-back transaction, as delete_entry_test.sql does.
grant execute on function public.begin_entry_delete(uuid) to authenticated;
create temp table _ans (k text primary key, v jsonb) on commit drop;
grant all on _ans to authenticated;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a145000-0000-0000-0000-0000000000a1","role":"authenticated"}';
insert into _ans values ('begin', public.begin_entry_delete('0a145000-0000-0000-0000-0000000000e1'));
insert into _ans values ('delete', public.delete_entry('0a145000-0000-0000-0000-0000000000e1'));
insert into _ans values ('verify', public.verify_entry_deleted('0a145000-0000-0000-0000-0000000000e1'));
reset role;

select is((select v ->> 'outcome' from _ans where k = 'delete'), 'deleted', 'delete_entry deletes X');
select is((select count(*)::int from public.part_relationships where id = '0a145000-0000-0000-0000-0000000000f5'), 0,
  'the Planner -> Risk Taker row, which only X supported, is gone');
select is((select count(*)::int from public.part_relationships where id = '0a145000-0000-0000-0000-0000000000f6'), 1,
  'the other direction, which Y supports, remains');
select is((select source_edge_id from public.part_visits where id = '0a145000-0000-0000-0000-0000000000b1'),
  '0a145000-0000-0000-0000-0000000000f6'::uuid,
  'the both-sides note follows its pair to the direction that remains');
select is((select count(*)::int from public.part_relationships where id = '0a145000-0000-0000-0000-0000000000f7'), 0,
  'the Planner -> Dreamer row, the pair''s only row, is gone');
select is((select source_edge_id from public.part_visits where id = '0a145000-0000-0000-0000-0000000000b2'),
  '0a145000-0000-0000-0000-0000000000f7'::uuid,
  'a note whose pair is gone keeps its edge id, which reads as gone');
select is((select v ->> 'outcome' from _ans where k = 'verify'), 'deleted',
  'and verify still finds nothing left: a moved edge id is no residue');
select is((select count(*)::int from public.part_visits where user_id = '0a145000-0000-0000-0000-0000000000a1'), 2,
  'and neither note is deleted');

select * from finish();
rollback;
