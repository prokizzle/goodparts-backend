-- GOO-1140: the apply mode's class-holder decision holds through the write.
--
-- A relationship word split off its guard source ("Mom", mother, mentioned as a stepmother) goes
-- to the one person holding the incoming class, and the guard prompt is skipped. The worker makes
-- that decision on the roster it read under the account lock. Here the user labels a second person
-- stepmother between that read and the sealed write (update_person_relationship), so Robin is no
-- longer the only holder although neither checked row moved:
--   * without the edit, the decision applies: the mention attaches to Robin, no prompt (control);
--   * with the edit, reconcile_person_sealed answers stale_probe and writes nothing;
--   * the decision made again on the new roster (two holders: no class hit) splits to a new
--     Stepmother row and asks the guard prompt;
--   * the edit took the account lock, so outside a test it waits for a worker write in progress
--     instead of landing inside it (persons_writers_account_lock_test.sql asserts it structurally).
-- Synthetic names and ids only (GOO-943).
begin;
select plan(9);

create function pg_temp.uid(u int) returns uuid language sql immutable as $$
  select ('c1140000-0000-0000-0000-0000000000' || lpad(u::text, 2, '0'))::uuid
$$;
create function pg_temp.pid(u int, p int) returns uuid language sql immutable as $$
  select ('c1140000-0000-0000-0000-0000000' || lpad(u::text, 2, '0') || lpad(p::text, 3, '0'))::uuid
$$;
create function pg_temp.eid(u int) returns uuid language sql immutable as $$
  select ('c1140000-0000-0000-0000-0000000e00' || lpad(u::text, 2, '0'))::uuid
$$;
create function pg_temp.at(p uuid) returns timestamptz language sql volatile as $$
  select updated_at from public.persons where id = p
$$;
create function pg_temp.footprint(u int) returns text language sql volatile as $$
  select (select count(*) from public.persons where user_id = pg_temp.uid(u)) || '|'
      || (select sum(frequency) from public.persons where user_id = pg_temp.uid(u)) || '|'
      || (select count(*) from public.entry_persons where user_id = pg_temp.uid(u)) || '|'
      || (select count(*) from public.prompts where user_id = pg_temp.uid(u))
$$;

-- The worker's call for "Mom" mentioned as a stepmother, split off Mom (person 1). p_target null
-- is the derived row; otherwise the class holder, with the updated_at values the worker read.
create function pg_temp.split(u int, p_target uuid, p_target_at timestamptz, p_from_at timestamptz, p_class_hit boolean)
returns table(status text, person_id uuid, entry_person_id uuid, prompt_id uuid, created boolean)
language sql volatile as $$
  select r.status, r.person_id, r.entry_person_id, r.prompt_id, r.created
    from public.reconcile_person_sealed(
      p_user_id => pg_temp.uid(u), p_entry_id => pg_temp.eid(u), p_name => 'Mom', p_kind => 'person',
      p_relationship => 'stepmother', p_valence => null, p_kind_confidence => 0.9,
      p_relationship_confidence => 0.9, p_context => 'synthetic context', p_triggered_parts => '{}',
      p_target_id => p_target, p_target_updated_at => p_target_at, p_hold_rel => false,
      p_guard_from_id => pg_temp.pid(u, 1), p_guard_from_updated_at => p_from_at, p_derived => 'display',
      p_class_hit => p_class_hit, p_name_bidxs => null, p_resolved_bidxs => null, p_key_version => null,
      p_name_enc => null, p_name_bidx => null, p_relationship_enc => null, p_entry_name_enc => null,
      p_context_enc => null, p_triggered_parts_enc => null) r
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select pg_temp.uid(u), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'goo1140-u' || u || '@test.dev', now(), now()
  from generate_series(1, 2) u;
insert into public.entries (id, user_id, transcript, status, occurred_at)
select pg_temp.eid(u), pg_temp.uid(u), 'synthetic entry', 'enriched', '2026-03-01'
  from generate_series(1, 2) u;
-- Each user: Mom (mother), Robin (stepmother, the one holder), Quinn (aunt). Last written long ago.
insert into public.persons (id, user_id, name, canonical_name, relationship, kind, frequency, updated_at)
select pg_temp.pid(u, p), pg_temp.uid(u), n, lower(n), r, 'person', 1, '2026-01-01'
  from generate_series(1, 2) u,
       (values (1, 'Mom', 'mother'), (2, 'Robin', 'stepmother'), (3, 'Quinn', 'aunt')) s(p, n, r);

-- The roster each worker read, before anything below.
create temp table read_at as
select id, updated_at from public.persons where user_id in (pg_temp.uid(1), pg_temp.uid(2));
create function pg_temp.read(p uuid) returns timestamptz language sql stable as $$
  select updated_at from read_at where id = p
$$;

-- ---- Control, user 1: nothing moved, the decision applies -----------------------------------
create temp table r1 as
select * from pg_temp.split(1, pg_temp.pid(1, 2), pg_temp.read(pg_temp.pid(1, 2)), pg_temp.read(pg_temp.pid(1, 1)), true);
select is((select status || '|' || person_id from r1), 'applied|' || pg_temp.pid(1, 2),
  'with Robin the only stepmother, the mention attaches to Robin');
select is((select count(*)::int from public.prompts where user_id = pg_temp.uid(1)), 0,
  'and no guard prompt is asked: Mom and Robin were already two people');

-- ---- User 2: Quinn is labelled stepmother after the roster read ------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1140000-0000-0000-0000-000000000002","role":"authenticated"}';
select is(
  (select r.relationship from public.update_person_relationship('c1140000-0000-0000-0000-000000002003', 'stepmother') r),
  'stepmother', 'the user labels Quinn stepmother');
set local role postgres;

select ok(
  exists (select 1 from pg_locks l
           where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
             and l.classid::int = hashtext('goodparts.account_write')
             and l.objid::int = hashtext(pg_temp.uid(2)::text) and l.objsubid = 2),
  'the edit took the account''s write lock');
select ok(
  pg_temp.at(pg_temp.pid(2, 1)) = pg_temp.read(pg_temp.pid(2, 1))
  and pg_temp.at(pg_temp.pid(2, 2)) = pg_temp.read(pg_temp.pid(2, 2)),
  'Mom and Robin, the rows the decision acts on, did not move');

create temp table before2 as select pg_temp.footprint(2) as f;
create temp table r2 as
select * from pg_temp.split(2, pg_temp.pid(2, 2), pg_temp.read(pg_temp.pid(2, 2)), pg_temp.read(pg_temp.pid(2, 1)), true);
select is((select status from r2), 'stale_probe',
  'the class-hit decision is stale: Robin is no longer the only stepmother');
select is(pg_temp.footprint(2), (select f from before2),
  'and nothing is written: no attach to Robin, no new row, no prompt');

-- ---- The decision made again on the new roster: two holders, so no class hit -----------------
create temp table r3 as
select * from pg_temp.split(2, null, null, pg_temp.at(pg_temp.pid(2, 1)), false);
select is(
  (select r3.status || '|' || r3.created || '|' || p.name from r3 join public.persons p on p.id = r3.person_id),
  'applied|true|Stepmother', 'the mention lands on a new Stepmother row');
select is(
  (select q.target_id || '|' || q.target_id_2 || '|' || q.source from r3 join public.prompts q on q.id = r3.prompt_id),
  pg_temp.pid(2, 1) || '|' || (select person_id from r3) || '|relationship_guard',
  'and the guard prompt asks whether Mom and Stepmother are one person');

select * from finish();
rollback;
