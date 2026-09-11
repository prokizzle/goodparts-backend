-- GOO-307 — related_parts_for_mention: co-occurrence ranking + owner isolation (pgTAP).
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice: two parts, one person, two entries. Part A appears with the person in both
-- entries, part B in only one — so A should rank above B.
insert into public.parts (id, user_id, name, canonical_name, role_category)
values
  ('c0000000-0000-0000-0000-0000000000aa', 'a1111111-1111-1111-1111-111111111111', 'The Critic', 'critic', 'MANAGER'),
  ('c0000000-0000-0000-0000-0000000000bb', 'a1111111-1111-1111-1111-111111111111', 'The Helper', 'helper', 'PROTECTOR');
insert into public.persons (id, user_id, name, canonical_name)
values ('90000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'Mom', 'mom');
insert into public.entries (id, user_id, transcript, status) values
  ('e0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'e1', 'enriched'),
  ('e0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'e2', 'enriched');
insert into public.entry_persons (user_id, entry_id, person_id, name) values
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000001', 'Mom'),
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-000000000002', '90000000-0000-0000-0000-000000000001', 'Mom');
insert into public.entry_parts (user_id, entry_id, part_id, name, role_category) values
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-0000000000aa', 'The Critic', 'MANAGER'),
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-0000000000bb', 'The Helper', 'PROTECTOR'),
  ('a1111111-1111-1111-1111-111111111111', 'e0000000-0000-0000-0000-000000000002', 'c0000000-0000-0000-0000-0000000000aa', 'The Critic', 'MANAGER');

-- Bob: his own person WITH a real co-occurring part, so the isolation assertion is
-- meaningful — a cross-user leak would return Bob's part, not just 0 for lack of data.
insert into public.persons (id, user_id, name, canonical_name)
values ('90000000-0000-0000-0000-0000000000bb', 'b2222222-2222-2222-2222-222222222222', 'BobPerson', 'bobperson');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('c0000000-0000-0000-0000-0000000000cc', 'b2222222-2222-2222-2222-222222222222', 'Bob Part', 'bob_part', 'UNKNOWN');
insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000bb', 'b2222222-2222-2222-2222-222222222222', 'be1', 'enriched');
insert into public.entry_persons (user_id, entry_id, person_id, name)
values ('b2222222-2222-2222-2222-222222222222', 'e0000000-0000-0000-0000-0000000000bb', '90000000-0000-0000-0000-0000000000bb', 'BobPerson');
insert into public.entry_parts (user_id, entry_id, part_id, name, role_category)
values ('b2222222-2222-2222-2222-222222222222', 'e0000000-0000-0000-0000-0000000000bb', 'c0000000-0000-0000-0000-0000000000cc', 'Bob Part', 'UNKNOWN');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is((select count(*)::int from public.related_parts_for_mention('90000000-0000-0000-0000-000000000001')),
          2, 'both co-occurring parts are returned');
select is((select part_id from public.related_parts_for_mention('90000000-0000-0000-0000-000000000001') limit 1),
          'c0000000-0000-0000-0000-0000000000aa'::uuid, 'the most-co-occurring part ranks first');
select is((select co_occurrences from public.related_parts_for_mention('90000000-0000-0000-0000-000000000001') limit 1),
          2, 'its co-occurrence count is the number of shared entries');
select is((select co_occurrences from public.related_parts_for_mention('90000000-0000-0000-0000-000000000001')
             where part_id = 'c0000000-0000-0000-0000-0000000000bb'),
          1, 'a part sharing one entry counts once');

-- Isolation: Alice gets nothing for Bob's person.
select is((select count(*)::int from public.related_parts_for_mention('90000000-0000-0000-0000-0000000000bb')),
          0, 'related parts are owner-scoped');

-- p_limit is respected, and clamped up to at least 1 (0 must not mean "no rows").
select is((select count(*)::int from public.related_parts_for_mention('90000000-0000-0000-0000-000000000001', 1)),
          1, 'p_limit caps the result set');
select is((select count(*)::int from public.related_parts_for_mention('90000000-0000-0000-0000-000000000001', 0)),
          1, 'p_limit is clamped up to 1 (0 does not return nothing)');

select * from finish();
rollback;
