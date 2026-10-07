-- GOO-955: polarized edges are read as one unordered pair, with evidence unioned across both
-- directed rows, protector-role endpoints only, and hidden when the pair carries another type.
begin;
select plan(13);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'polarized-a@test.dev', now(), now());
insert into public.entries (id, user_id, transcript)
values
 ('d1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'entry one'),
 ('d1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'entry two'),
 ('d1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'entry three');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values
 ('c1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'The Planner', 'the planner', 'MANAGER'),
 ('c1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'The Risk Taker', 'the risk taker', 'FIREFIGHTER'),
 ('c1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'The Small One', 'the small one', 'EXILE'),
 ('c1000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111', 'The Explorer', 'the explorer', 'MANAGER'),
 ('c1000000-0000-0000-0000-000000000005', 'a1111111-1111-1111-1111-111111111111', 'The Rule Keeper', 'the rule keeper', 'PROTECTOR'),
 ('c1000000-0000-0000-0000-000000000006', 'a1111111-1111-1111-1111-111111111111', 'The Unsure One', 'the unsure one', 'UNKNOWN'),
 ('c1000000-0000-0000-0000-000000000007', 'a1111111-1111-1111-1111-111111111111', 'The Peacekeeper', 'the peacekeeper', 'MANAGER'),
 ('c1000000-0000-0000-0000-000000000008', 'a1111111-1111-1111-1111-111111111111', 'The Fixer', 'the fixer', 'FIREFIGHTER');
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength, evidence)
values
 -- A: Planner <-> Risk Taker, one entry in each direction: the union clears the floor of two.
 ('f1000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000002', 'c1000000-0000-0000-0000-000000000001', 'polarized', 0.8, 'private model text'),
 ('f1000000-0000-0000-0000-0000000000a2', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'polarized', 0.8, 'private model text'),
 -- B: an exile endpoint never qualifies.
 ('f1000000-0000-0000-0000-0000000000b1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'polarized', 0.8, null),
 -- C: the same entry behind both directions counts once.
 ('f1000000-0000-0000-0000-0000000000c1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000004', 'c1000000-0000-0000-0000-000000000005', 'polarized', 0.8, null),
 ('f1000000-0000-0000-0000-0000000000c2', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000005', 'c1000000-0000-0000-0000-000000000004', 'polarized', 0.8, null),
 -- D: an UNKNOWN endpoint needs three entries.
 ('f1000000-0000-0000-0000-0000000000d1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000006', 'c1000000-0000-0000-0000-000000000007', 'polarized', 0.8, null),
 -- E: the reverse row now says blended, so the pair's type is contested (GOO-975).
 ('f1000000-0000-0000-0000-0000000000e1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000007', 'c1000000-0000-0000-0000-000000000008', 'polarized', 0.8, null),
 ('f1000000-0000-0000-0000-0000000000e2', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000008', 'c1000000-0000-0000-0000-000000000007', 'blended', 0.8, null),
 -- F: journal_export evidence never counts.
 ('f1000000-0000-0000-0000-0000000000f1', 'a1111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000002', 'c1000000-0000-0000-0000-000000000004', 'polarized', 0.8, null);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values
 ('f1000000-0000-0000-0000-0000000000a1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000a2', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'other_seed', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000b1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000b1', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000c1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000c2', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000d1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000d1', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000e1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000e1', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000f1', 'd1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'journal_export', 'polarized'),
 ('f1000000-0000-0000-0000-0000000000f1', 'd1000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated","app":"goodparts"}';

select is((select count(*)::int from public.system_edges() where relationship_type = 'polarized'), 1,
  'only the protector pair with two unioned entries is read');
select is((select relationship_id from public.system_edges() where relationship_type = 'polarized'),
  'f1000000-0000-0000-0000-0000000000a2'::uuid, 'the row already oriented low-id to high-id represents the pair');
select is((select array[source_part_id, target_part_id] from public.system_edges() where relationship_type = 'polarized'),
  array['c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002']::uuid[],
  'endpoints are returned in canonical order');
select is((select jsonb_array_length(evidence) from public.system_edges() where relationship_type = 'polarized'), 2,
  'evidence is the union of both directed rows');
select ok(not ((select to_jsonb(x) from public.system_edges() x where relationship_type = 'polarized')::text like '%private model text%'),
  'pair payload omits model evidence text');
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000002') where relationship_type = 'polarized'), 1,
  'the part read returns the pair from either endpoint');
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000003')), 0,
  'an exile endpoint is never part of a polarized pair');

select lives_ok($$select public.confirm_part_relationship('f1000000-0000-0000-0000-0000000000c2')$$,
  'confirming either directed row confirms the pair');
select is((select count(*)::int from public.system_edges() where relationship_type = 'polarized'), 2,
  'confirmation lowers the pair floor, and one shared entry counts once');

select lives_ok($$select public.dismiss_part_relationship('f1000000-0000-0000-0000-0000000000a1')$$,
  'dismissing the non-representative row');
select is((select count(*)::int from public.system_edges() where relationship_type = 'polarized'
  and relationship_id = 'f1000000-0000-0000-0000-0000000000a2'), 0, 'dismissing either directed row hides the pair');

reset role;
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values ('f1000000-0000-0000-0000-0000000000d1', 'd1000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'polarized');
set local role authenticated;
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000006') where relationship_type = 'polarized'), 1,
  'an UNKNOWN endpoint qualifies at three entries');
select is((select count(*)::int from public.system_edges_for_part('c1000000-0000-0000-0000-000000000008')), 0,
  'a pair whose other direction carries another type stays hidden');

select * from finish();
rollback;
