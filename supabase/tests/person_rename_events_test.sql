-- GOO-1156: a person rename logs an applied name_events row for the worker, which rewrites the
-- sealed-only prose the SQL propagation cannot open.
--   * rename_person logs (person, rename, applied_sync) with the old name sealed when the row had
--     it sealed, else in plaintext, and sends {user_id} on rename_propagation;
--   * a rename that changes nothing, or collides, logs nothing;
--   * the SQL propagation is unchanged: plaintext prose is rewritten in the same call;
--   * private.purge_stale_name_events() removes applied events past a week, so a plaintext old
--     name never outlives a stuck drain; events the worker has not applied are left.
-- Synthetic names only (GOO-943).
begin;
select plan(14);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('c1156000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated',
        'authenticated', 'goo1156-a1@test.dev', now(), now());

insert into public.persons (id, user_id, name, canonical_name, kind, summary)
values ('c1156000-0000-0000-0000-000000000c01', 'c1156000-0000-0000-0000-0000000000a1', 'Robin Example',
        'robin example', 'person', 'Robin Example called twice'),
       ('c1156000-0000-0000-0000-000000000c02', 'c1156000-0000-0000-0000-0000000000a1', 'Kim Example',
        'kim example', 'person', null),
       ('c1156000-0000-0000-0000-000000000c03', 'c1156000-0000-0000-0000-0000000000a1', 'Sam Example',
        'sam example', 'person', null);
update public.persons set name_enc = pg_temp.sealed(1), key_version = 1
 where id = 'c1156000-0000-0000-0000-000000000c02';

create function pg_temp.events() returns setof private.name_events language sql as $$
  select * from private.name_events where user_id = 'c1156000-0000-0000-0000-0000000000a1' order by id
$$;
create function pg_temp.queued() returns int language sql as $$
  select count(*)::int from pgmq.q_rename_propagation
   where public.pgmq_payload(message) ->> 'user_id' = 'c1156000-0000-0000-0000-0000000000a1'
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1156000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select * from public.rename_person('c1156000-0000-0000-0000-000000000c01', 'Robin Sample') $$,
  'a person with a plaintext name is renamed');
select lives_ok($$ select * from public.rename_person('c1156000-0000-0000-0000-000000000c02', 'Kim Sample') $$,
  'a person whose name is sealed is renamed');
select lives_ok($$ select * from public.rename_person('c1156000-0000-0000-0000-000000000c03', 'Sam Example') $$,
  'a rename to the same spelling runs');
select lives_ok($$ select * from public.rename_person('c1156000-0000-0000-0000-000000000c03', 'Robin Sample') $$,
  'a rename onto another person''s name reports a collision');
reset role;

select is(
  (select summary from public.persons where id = 'c1156000-0000-0000-0000-000000000c01'),
  'Robin Example called twice', 'SQL no longer rewrites the prose in the call: the worker does (GOO-1144 PR3b)');
select set_eq(
  $$ select entity_kind || ' ' || entity_id || ' ' || change || ' ' || applied_sync || ' ' || key_user_id
       from pg_temp.events() $$,
  $$ values ('person c1156000-0000-0000-0000-000000000c01 rename false c1156000-0000-0000-0000-0000000000a1'),
            ('person c1156000-0000-0000-0000-000000000c02 rename false c1156000-0000-0000-0000-0000000000a1') $$,
  'each real rename logs one unapplied person event; a same-spelling rename and a collision log none');
select ok(
  (select old_name = 'Robin Example' and old_name_enc is null and old_key_version is null
     from pg_temp.events() where entity_id = 'c1156000-0000-0000-0000-000000000c01'),
  'an unsealed old name is kept in plaintext');
select ok(
  (select old_name is null and old_name_enc = pg_temp.sealed(1) and old_key_version = 1
     from pg_temp.events() where entity_id = 'c1156000-0000-0000-0000-000000000c02'),
  'a sealed old name is kept sealed, with no plaintext');
select ok(pg_temp.queued() >= 1, 'the rename sends the worker a message');
select ok(
  (select bool_and(m ? 'user_id' and m - 'user_id' = '{}'::jsonb)
     from (select public.pgmq_payload(message) as m from pgmq.q_rename_propagation
            where public.pgmq_payload(message) ->> 'user_id' = 'c1156000-0000-0000-0000-0000000000a1') q),
  'and the message carries the user id only');

-- The purge -------------------------------------------------------------------------------------------
-- An applied event past a week (as one logged before the switch, or a stuck one), a fresh unapplied
-- one (c02), and an unapplied one past a week (c03): only the first may go.
update private.name_events set created_at = now() - interval '8 days', applied_sync = true
 where entity_id = 'c1156000-0000-0000-0000-000000000c01';
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync, created_at)
values ('c1156000-0000-0000-0000-0000000000a1', 'c1156000-0000-0000-0000-0000000000a1', 'person',
        'c1156000-0000-0000-0000-000000000c03', 'rename', 'Sam Example', false, now() - interval '8 days');
select private.purge_stale_name_events();
select set_eq(
  $$ select entity_id::text || ' ' || applied_sync from pg_temp.events() $$,
  $$ values ('c1156000-0000-0000-0000-000000000c02 false'), ('c1156000-0000-0000-0000-000000000c03 false') $$,
  'the purge removes an applied event past a week, and leaves a fresh one and one the worker has not applied');
select ok(
  not has_function_privilege('authenticated', 'private.purge_stale_name_events(interval)', 'execute')
    and not has_function_privilege('anon', 'private.purge_stale_name_events(interval)', 'execute')
    and not has_function_privilege('service_role', 'private.purge_stale_name_events(interval)', 'execute'),
  'no client role can run the purge');
select is(
  (select schedule || ' ' || command from cron.job where jobname = 'purge-stale-name-events'),
  '53 * * * * select private.purge_stale_name_events()', 'pg_cron runs the purge hourly');
select ok(
  (select prosecdef from pg_proc where oid = 'public.rename_person(uuid, text)'::regprocedure)
    and position('private.require_app(' in pg_get_functiondef('public.rename_person(uuid, text)'::regprocedure)) > 0,
  'rename_person is still SECURITY DEFINER and still checks the app');

select * from finish();
rollback;
