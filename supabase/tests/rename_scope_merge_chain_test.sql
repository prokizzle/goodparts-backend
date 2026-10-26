-- A waiting person rename follows its retained summary through a chain of merges (goodparts-52i):
-- A merged into B, then B into C, before the drain. A's event follows B and then C, each person once,
-- and none of B's own entries join A's scope. Synthetic names only.
begin;
select plan(3);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c0052100-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('c0052100-0000-0000-0000-0000000000c1', 'c0052100-0000-0000-0000-0000000000a1', 'Synthetic Marlow', 'synthetic marlow', 'person'),
       ('c0052100-0000-0000-0000-0000000000c2', 'c0052100-0000-0000-0000-0000000000a1', 'Synthetic Dana', 'synthetic dana', 'person'),
       ('c0052100-0000-0000-0000-0000000000c3', 'c0052100-0000-0000-0000-0000000000a1', 'Synthetic Thessaly', 'synthetic thessaly', 'person');
insert into public.entries (id, user_id, transcript, status)
values ('c0052100-0000-0000-0000-000000000e01', 'c0052100-0000-0000-0000-0000000000a1', 'about synthetic marlow', 'enriched'),
       ('c0052100-0000-0000-0000-000000000e02', 'c0052100-0000-0000-0000-0000000000a1', 'about synthetic dana', 'enriched');
insert into public.entry_persons (user_id, entry_id, person_id, name)
values ('c0052100-0000-0000-0000-0000000000a1', 'c0052100-0000-0000-0000-000000000e01', 'c0052100-0000-0000-0000-0000000000c1', 'Synthetic Marlow'),
       ('c0052100-0000-0000-0000-0000000000a1', 'c0052100-0000-0000-0000-000000000e02', 'c0052100-0000-0000-0000-0000000000c2', 'Synthetic Dana');
-- A (c1) was renamed, and its rename waits for the drain.
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
values ('c0052100-0000-0000-0000-0000000000a1', 'c0052100-0000-0000-0000-0000000000a1', 'person',
        'c0052100-0000-0000-0000-0000000000c1', 'rename', 'Synthetic Ondine', false);

create function pg_temp.event() returns private.name_events language sql as $$
  select e from private.name_events e where e.entity_id = 'c0052100-0000-0000-0000-0000000000c1'
$$;

-- A into B: its mention moves to B.
update public.entry_persons set person_id = 'c0052100-0000-0000-0000-0000000000c2'
 where person_id = 'c0052100-0000-0000-0000-0000000000c1';
-- B into C: B's mentions, its own and A's, move on to C.
update public.entry_persons set person_id = 'c0052100-0000-0000-0000-0000000000c3'
 where person_id = 'c0052100-0000-0000-0000-0000000000c2';

select is((pg_temp.event()).scope_person_ids,
  array['c0052100-0000-0000-0000-0000000000c2', 'c0052100-0000-0000-0000-0000000000c3']::uuid[],
  'the rename follows the first survivor, then the one it was merged into, each once');
select is((pg_temp.event()).scope_entry_ids, array['c0052100-0000-0000-0000-000000000e01']::uuid[],
  'and keeps only its own person''s entries: the intermediate survivor''s are not its');
select is(
  (select count(*)::int from private.name_events where entity_id <> 'c0052100-0000-0000-0000-0000000000c1'),
  0, 'no event is made for the survivors, who were not renamed');

select * from finish();
rollback;
