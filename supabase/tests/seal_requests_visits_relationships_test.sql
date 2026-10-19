-- GOO-1122: decision 031 step 11c. A Visit with text, or a relationship a client sets, sends a
-- content-free {user_id} on the rename_propagation queue, whose drain seals the user after every
-- message (worker/src/rename-propagation.ts). Before this, create_visit and
-- update_person_relationship enqueued no job, and their rows stayed plaintext until the user's
-- next drained job or the step-8 backfill.
--
-- Only a JWT caller's write sends: the worker seals after its own writes already. Nothing that
-- leaves no plaintext to seal sends: a Visit with no label and no note, a cleared relationship,
-- an unchanged one, a seal-only write.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1122b00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen) values
  ('c1122b00-0000-0000-0000-0000000000c1', 'c1122b00-0000-0000-0000-0000000000a1', 'Synthetic Planner', 'synthetic_planner',
   'MANAGER', 1, now(), now());

insert into public.persons (id, user_id, name, canonical_name) values
  ('c1122b00-0000-0000-0000-0000000000d1', 'c1122b00-0000-0000-0000-0000000000a1', 'Synthetic Friend', 'synthetic_friend');

create function pg_temp.messages() returns bigint language sql as $$
  select count(*) from pgmq.q_rename_propagation
$$;

delete from pgmq.q_rename_propagation;

-- ---- Shape and access ----------------------------------------------------------------------------

select ok(
  not has_function_privilege('authenticated', 'private.request_seal_after_visits()', 'execute')
  and not has_function_privilege('anon', 'private.request_seal_after_visits()', 'execute')
  and not has_function_privilege('authenticated', 'private.request_seal_after_relationships()', 'execute')
  and not has_function_privilege('anon', 'private.request_seal_after_relationships()', 'execute'),
  'no client role can call the trigger functions');

-- ---- create_visit ---------------------------------------------------------------------------------

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1122b00-0000-0000-0000-0000000000a1","role":"authenticated"}';

create temp table v1 on commit drop as
  select public.create_visit('part', 'c1122b00-0000-0000-0000-0000000000c1', 'unblend-manager-feel',
    now() - interval '10 minutes', now() - interval '5 minutes', 'curious', null,
    'A synthetic note.', 'visit-1122-1') as id;
reset role;
select is(pg_temp.messages(), 1::bigint, 'a Visit with a note sends one message');
select is(
  (select message from pgmq.q_rename_propagation),
  '{"user_id": "c1122b00-0000-0000-0000-0000000000a1"}'::jsonb,
  'the message names the user and nothing else');

delete from pgmq.q_rename_propagation;
set local role authenticated;
select is(
  public.create_visit('part', 'c1122b00-0000-0000-0000-0000000000c1', 'unblend-manager-feel',
    now() - interval '10 minutes', now() - interval '5 minutes', 'curious', null,
    'A synthetic note.', 'visit-1122-1'),
  (select id from v1),
  'a retry answers with the stored Visit');
reset role;
select is(pg_temp.messages(), 0::bigint, 'and, writing nothing, sends nothing');

set local role authenticated;
select isnt(
  public.create_visit('part', 'c1122b00-0000-0000-0000-0000000000c1', 'unblend-manager-feel',
    now() - interval '4 minutes', now(), 'curious', null, null, 'visit-1122-2'),
  null, 'a Visit with no label and no note is stored');
reset role;
select is(pg_temp.messages(), 0::bigint, 'and sends nothing: it has no text to seal');

set local role authenticated;
select isnt(
  public.create_visit('self_finding', null, 'who-notices', now() - interval '3 minutes', now(),
    null, 'spacious', null, 'visit-1122-3'),
  null, 'a self-finding practice with a label is stored');
reset role;
select is(pg_temp.messages(), 1::bigint, 'and sends one message');

-- ---- update_person_relationship -------------------------------------------------------------------

delete from pgmq.q_rename_propagation;
set local role authenticated;
select is(
  (select r.relationship from public.update_person_relationship('c1122b00-0000-0000-0000-0000000000d1', 'friend') r),
  'friend', 'a relationship is set');
reset role;
select is(pg_temp.messages(), 1::bigint, 'and sends one message');

delete from pgmq.q_rename_propagation;
set local role authenticated;
select lives_ok(
  $$ select * from public.update_person_relationship('c1122b00-0000-0000-0000-0000000000d1', 'friend') $$,
  'setting the same relationship again succeeds');
reset role;
select is(pg_temp.messages(), 0::bigint, 'and sends nothing: nothing changed');

set local role authenticated;
select lives_ok(
  $$ select * from public.update_person_relationship('c1122b00-0000-0000-0000-0000000000d1', null) $$,
  'clearing the relationship succeeds');
reset role;
select is(pg_temp.messages(), 0::bigint, 'and sends nothing: a cleared value has nothing to seal');

-- ---- Writes that never send -----------------------------------------------------------------------

-- The worker's own write: no JWT. It seals after its work.
set local "request.jwt.claims" = '';
update public.persons set relationship = 'neighbour' where id = 'c1122b00-0000-0000-0000-0000000000d1';
insert into public.part_visits (user_id, kind, part_id, prompt_id, started_at, completed_at, note)
values ('c1122b00-0000-0000-0000-0000000000a1', 'part', 'c1122b00-0000-0000-0000-0000000000c1',
        'unblend-manager-feel', now() - interval '2 minutes', now(), 'A worker note.');
select is(pg_temp.messages(), 0::bigint, 'a write with no JWT caller sends nothing');

-- ---- Never blocks a write -------------------------------------------------------------------------

set local "request.jwt.claims" = '{"sub":"c1122b00-0000-0000-0000-0000000000a1","role":"authenticated"}';
select pgmq.drop_queue('rename_propagation');
set local role authenticated;
select lives_ok(
  $$ select * from public.update_person_relationship('c1122b00-0000-0000-0000-0000000000d1', 'cousin') $$,
  'a relationship edit succeeds when the message cannot be sent');
reset role;
select pgmq.create('rename_propagation');

select * from finish();
rollback;
