-- GOO-975: the system read counts and lists only evidence whose type matches the edge. A pair the
-- mapper read as blended in one entry and supportive in another does not reach the floor until two
-- entries agree; null (unknown) evidence never counts; the merge fold keeps one entry's type only
-- when its readings agree.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'evidence-type@test.dev', now(), now());
insert into public.entries (id, user_id, transcript)
values
 ('d1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'entry one'),
 ('d1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'entry two'),
 ('d1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'entry three');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values
 ('c1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'The Guard', 'the guard', 'MANAGER'),
 ('c1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'The Small One', 'the small one', 'EXILE'),
 ('c1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'The Helper', 'the helper', 'PROTECTOR'),
 ('c1000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111', 'The Tired One', 'the tired one', 'EXILE'),
 ('c1000000-0000-0000-0000-000000000005', 'a1111111-1111-1111-1111-111111111111', 'The Planner', 'the planner', 'MANAGER'),
 ('c1000000-0000-0000-0000-000000000006', 'a1111111-1111-1111-1111-111111111111', 'The Risk Taker', 'the risk taker', 'FIREFIGHTER');
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength)
values
 -- A: read as blended by entry one, supportive by entry two; the edge now says supportive.
 ('f1000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'supportive', 0.8),
 -- B: one typed entry and one legacy row with no type.
 ('f1000000-0000-0000-0000-0000000000b1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000003', 'c1000000-0000-0000-0000-000000000004', 'supportive', 0.8),
 -- C: a polarized pair, each direction backed by an entry, one of which read it as blended.
 ('f1000000-0000-0000-0000-0000000000c1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000005', 'c1000000-0000-0000-0000-000000000006', 'polarized', 0.8),
 ('f1000000-0000-0000-0000-0000000000c2', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000006', 'c1000000-0000-0000-0000-000000000005', 'polarized', 0.8);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values
 ('f1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'blended'),
 ('f1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'supportive'),
 ('f1000000-0000-0000-0000-0000000000b1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'supportive'),
 ('f1000000-0000-0000-0000-0000000000b1', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', null),
 ('f1000000-0000-0000-0000-0000000000c1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000c2', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'blended');

select throws_ok($$
  insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
  values ('f1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'friendly')
$$, '23514', null, 'an evidence type outside the relationship vocabulary is refused');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated","app":"goodparts"}';

select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000002')), 0,
  'a pair read as blended once and supportive once stays below the floor');
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000004')), 0,
  'evidence with no recorded type never counts');
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000005')), 0,
  'a polarized pair counts only entries that read it as polarized');

reset role;
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values
 ('f1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'other_seed', 'supportive'),
 ('f1000000-0000-0000-0000-0000000000c2', 'd1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized');
set local role authenticated;

select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000002')), 1,
  'the pair reaches the floor once two entries agree on supportive');
select is((select jsonb_path_query_array(evidence, '$[*].entryId') from public.system_edges_for_part('c1000000-0000-0000-0000-000000000002')),
  '["d1000000-0000-0000-0000-000000000002", "d1000000-0000-0000-0000-000000000003"]'::jsonb,
  'the listed entries are only the ones that read the pair as supportive');
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000005')), 1,
  'the polarized pair reaches the floor once two entries agree');
select is((select jsonb_array_length(evidence) from public.system_edges_for_part('c1000000-0000-0000-0000-000000000005')), 2,
  'the polarized listing leaves out the entry that read the pair as blended');

reset role;
insert into public.entries (id, user_id, transcript)
values ('d1000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111', 'entry four');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values ('f1000000-0000-0000-0000-0000000000c1', 'd1000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111', 'lived_take', null);
set local role authenticated;
select is((select jsonb_array_length(evidence) from public.system_edges_for_part('c1000000-0000-0000-0000-000000000005')), 2,
  'a null-typed row on either direction is not listed for the polarized pair');

-- The merge fold: deleting an edge moves its evidence onto the surviving edge of the same pair.
reset role;
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('c1000000-0000-0000-0000-000000000007', 'a1111111-1111-1111-1111-111111111111', 'The Other Guard', 'the other guard', 'MANAGER');
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
values ('11111111-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
        'c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000007',
        jsonb_build_object('relationships', jsonb_build_array(
          jsonb_build_object('id', 'f1000000-0000-0000-0000-0000000000d1'),
          jsonb_build_object('id', 'f1000000-0000-0000-0000-0000000000d2'),
          jsonb_build_object('id', 'f1000000-0000-0000-0000-0000000000d3'))));
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength)
values
 ('f1000000-0000-0000-0000-0000000000d1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000007', 'c1000000-0000-0000-0000-000000000002', 'supportive', 0.5);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values ('f1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111', 'lived_take', null);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values
 ('f1000000-0000-0000-0000-0000000000d1', 'd1000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'supportive'),
 ('f1000000-0000-0000-0000-0000000000d1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'protective'),
 ('f1000000-0000-0000-0000-0000000000d1', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'supportive'),
 ('f1000000-0000-0000-0000-0000000000d1', 'd1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'lived_take', null);
delete from public.part_relationships where id = 'f1000000-0000-0000-0000-0000000000d1';

select is((select type from public.part_relationship_evidence
            where relationship_id = 'f1000000-0000-0000-0000-0000000000a1' and entry_id = 'd1000000-0000-0000-0000-000000000001'),
  null, 'two different readings of one entry cancel to unknown on the fold');
select is((select type from public.part_relationship_evidence
            where relationship_id = 'f1000000-0000-0000-0000-0000000000a1' and entry_id = 'd1000000-0000-0000-0000-000000000002'),
  'supportive', 'agreeing readings of one entry keep their type on the fold');
select is((select type from public.part_relationship_evidence
            where relationship_id = 'f1000000-0000-0000-0000-0000000000a1' and entry_id = 'd1000000-0000-0000-0000-000000000003'),
  'supportive', 'an unknown reading does not erase a known one on the fold');
select is((select type from public.part_relationship_evidence
            where relationship_id = 'f1000000-0000-0000-0000-0000000000a1' and entry_id = 'd1000000-0000-0000-0000-000000000004'),
  'supportive', 'a known reading fills an unknown one on the fold');

set local role authenticated;
select is((select jsonb_path_query_array(evidence, '$[*].entryId') from public.system_edges_for_part('c1000000-0000-0000-0000-000000000002')),
  '["d1000000-0000-0000-0000-000000000002", "d1000000-0000-0000-0000-000000000003", "d1000000-0000-0000-0000-000000000004"]'::jsonb,
  'after the fold the listing holds only supportive readings, not the entry whose readings cancelled');
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000002')), 1,
  'the folded edge stays eligible on its agreeing entries');

select * from finish();
rollback;
