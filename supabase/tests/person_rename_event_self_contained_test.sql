-- A person rename event carries its own destination and keeps its scope (GOO-1144 PR3b, Copilot P1
-- on #1212): the drain can apply it after the person is deleted or merged away. The destination is
-- the renamed row's name, sealed or plaintext; the scope keeps every entry whose mention leaves the
-- person while the event waits, by delete_person, a merge's move, or persons' ON DELETE SET NULL.
--
-- The sealed bytes are only shaped like a field (format 1, a key version). Synthetic names only.
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1144f00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.profiles (user_id) values ('c1144f00-0000-0000-0000-0000000000a1');
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('c1144f00-0000-0000-0000-0000000000c1', 'c1144f00-0000-0000-0000-0000000000a1', 'Synthetic Ondine', 'synthetic ondine', 'person'),
       ('c1144f00-0000-0000-0000-0000000000c2', 'c1144f00-0000-0000-0000-0000000000a1', 'Synthetic Dana', 'synthetic dana', 'person'),
       ('c1144f00-0000-0000-0000-0000000000c3', 'c1144f00-0000-0000-0000-0000000000a1', 'Synthetic Thessaly', 'synthetic thessaly', 'person');
insert into public.entries (id, user_id, transcript, status)
values ('c1144f00-0000-0000-0000-000000000e01', 'c1144f00-0000-0000-0000-0000000000a1', 'lunch with synthetic ondine', 'enriched'),
       ('c1144f00-0000-0000-0000-000000000e02', 'c1144f00-0000-0000-0000-0000000000a1', 'synthetic ondine again', 'enriched'),
       ('c1144f00-0000-0000-0000-000000000e03', 'c1144f00-0000-0000-0000-0000000000a1', 'synthetic thessaly', 'enriched');
insert into public.entry_persons (user_id, entry_id, person_id, name)
values ('c1144f00-0000-0000-0000-0000000000a1', 'c1144f00-0000-0000-0000-000000000e01', 'c1144f00-0000-0000-0000-0000000000c1', 'Synthetic Ondine'),
       ('c1144f00-0000-0000-0000-0000000000a1', 'c1144f00-0000-0000-0000-000000000e02', 'c1144f00-0000-0000-0000-0000000000c1', 'Synthetic Ondine'),
       ('c1144f00-0000-0000-0000-0000000000a1', 'c1144f00-0000-0000-0000-000000000e03', 'c1144f00-0000-0000-0000-0000000000c3', 'Synthetic Thessaly');

create function pg_temp.event(person text) returns private.name_events language sql as $$
  select e from private.name_events e
   where e.entity_kind = 'person' and e.change = 'rename' and e.entity_id = ('c1144f00-0000-0000-0000-0000000000' || person)::uuid
   order by e.id desc limit 1
$$;

-- The rename, by the client RPC: the event's destination is the renamed row's name.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1144f00-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"c1144f00-0000-0000-0000-0000000000a1"}';
select lives_ok($$ select public.rename_person('c1144f00-0000-0000-0000-0000000000c1', 'Synthetic Marlow') $$, 'Ondine is renamed Marlow');
reset role;
select ok(
  (select e.old_name = 'Synthetic Ondine' and e.new_name = 'Synthetic Marlow' and e.new_name_enc is null
          and not e.applied_sync and e.scope_entry_ids = '{}' from pg_temp.event('c1') e),
  'the event logs the destination with the old name, and no scope left yet');

-- Then deleted, before any drain: the entries its mentions linked stay in the event's scope.
set local role authenticated;
select lives_ok($$ select public.delete_person('c1144f00-0000-0000-0000-0000000000c1') $$, 'Marlow is deleted');
reset role;
select ok(
  (select e.scope_entry_ids @> array['c1144f00-0000-0000-0000-000000000e01', 'c1144f00-0000-0000-0000-000000000e02']::uuid[]
          and cardinality(e.scope_entry_ids) = 2 from pg_temp.event('c1') e),
  'the event keeps both entries the deleted person''s mentions linked, each once');

-- A merge's move (merge_persons moves the merged-away person's mentions to the survivor).
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
values ('c1144f00-0000-0000-0000-0000000000a1', 'c1144f00-0000-0000-0000-0000000000a1', 'person',
        'c1144f00-0000-0000-0000-0000000000c3', 'rename', 'Synthetic Old Thessaly', false);
select is((pg_temp.event('c3')).new_name, 'Synthetic Thessaly', 'a logged rename takes the current name as its destination');
update public.entry_persons set person_id = 'c1144f00-0000-0000-0000-0000000000c2'
 where person_id = 'c1144f00-0000-0000-0000-0000000000c3';
select is((pg_temp.event('c3')).scope_entry_ids, array['c1144f00-0000-0000-0000-000000000e03']::uuid[],
  'a mention moved to another person stays in the waiting rename''s scope');
select is((pg_temp.event('c3')).scope_person_ids, array['c1144f00-0000-0000-0000-0000000000c2']::uuid[],
  'and the person it moved to, whose summary a merge may carry, joins the scope (#1213)');

-- persons' ON DELETE SET NULL is an update of person_id too.
insert into public.entry_persons (user_id, entry_id, person_id, name)
values ('c1144f00-0000-0000-0000-0000000000a1', 'c1144f00-0000-0000-0000-000000000e02', 'c1144f00-0000-0000-0000-0000000000c2', 'Synthetic Dana');
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
values ('c1144f00-0000-0000-0000-0000000000a1', 'c1144f00-0000-0000-0000-0000000000a1', 'person',
        'c1144f00-0000-0000-0000-0000000000c2', 'rename', 'Synthetic Old Dana', false);
delete from public.persons where id = 'c1144f00-0000-0000-0000-0000000000c2';
select ok(
  (select e.scope_entry_ids @> array['c1144f00-0000-0000-0000-000000000e02', 'c1144f00-0000-0000-0000-000000000e03']::uuid[]
     from pg_temp.event('c2') e),
  'a person deleted outright: the foreign key''s SET NULL keeps its mentions'' entries in scope');

-- A sealed name goes as the sealed copy, never beside a plaintext.
insert into public.persons (id, user_id, name, canonical_name, kind, name_enc, name_bidx, key_version)
values ('c1144f00-0000-0000-0000-0000000000c4', 'c1144f00-0000-0000-0000-0000000000a1', null, null, 'person',
        decode('010001' || repeat('ab', 28), 'hex'), decode(repeat('04', 16), 'hex'), 1);
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
values ('c1144f00-0000-0000-0000-0000000000a1', 'c1144f00-0000-0000-0000-0000000000a1', 'person',
        'c1144f00-0000-0000-0000-0000000000c4', 'rename', 'Synthetic Old Sealed', false);
select ok(
  (select e.new_name is null and e.new_name_enc = decode('010001' || repeat('ab', 28), 'hex') and e.new_key_version = 1
     from pg_temp.event('c4') e),
  'a sealed name is the destination''s sealed copy, under its key version, with no plaintext');

select ok(
  (select bool_and(not has_function_privilege(r, f, 'execute'))
     from unnest(array['anon', 'authenticated', 'service_role']) r,
          unnest(array['private.name_events_person_destination()', 'private.entry_persons_keep_rename_scope()']) f),
  'the trigger functions are no client role''s to call');

select * from finish();
rollback;
