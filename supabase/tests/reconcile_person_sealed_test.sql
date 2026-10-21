-- GOO-1031, decision 031 step 10, persons: reconcile_person_sealed, the write of the worker's
-- apply mode (PERSON_RECONCILE_MODE=apply). The worker decides on the roster it opened under the
-- account lock; this function re-checks that decision against the stored rows and writes it.
--
-- Parity with reconcile_person is asserted by the two guard tests, which run every call through
-- both functions and compare the account's rows (reconcile_person_relationship_guard_test.sql,
-- reconcile_person_name_guard_test.sql). This file covers what only the sealed function does:
--   * grants and shape: no client role and not service_role (GOO-1152: the worker connects as
--     postgres, the owner), no plaintext OUT column;
--   * the sealed half, under the row's own key version only (a mismatch writes plaintext only);
--   * stale rejections, each writing nothing: a moved updated_at (stale_cas), a decision the
--     stored rows contradict (stale_probe), a unique key hit (stale_conflict);
--   * fences by sha256 and by blind index, on the mention and on the resolved name;
--   * the split row's name built from the stored name, never from the worker's;
--   * the guard prompt's pinned wording, its prompts.source, and the dedupe on that column;
--   * malformed decisions and a foreign entry raise.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(43);

create function pg_temp.blob(p_version int, p_seed text default 'ab')
returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(p_version), 4, '0') || repeat(p_seed, 12 + 4 + 16), 'hex')
$$;
create function pg_temp.bidx(p_seed int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(p_seed), 32, '0'), 'hex')
$$;
create function pg_temp.uid() returns uuid language sql immutable as $$
  select 'c1031300-0000-0000-0000-0000000000a1'::uuid
$$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$
  select ('c1031300-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid
$$;
create function pg_temp.pid(p_name text) returns uuid language sql volatile as $$
  select id from public.persons where user_id = pg_temp.uid() and name = p_name
$$;
create function pg_temp.at(p_name text) returns timestamptz language sql volatile as $$
  select updated_at from public.persons where user_id = pg_temp.uid() and name = p_name
$$;
-- Every row the call could write, as one value: a stale or fenced call must leave it as it was.
create function pg_temp.footprint() returns text language sql volatile as $$
  select (select count(*) from public.persons where user_id = pg_temp.uid()) || '|'
      || (select sum(frequency) from public.persons where user_id = pg_temp.uid()) || '|'
      || (select count(*) from public.entry_persons where user_id = pg_temp.uid()) || '|'
      || (select count(*) from public.prompts where user_id = pg_temp.uid())
$$;

-- Calls the function as the worker does, with named arguments.
create function pg_temp.rs(
  p_name text, p_entry int, p_rel text default null, p_rconf numeric default 0,
  p_kind public.mention_kind default 'person', p_kconf numeric default 0.9,
  p_target uuid default null, p_target_at timestamptz default null, p_hold boolean default false,
  p_from uuid default null, p_from_at timestamptz default null, p_derived text default null,
  p_class_hit boolean default false, p_name_bidxs bytea[] default null, p_resolved_bidxs bytea[] default null,
  p_kv int default null, p_name_enc bytea default null, p_name_bidx bytea default null,
  p_rel_enc bytea default null, p_ep_name_enc bytea default null, p_context_enc bytea default null,
  p_tp_enc bytea default null, p_user uuid default null)
returns table(status text, person_id uuid, entry_person_id uuid, prompt_id uuid, created boolean,
              old_kind public.mention_kind, new_kind public.mention_kind, retyped boolean,
              key_version integer, updated_at timestamptz)
language sql volatile as $$
  select * from public.reconcile_person_sealed(
    p_user_id => coalesce(p_user, pg_temp.uid()), p_entry_id => pg_temp.eid(p_entry), p_name => p_name,
    p_kind => p_kind, p_relationship => p_rel, p_valence => null, p_kind_confidence => p_kconf,
    p_relationship_confidence => p_rconf, p_context => 'synthetic context', p_triggered_parts => '{}',
    p_target_id => p_target, p_target_updated_at => p_target_at, p_hold_rel => p_hold,
    p_guard_from_id => p_from, p_guard_from_updated_at => p_from_at, p_derived => p_derived,
    p_class_hit => p_class_hit, p_name_bidxs => p_name_bidxs, p_resolved_bidxs => p_resolved_bidxs,
    p_key_version => p_kv, p_name_enc => p_name_enc, p_name_bidx => p_name_bidx,
    p_relationship_enc => p_rel_enc, p_entry_name_enc => p_ep_name_enc, p_context_enc => p_context_enc,
    p_triggered_parts_enc => p_tp_enc)
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values (pg_temp.uid(), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
        'goo1031-sealed@test.dev', now(), now()),
       ('c1031300-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000', 'authenticated',
        'authenticated', 'goo1031-sealed-b@test.dev', now(), now());
insert into public.entries (id, user_id, transcript, status, occurred_at)
select pg_temp.eid(n), pg_temp.uid(), 'synthetic entry', 'enriched', '2026-02-01'::timestamptz + make_interval(days => n)
  from generate_series(1, 9) n;

-- Seeded as the worker would find them, each last written long ago.
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency, updated_at,
                            name_enc, name_bidx, relationship_enc, key_version)
values (pg_temp.uid(), 'Jo', 'jo', 'friend', 'person', 1, '2026-01-01', null, null, null, null),
       (pg_temp.uid(), 'Kim', 'kim', 'friend', 'person', 1, '2026-01-01', null, null, null, null),
       (pg_temp.uid(), 'Rex', 'rex', null, 'pet', 1, '2026-01-01', null, null, null, null),
       (pg_temp.uid(), 'Ash', 'ash', null, 'person', 1, '2026-01-01', null, null, null, null),
       (pg_temp.uid(), 'Lee', 'lee', 'coworker', 'person', 1, '2026-01-01',
        pg_temp.blob(2, 'e1'), pg_temp.bidx(70), pg_temp.blob(2, 'e2'), 2);


create temp view fn as
select p.oid from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'reconcile_person_sealed';

-- ---- Grants and shape ------------------------------------------------------------------------

select ok(
  (select not has_function_privilege('service_role', oid, 'execute')
          and not has_function_privilege('authenticated', oid, 'execute')
          and not has_function_privilege('anon', oid, 'execute')
          and not has_function_privilege('public', oid, 'execute') from fn),
  'no client role may call reconcile_person_sealed, nor service_role (GOO-1152)');
select ok(
  (select p.prosecdef and p.proconfig is not null from pg_proc p join fn on fn.oid = p.oid),
  'it is SECURITY DEFINER with a pinned search_path');
select is(
  (select array_agg(a.n || ' ' || format_type(a.t, null) order by a.o)
     from pg_proc p join fn on fn.oid = p.oid,
          unnest(p.proargnames, p.proallargtypes, p.proargmodes) with ordinality a(n, t, m, o)
    where a.m = 't'),
  array['status text', 'person_id uuid', 'entry_person_id uuid', 'prompt_id uuid', 'created boolean',
        'old_kind mention_kind', 'new_kind mention_kind', 'retyped boolean', 'key_version integer',
        'updated_at timestamp with time zone'],
  'it returns ids, kinds, flags and a status code: no name, relationship or other plaintext');

-- ---- A new person, sealed --------------------------------------------------------------------

create temp table r_sam as select * from pg_temp.rs('Sam', 1, 'friend', 0.9,
  p_name_bidxs => array[pg_temp.bidx(1)], p_resolved_bidxs => array[pg_temp.bidx(1)],
  p_kv => 1, p_name_enc => pg_temp.blob(1, 'a1'), p_name_bidx => pg_temp.bidx(1), p_rel_enc => pg_temp.blob(1, 'a2'),
  p_ep_name_enc => pg_temp.blob(1, 'a3'), p_context_enc => pg_temp.blob(1, 'a4'), p_tp_enc => pg_temp.blob(1, 'a5'));
select is(
  (select status || '|' || created || '|' || old_kind || '|' || new_kind || '|' || retyped || '|' || key_version
          || '|' || (person_id = pg_temp.pid('Sam')) || '|' || (updated_at = pg_temp.at('Sam')) from r_sam),
  'applied|true|person|person|false|1|true|true',
  'a create decision inserts the person and reports it with its key version and updated_at');
select results_eq(
  $$ select name, canonical_name, relationship, frequency, name_enc, name_bidx, relationship_enc, key_version
       from public.persons where id = pg_temp.pid('Sam') $$,
  $$ values ('Sam'::text, 'sam'::text, 'friend'::text, 1, pg_temp.blob(1, 'a1'), pg_temp.bidx(1), pg_temp.blob(1, 'a2'), 1) $$,
  'the plaintext comes from the mention, and the sealed half is written beside it and kept');
select results_eq(
  $$ select ep.name, ep.context, ep.name_enc, ep.context_enc, ep.triggered_parts_enc, ep.key_version
       from public.entry_persons ep where ep.id = (select entry_person_id from r_sam) $$,
  $$ values ('Sam'::text, 'synthetic context'::text, pg_temp.blob(1, 'a3'), pg_temp.blob(1, 'a4'), pg_temp.blob(1, 'a5'), 1) $$,
  'the mention row carries its sealed name, context and triggered parts');

-- ---- A match ---------------------------------------------------------------------------------

create temp table r_sam2 as select * from pg_temp.rs('Sam', 2, 'friend', 0.9,
  p_target => pg_temp.pid('Sam'), p_target_at => pg_temp.at('Sam'), p_name_bidxs => array[pg_temp.bidx(1)], p_kv => 1);
select is(
  (select status || '|' || created || '|' || (person_id = pg_temp.pid('Sam')) from r_sam2)
    || '|' || (select frequency || '|' || last_mentioned::date from public.persons where id = pg_temp.pid('Sam')),
  'applied|false|true|2|2026-02-03', 'a match decision bumps the person, dated by the entry');

-- An unsealed person matched under a key version takes the sealed relationship and the version.
select is((select status from pg_temp.rs('Ash', 2, 'sister', 0.9, p_target => pg_temp.pid('Ash'),
            p_target_at => pg_temp.at('Ash'), p_kv => 1, p_rel_enc => pg_temp.blob(1, 'b1'))), 'applied',
  'a match of an unsealed person applies');
select results_eq(
  $$ select relationship, relationship_enc, key_version from public.persons where id = pg_temp.pid('Ash') $$,
  $$ values ('sister'::text, pg_temp.blob(1, 'b1'), 1) $$,
  'its filled relationship is written with its sealed twin, and the row takes the key version');

-- Lee is sealed under key version 2; the worker writes under version 1.
select is((select status from pg_temp.rs('Lee', 2, 'partner', 0.9, p_target => pg_temp.pid('Lee'),
            p_target_at => pg_temp.at('Lee'), p_kv => 1, p_rel_enc => pg_temp.blob(1, 'b2'))), 'applied',
  'a match of a person sealed under another key version applies');
select results_eq(
  $$ select relationship, relationship_enc is null, name_enc, key_version from public.persons where id = pg_temp.pid('Lee') $$,
  $$ values ('partner'::text, true, pg_temp.blob(2, 'e1'), 2) $$,
  'key version mismatch: plaintext only; the stale sealed relationship is dropped, the rest kept, for the sealer');

-- ---- Stale rejections write nothing ----------------------------------------------------------

create temp table fp as select pg_temp.footprint() as v, pg_temp.at('Jo') as jo_at;

-- The app relabels Jo after the worker read the roster (update_person_relationship takes no
-- account lock: GOO-1121).
set local request.headers = '{}';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1031300-0000-0000-0000-0000000000a1","role":"authenticated"}';
select relationship from public.update_person_relationship(pg_temp.pid('Jo'), 'neighbour');
reset role;
select is((select status from pg_temp.rs('Jo', 3, 'friend', 0.9, p_target => pg_temp.pid('Jo'),
            p_target_at => (select jo_at from fp))), 'stale_cas',
  'stale_cas: the target''s updated_at moved since the worker read it');
select is((select status from pg_temp.rs('Kim', 3, 'coworker', 0.9, p_from => pg_temp.pid('Kim'),
            p_from_at => '2025-12-31', p_derived => 'qualified_target')), 'stale_cas',
  'stale_cas: the guard''s original person moved');
select is((select status from pg_temp.rs('Jo', 3, 'friend', 0.9, p_target => 'c1031300-0000-0000-0000-0000000000ff',
            p_target_at => '2026-01-01')), 'stale_cas', 'stale_cas: the target is gone');
select is((select status from pg_temp.rs('Jo', 3, 'friend', 0.9)), 'stale_probe',
  'stale_probe: a create decision while the person exists');
select is((select status from pg_temp.rs('Samuel', 3, null, 0, p_name_bidxs => array[pg_temp.bidx(1)])), 'stale_probe',
  'stale_probe: a create decision while a person holds the mention''s blind index');
select is((select status from pg_temp.rs('Jo', 3, 'friend', 0.9, p_target => pg_temp.pid('Kim'),
            p_target_at => pg_temp.at('Kim'))), 'stale_probe',
  'stale_probe: a target that does not answer to the mention');
select is((select status from pg_temp.rs('Rex', 3, null, 0, p_target => pg_temp.pid('Rex'),
            p_target_at => pg_temp.at('Rex'))), 'stale_probe',
  'stale_probe: a confident person detection matched to a pet (it is a new subject)');
select is((select status from pg_temp.rs('Kim', 3, 'coworker', 0.9, p_from => pg_temp.pid('Kim'),
            p_from_at => pg_temp.at('Kim'), p_derived => 'display')), 'stale_probe',
  'stale_probe: a named mention split under a relationship-word name');
select is((select status from pg_temp.rs('Kim', 3, 'coworker', 0.4, p_from => pg_temp.pid('Kim'),
            p_from_at => pg_temp.at('Kim'), p_derived => 'qualified_target')), 'stale_probe',
  'stale_probe: a split below the relationship confidence the guard needs');
select is((select status from pg_temp.rs('Taylor', 3, null, 0, p_kv => 1, p_name_bidx => pg_temp.bidx(1),
            p_name_enc => pg_temp.blob(1, 'c1'))), 'stale_conflict',
  'stale_conflict: the insert hits a unique key (here Sam''s blind index)');
select is(pg_temp.footprint(), (select v from fp), 'no stale call wrote a person, a mention or a prompt');

-- ---- Fences ----------------------------------------------------------------------------------

insert into public.person_delete_fences (user_id, entry_id, name_key, kind, deleted_at, reason, key_version)
values (pg_temp.uid(), pg_temp.eid(4), private.person_fence_key(pg_temp.uid(), 'quinn'), 'person', now(), 'linked', null),
       (pg_temp.uid(), pg_temp.eid(4), pg_temp.bidx(50), 'person', now(), 'linked', 1),
       (pg_temp.uid(), pg_temp.eid(4), pg_temp.bidx(60), 'person', now(), 'linked', 1),
       (pg_temp.uid(), pg_temp.eid(4), private.person_fence_key(pg_temp.uid(), 'jo_friend'), 'person', now(), 'linked', null);
select is((select status from pg_temp.rs('Quinn', 4)), 'fenced', 'a mention fenced by its sha256 key is not recorded');
select is((select status from pg_temp.rs('Morgan', 4, p_name_bidxs => array[pg_temp.bidx(9), pg_temp.bidx(50)])), 'fenced',
  'a mention fenced by any of its blind indexes is not recorded');
select is((select status from pg_temp.rs('Kim', 4, 'coworker', 0.9, p_from => pg_temp.pid('Kim'),
            p_from_at => pg_temp.at('Kim'), p_derived => 'qualified_target',
            p_resolved_bidxs => array[pg_temp.bidx(60)])), 'fenced',
  'a split whose resolved name is fenced by blind index is not recorded');
select is((select status from pg_temp.rs('Jo', 4, 'friend', 0.9, p_from => pg_temp.pid('Jo'),
            p_from_at => pg_temp.at('Jo'), p_derived => 'qualified_target')), 'fenced',
  'nor one whose resolved name is fenced by sha256');
select is(pg_temp.footprint(), (select v from fp), 'no fenced call wrote anything');
select is((select status from pg_temp.rs('Morgan', 5, p_name_bidxs => array[pg_temp.bidx(50)])), 'applied',
  'the fence holds on its own entry only');

-- ---- The split, its name and its prompt ------------------------------------------------------

-- The mention is spelt "KIM"; the split row is named from the stored "Kim", as reconcile_person
-- names it, and never from anything the worker opened.
create temp table r_kim as select * from pg_temp.rs('KIM', 5, 'coworker', 0.9, p_from => pg_temp.pid('Kim'),
  p_from_at => pg_temp.at('Kim'), p_derived => 'qualified_target', p_resolved_bidxs => array[pg_temp.bidx(61)],
  p_kv => 1, p_name_enc => pg_temp.blob(1, 'd1'), p_name_bidx => pg_temp.bidx(61), p_rel_enc => pg_temp.blob(1, 'd2'),
  p_ep_name_enc => pg_temp.blob(1, 'd3'));
select is(
  (select status || '|' || created || '|' || (prompt_id is not null) from r_kim)
    || '|' || (select name || '|' || canonical_name || '|' || relationship || '|' || frequency
                 from public.persons where id = (select person_id from r_kim)),
  'applied|true|true|Kim (coworker)|kim_coworker|coworker|1',
  'a split creates "Kim (coworker)", named from the stored name, and queues a prompt');
select results_eq(
  $$ select name_enc, name_bidx, key_version from public.persons where id = (select person_id from r_kim) $$,
  $$ values (pg_temp.blob(1, 'd1'), pg_temp.bidx(61), 1) $$, 'the split row carries the worker''s sealed half');
select is(
  (select ep.name from public.entry_persons ep where ep.id = (select entry_person_id from r_kim)),
  'Kim (coworker)', 'the mention row takes the derived name');
select is(
  (select frequency || '|' || relationship from public.persons where id = pg_temp.pid('Kim')), '1|friend',
  'Kim is untouched');
select results_eq(
  $$ select q.type::text, q.text, q.target_kind, q.target_id, q.target_id_2, q.priority, q.status::text, q.source
       from public.prompts q where q.id = (select prompt_id from r_kim) $$,
  $$ values ('disambiguate', '"Kim" and "Kim (coworker)" might be the same person. Merge them?', 'person',
             pg_temp.pid('Kim'), pg_temp.pid('Kim (coworker)'), 4, 'open', 'relationship_guard') $$,
  'the prompt''s text, targets and priority are reconcile_person''s, and source is relationship_guard');
select is(
  (select payload from public.prompts where id = (select prompt_id from r_kim)),
  jsonb_build_object('suggestedName', 'Kim',
                     'reason', 'Recorded separately: relationship coworker differs from friend.',
                     'source', 'relationship_guard', 'entryId', pg_temp.eid(5)),
  'the payload is reconcile_person''s, key for key and word for word');

-- The user answered the prompt, and the payload no longer carries the tag (as after step 15):
-- the pair is recognised by prompts.source.
update public.prompts set status = 'answered', payload = payload - 'source' where id = (select prompt_id from r_kim);
create temp table q_before as select payload, updated_at from public.prompts where id = (select prompt_id from r_kim);
create temp table r_kim2 as select * from pg_temp.rs('Kim', 6, 'coworker', 0.9, p_from => pg_temp.pid('Kim'),
  p_from_at => pg_temp.at('Kim'), p_derived => 'qualified_target',
  p_target => pg_temp.pid('Kim (coworker)'), p_target_at => pg_temp.at('Kim (coworker)'));
select is(
  (select status || '|' || (person_id = pg_temp.pid('Kim (coworker)')) || '|' || coalesce(prompt_id::text, '<none>') from r_kim2),
  'applied|true|<none>', 'a later split onto the same row asks nothing: the pair has a guard prompt by source');
select is(
  (select count(*)::int from public.prompts where user_id = pg_temp.uid() and type = 'disambiguate'), 1,
  'one prompt for the pair');
select ok(
  (select q.payload = b.payload and q.updated_at = b.updated_at and q.source = 'relationship_guard'
     from public.prompts q, q_before b where q.id = (select prompt_id from r_kim)),
  'the existing prompt is untouched: payload, updated_at and source as they were');

-- ---- Refusals --------------------------------------------------------------------------------

select is((select status || '|' || coalesce(person_id::text, '<none>') from pg_temp.rs('  ', 7)), 'empty_name|<none>',
  'a name with no canonical form records nothing');
select throws_ok(
  $$ select * from pg_temp.rs('Sam', 7, p_user => 'c1031300-0000-0000-0000-0000000000b1') $$,
  'P0002', 'entry_not_found', 'an entry of another account is entry_not_found');
select throws_ok(
  $$ select * from pg_temp.rs('Ash', 7, p_hold => true) $$,
  '22023', null, 'a malformed decision (hold the label with nothing to hold) raises');
select throws_ok(
  $$ select * from pg_temp.rs('Ash', 7, p_class_hit => true, p_target => pg_temp.pid('Ash'), p_target_at => pg_temp.at('Ash')) $$,
  '22023', null, 'a malformed decision (a class hit without a split) raises');
select throws_ok(
  $$ select * from pg_temp.rs('Ash', 7, p_derived => 'qualified_target', p_target => pg_temp.pid('Ash'), p_target_at => pg_temp.at('Ash')) $$,
  '22023', null, 'a malformed decision (a derived name without a split) raises');

-- ---- reconcile_person is untouched -----------------------------------------------------------
-- The 12-argument overload (GOO-1155); the 10-argument one is gone (GOO-1157).

select ok(
  not has_function_privilege('service_role',
    'public.reconcile_person(uuid,text,public.mention_kind,text,numeric,numeric,numeric,uuid,text,text[],bytea,integer)', 'execute')
  and position('lock_account_for_write' in
    pg_get_functiondef('public.reconcile_person(uuid,text,public.mention_kind,text,numeric,numeric,numeric,uuid,text,text[],bytea,integer)'::regprocedure)) = 0
  and position('payload ->> ''source'' = c_guard_source' in
    pg_get_functiondef('public.reconcile_person(uuid,text,public.mention_kind,text,numeric,numeric,numeric,uuid,text,text[],bytea,integer)'::regprocedure)) > 0,
  'reconcile_person keeps its signature and its payload dedupe, and service_role no longer holds a grant (GOO-1152: the worker is postgres)');

select * from finish();
rollback;
