-- Relationship evidence is owner-only, read-only to clients, source-classed, and cascades with entries.
begin;
select plan(5);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'evidence-a@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'evidence-b@test.dev', now(), now());

insert into public.entries (id, user_id, transcript)
values
 ('e1111111-1111-1111-1111-111111111111', 'a1111111-1111-1111-1111-111111111111', 'a'),
 ('e2222222-2222-2222-2222-222222222222', 'a1111111-1111-1111-1111-111111111111', 'b'),
 ('e3333333-3333-3333-3333-333333333333', 'b2222222-2222-2222-2222-222222222222', 'c');
insert into public.parts (id, user_id, name, canonical_name)
values
 ('a1111111-aaaa-1111-1111-111111111111', 'a1111111-1111-1111-1111-111111111111', 'A', 'a'),
 ('a2222222-aaaa-2222-2222-222222222222', 'a1111111-1111-1111-1111-111111111111', 'B', 'b'),
 ('b1111111-bbbb-1111-1111-111111111111', 'b2222222-2222-2222-2222-222222222222', 'A', 'a'),
 ('b2222222-bbbb-2222-2222-222222222222', 'b2222222-2222-2222-2222-222222222222', 'B', 'b');
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
values
 ('a1111111-aaaa-aaaa-aaaa-111111111111', 'a1111111-1111-1111-1111-111111111111', 'a1111111-aaaa-1111-1111-111111111111', 'a2222222-aaaa-2222-2222-222222222222', 'protective'),
 ('b1111111-bbbb-bbbb-bbbb-111111111111', 'b2222222-2222-2222-2222-222222222222', 'b1111111-bbbb-1111-1111-111111111111', 'b2222222-bbbb-2222-2222-222222222222', 'protective');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values
 ('a1111111-aaaa-aaaa-aaaa-111111111111', 'e1111111-1111-1111-1111-111111111111', 'a1111111-1111-1111-1111-111111111111', 'lived_take'),
 ('a1111111-aaaa-aaaa-aaaa-111111111111', 'e2222222-2222-2222-2222-222222222222', 'a1111111-1111-1111-1111-111111111111', 'unsent_letter'),
 ('b1111111-bbbb-bbbb-bbbb-111111111111', 'e3333333-3333-3333-3333-333333333333', 'b2222222-2222-2222-2222-222222222222', 'journal_export');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is((select count(*)::int from public.part_relationship_evidence), 2, 'Alice sees both of her source rows');
select is((select count(*)::int from public.part_relationship_evidence where source_kind = 'unsent_letter'), 1, 'unsent-letter provenance remains distinguishable');
select throws_ok($$ delete from public.part_relationship_evidence $$, '42501', null, 'client cannot delete server evidence');

set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select is((select count(*)::int from public.part_relationship_evidence), 1, 'Bob sees only his evidence');

reset role;
delete from public.entries where id = 'e1111111-1111-1111-1111-111111111111';
select is((select count(*)::int from public.part_relationship_evidence where user_id = 'a1111111-1111-1111-1111-111111111111'), 1, 'entry deletion cascades its evidence');
select * from finish();
rollback;
