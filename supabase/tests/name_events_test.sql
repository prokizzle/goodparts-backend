-- GOO-1031: decision 031 step 10, PR1b. A part rename is logged to private.name_events and a
-- content-free message goes to the rename_propagation queue, for the worker's drain.
--
-- Until the propagation switch (PR3) every event is applied_sync: the SQL triggers still expire
-- insights in the same statement, and the drain only reseals the renamed row and deletes the
-- event. So the log holds no plaintext: old_name stays null, and the old name's sealed copy is
-- copied verbatim (old_name_enc, old_key_version).
-- Synthetic names and ids only (GOO-943).
begin;
select plan(26);

create function pg_temp.blob(p_version int, p_seed text default 'ab')
returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(p_version), 4, '0') || repeat(p_seed, 12 + 4 + 16), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1031b00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true),
  ('c1031b00-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);

insert into public.parts (id, user_id, name, canonical_name, name_enc, key_version) values
  ('c1031b00-0000-0000-0000-0000000000c1', 'c1031b00-0000-0000-0000-0000000000a1', 'Old Planner', 'old_planner', pg_temp.blob(1, 'a1'), 1),
  ('c1031b00-0000-0000-0000-0000000000c2', 'c1031b00-0000-0000-0000-0000000000a1', 'Old Critic', 'old_critic', null, null),
  ('c1031b00-0000-0000-0000-0000000000c3', 'c1031b00-0000-0000-0000-0000000000a2', 'Other Helper', 'other_helper', null, null);

create function pg_temp.events(p_user uuid) returns bigint language sql as $$
  select count(*) from private.name_events where user_id = p_user
$$;
create function pg_temp.messages() returns bigint language sql as $$
  select count(*) from pgmq.q_rename_propagation
$$;

-- ---- Shape and access ----------------------------------------------------------------------------

select has_table('private', 'name_events', 'private.name_events exists');
select ok((select relrowsecurity from pg_class where oid = 'private.name_events'::regclass), 'RLS is on');
select ok(
  not has_table_privilege('authenticated', 'private.name_events', 'select')
  and not has_table_privilege('anon', 'private.name_events', 'select')
  and not has_table_privilege('service_role', 'private.name_events', 'select'),
  'no client role can read the log');
select ok(exists (select 1 from pgmq.list_queues() where queue_name = 'rename_propagation'), 'the rename_propagation queue exists');
select lives_ok(
  $$ insert into public.worker_job_runs (queue, msg_id, read_ct, started_at, finished_at, outcome)
     values ('rename_propagation', 1, 1, now(), now(), 'retired') $$,
  'worker_job_runs accepts the new queue');

-- ---- A rename -----------------------------------------------------------------------------------

update public.parts set name = 'New Planner', canonical_name = 'new_planner'
 where id = 'c1031b00-0000-0000-0000-0000000000c1';
select is(pg_temp.events('c1031b00-0000-0000-0000-0000000000a1'), 1::bigint, 'a rename logs one event');
select results_eq(
  $$ select key_user_id, entity_kind, entity_id, change, old_name, old_name_enc, old_key_version, applied_sync
       from private.name_events where user_id = 'c1031b00-0000-0000-0000-0000000000a1' $$,
  $$ values ('c1031b00-0000-0000-0000-0000000000a1'::uuid, 'part'::text, 'c1031b00-0000-0000-0000-0000000000c1'::uuid,
             'rename'::text, null::text, pg_temp.blob(1, 'a1'), 1, false) $$,
  'it carries the old sealed name verbatim, no plaintext, and is left to the worker (GOO-1144 PR3b)');
select is(pg_temp.messages(), 1::bigint, 'and sends one message');
select is(
  (select message from pgmq.q_rename_propagation),
  '{"user_id": "c1031b00-0000-0000-0000-0000000000a1"}'::jsonb,
  'the message names the user and nothing else');

-- ---- What is not a rename ------------------------------------------------------------------------

update public.parts set frequency = frequency + 1 where id = 'c1031b00-0000-0000-0000-0000000000c1';
select is(pg_temp.events('c1031b00-0000-0000-0000-0000000000a1'), 1::bigint, 'an update that keeps the name logs nothing');

select set_config('app.seal_only', 'on', true);
update public.parts set name_enc = pg_temp.blob(1, 'b2'), key_version = 1 where id = 'c1031b00-0000-0000-0000-0000000000c2';
select set_config('app.seal_only', '', true);
select is(pg_temp.events('c1031b00-0000-0000-0000-0000000000a1'), 1::bigint, 'a seal-only write logs nothing');

-- ---- Statements touching many rows and users -------------------------------------------------------

delete from pgmq.q_rename_propagation;
delete from private.name_events;
update public.parts set name = name || ' Renamed'
 where id in ('c1031b00-0000-0000-0000-0000000000c1', 'c1031b00-0000-0000-0000-0000000000c2', 'c1031b00-0000-0000-0000-0000000000c3');
select is(pg_temp.events('c1031b00-0000-0000-0000-0000000000a1'), 2::bigint, 'one event per renamed row');
select is(pg_temp.events('c1031b00-0000-0000-0000-0000000000a2'), 1::bigint, 'for each owner');
select is(pg_temp.messages(), 2::bigint, 'one message per user per statement');
select results_eq(
  $$ select old_name_enc is null, old_key_version is null from private.name_events
      where entity_id = 'c1031b00-0000-0000-0000-0000000000c3' $$,
  $$ values (true, true) $$,
  'an unsealed old name is logged with no sealed copy and no version');

-- ---- Never blocks a rename ------------------------------------------------------------------------

create temp table events_before as
  select count(*) as n from private.name_events where entity_id = 'c1031b00-0000-0000-0000-0000000000c3';
select pgmq.drop_queue('rename_propagation');
select lives_ok(
  $$ update public.parts set name = 'Still Renamed' where id = 'c1031b00-0000-0000-0000-0000000000c3' $$,
  'a rename succeeds when the log cannot be written');
select is(
  (select name from public.parts where id = 'c1031b00-0000-0000-0000-0000000000c3'), 'Still Renamed',
  'and the rename is kept');
select is(
  (select count(*) from private.name_events where entity_id = 'c1031b00-0000-0000-0000-0000000000c3'),
  (select n + 1 from events_before),
  'a send that fails keeps the event, for the stranded-event sweep to recover');
select pgmq.create('rename_propagation');

-- ---- Deletion -------------------------------------------------------------------------------------

select ok(
  position('delete from private.name_events where user_id = p_uid' in
           pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure)) > 0,
  'delete_app_data_goodparts deletes the user''s name events');
select ok(
  position('register_goodparts_residue' in pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure)) > 0
  and position('purge_pgmq_for_user' in pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure)) > 0,
  'and keeps the rest of its live body');
select is(
  (select count(*)::int from regexp_matches(
     pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure),
     'delete from private\.name_events', 'g')),
  2, 'once by owner and once by the key that sealed the old name');

create temp table receipt as select public.delete_app_data_goodparts('c1031b00-0000-0000-0000-0000000000a1') as r;
select is(pg_temp.events('c1031b00-0000-0000-0000-0000000000a1'), 0::bigint, 'deleting the app''s data leaves no event');
select is((select (r->'rows'->>'parts')::int from receipt), 2, 'and its receipt still counts the parts, not the events');

update public.parts set name = 'Before Leaving' where id = 'c1031b00-0000-0000-0000-0000000000c3';
select ok(pg_temp.events('c1031b00-0000-0000-0000-0000000000a2') > 0, 'the other user has events');
delete from auth.users where id = 'c1031b00-0000-0000-0000-0000000000a2';
select is(pg_temp.events('c1031b00-0000-0000-0000-0000000000a2'), 0::bigint, 'an account delete cascades them');

-- The sealed copy keeps the sealed-column format rules.
select throws_ok(
  $$ insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name_enc, old_key_version, applied_sync)
     values ('c1031b00-0000-0000-0000-0000000000a1', 'c1031b00-0000-0000-0000-0000000000a1', 'part',
             'c1031b00-0000-0000-0000-0000000000c1', 'rename', '\x00'::bytea, 1, true) $$,
  '23514', null, 'a malformed sealed copy is refused');

select * from finish();
rollback;
