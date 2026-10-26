-- GOO-1144 PR3b: the propagation switch. SQL logs every part rename and delete and every person
-- rename for the worker (applied_sync = false) and propagates nothing itself; the functions the
-- worker's ports are held to stay defined. Synthetic names and ids only.
begin;
select plan(16);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('a1144000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'switch-a@test.dev', now(), now()),
       ('a1144000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'switch-b@test.dev', now(), now());

-- A sealed value in the sealed-column format: version byte 1, key version, then 28 bytes.
create function pg_temp.sealed(v int) returns bytea language sql as $$
  select '\x01'::bytea || int2send(v::int2) || decode(repeat('ab', 28), 'hex')
$$;
create function pg_temp.events(entity text) returns table (change text, old_name text, has_enc boolean,
                                                           old_key_version int, applied_sync boolean)
language sql as $$
  select e.change, e.old_name, e.old_name_enc is not null, e.old_key_version, e.applied_sync
    from private.name_events e where e.entity_id = entity::uuid order by e.id
$$;

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
values ('c1144000-0000-0000-0000-0000000000c1', 'a1144000-0000-0000-0000-0000000000a1',
        'The Lookout', 'lookout', 'MANAGER', 1),
       ('c1144000-0000-0000-0000-0000000000c2', 'a1144000-0000-0000-0000-0000000000a1',
        'The Drifter', 'drifter', 'EXILE', 1),
       ('c1144000-0000-0000-0000-0000000000c3', 'a1144000-0000-0000-0000-0000000000b1',
        'The Keeper', 'keeper', 'MANAGER', 1);
insert into public.insights (id, user_id, type, title, body)
values ('d1144000-0000-0000-0000-0000000000d1', 'a1144000-0000-0000-0000-0000000000a1',
        'pattern', 'A headline', 'The Lookout showed up again.');

-- ---- Part renames and deletes ----------------------------------------------------------------------

update public.parts set name = 'The Watcher', canonical_name = 'watcher'
 where id = 'c1144000-0000-0000-0000-0000000000c1';
select results_eq($$ select * from pg_temp.events('c1144000-0000-0000-0000-0000000000c1') $$,
  $$ values ('rename'::text, 'The Lookout'::text, false, null::int, false) $$,
  'an unsealed part rename logs one unapplied event with the plaintext old name');
select is((select expires_at from public.insights where id = 'd1144000-0000-0000-0000-0000000000d1'),
  null, 'and expires nothing in the statement: the worker does');

update public.parts set name_enc = pg_temp.sealed(1), key_version = 1
 where id = 'c1144000-0000-0000-0000-0000000000c2';
delete from private.name_events where entity_id = 'c1144000-0000-0000-0000-0000000000c2';
delete from public.parts where id = 'c1144000-0000-0000-0000-0000000000c2';
select results_eq($$ select * from pg_temp.events('c1144000-0000-0000-0000-0000000000c2') $$,
  $$ values ('delete'::text, null::text, true, 1, false) $$,
  'a part delete logs one unapplied delete event, the old name sealed when it was sealed and no plaintext');
select ok((select count(*) from pgmq.q_rename_propagation
            where public.pgmq_payload(message) ->> 'user_id' = 'a1144000-0000-0000-0000-0000000000a1') >= 2,
  'each statement tells the drain which user has events');

-- An account delete cascades its parts: nothing is logged, and nothing is left to send.
delete from auth.users where id = 'a1144000-0000-0000-0000-0000000000b1';
select is((select count(*)::int from private.name_events where entity_id = 'c1144000-0000-0000-0000-0000000000c3'),
  0, 'an account delete logs no event for its parts');
select is((select count(*)::int from pgmq.q_rename_propagation
            where public.pgmq_payload(message) ->> 'user_id' = 'a1144000-0000-0000-0000-0000000000b1'),
  0, 'and sends no message');

-- ---- The triggers ------------------------------------------------------------------------------------

select ok(not exists (select 1 from pg_trigger where tgrelid = 'public.parts'::regclass
                       and tgname in ('parts_expire_insights_on_rename', 'parts_expire_insights_on_delete')),
  'the two SQL expiry triggers are gone');
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.parts'::regclass
                   and tgname = 'parts_record_name_events_del' and not tgisinternal),
  'the delete logging trigger is there');
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.parts'::regclass
                   and tgname = 'parts_record_name_events_upd' and not tgisinternal),
  'the rename logging trigger is still there');

-- ---- Person renames ---------------------------------------------------------------------------------

select ok(position('propagate_person_rename(' in pg_get_functiondef(
    'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure)) = 0,
  'rename_person_sealed no longer calls propagate_person_rename');
select ok(position('v_old_key_version end, false);' in pg_get_functiondef(
    'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure)) > 0,
  'and logs its person event unapplied');

-- ---- Kept for the parity tests and the rollback --------------------------------------------------------

select has_function('public', 'expire_insights_naming', array['uuid', 'text'], 'expire_insights_naming stays defined');
select has_function('public', 'expire_insights_for_departed_part_name', 'its trigger function stays defined');
select has_function('public', 'propagate_person_rename', array['uuid', 'uuid', 'text', 'text'],
  'propagate_person_rename stays defined');

-- ---- Who may run it ------------------------------------------------------------------------------------

select ok(not has_function_privilege('authenticated', 'private.record_part_deletes()', 'execute')
          and not has_function_privilege('anon', 'private.record_part_deletes()', 'execute')
          and not has_function_privilege('service_role', 'private.record_part_deletes()', 'execute'),
  'no API role may call the delete logging function');

-- The purge leaves an unapplied event past a week.
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync, created_at)
values ('a1144000-0000-0000-0000-0000000000a1', 'a1144000-0000-0000-0000-0000000000a1', 'part',
        'c1144000-0000-0000-0000-0000000000c9', 'rename', 'The Old One', false, now() - interval '30 days');
select private.purge_stale_name_events();
select is((select count(*)::int from private.name_events where entity_id = 'c1144000-0000-0000-0000-0000000000c9'),
  1, 'purge_stale_name_events never deletes an unapplied event, however old');

select * from finish();
rollback;
