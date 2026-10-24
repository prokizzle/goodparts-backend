-- The claim's folds after the rekey (GOO-1132, decision 031 step 14b).
--
-- With kill switch claim_fold_after_rekey off, the claim folds in SQL exactly as before and writes
-- no pending row. With it on, the claim records the source's part and person ids in
-- private.claim_folds_pending and re-owns without folding; the worker then folds through
-- private.claim_fold_after_rekey with maps it built from opened names and carries it sealed.
--
-- The switch goes on only with step 15 (GOO-1036), which drops the plaintext unique keys on
-- (user_id, canonical_name) and (user_id, canonical_name, kind). This file drops them inside its
-- transaction to stand in for step 15; the rollback restores them.
--
-- The sealed bytes are only shaped like a field (format 1, a key version), and the blind indexes
-- are 16 arbitrary bytes. Synthetic names and ids only.
begin;
select plan(40);

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.hex(b bytea) returns text language sql immutable as $$ select encode(b, 'hex') $$;
create function pg_temp.bidx(tag int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(tag), 4, '0') || repeat('cd', 14), 'hex')
$$;
create function pg_temp.as_user(uid uuid) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true)
$$;
create function pg_temp.claim(anon uuid, dest uuid) returns void language plpgsql as $$
declare
  v_token uuid := gen_random_uuid();
begin
  insert into public.account_merge_claims (token, anon_user_id) values (v_token, anon);
  perform pg_temp.as_user(dest);
  perform public.claim_anonymous_data(v_token);
  perform set_config('role', 'postgres', true);
end;
$$;

-- Two accounts, each with a Critic and Sam the person. `t` is a tag that keeps ids apart.
create function pg_temp.accounts(t text) returns void language plpgsql as $$
begin
  insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
  values (('a1132f00-0000-0000-0000-0000000000' || t)::uuid, '00000000-0000-0000-0000-000000000000',
          'authenticated', 'authenticated', null, now(), now(), true),
         (('b1132f00-0000-0000-0000-0000000000' || t)::uuid, '00000000-0000-0000-0000-000000000000',
          'authenticated', 'authenticated', 'owner' || t || '@test.dev', now(), now(), false);
  insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, name_aliases,
                            description, description_set_by, triggers, first_seen, created_at)
  values (('c1132f00-0000-0000-0000-0000000000' || t)::uuid, ('a1132f00-0000-0000-0000-0000000000' || t)::uuid,
          'Critic', 'critic', 'MANAGER', 1, array['Inner Judge'], 'a voice that checks', 'user',
          array['deadlines'], '2024-01-01', now() - interval '2 days'),
         (('d1132f00-0000-0000-0000-0000000000' || t)::uuid, ('b1132f00-0000-0000-0000-0000000000' || t)::uuid,
          'Critic', 'critic', 'MANAGER', 4, '{}', null, 'model', array['meetings'], '2025-01-01', now() - interval '9 days');
  insert into public.persons (id, user_id, name, canonical_name, kind, frequency, name_aliases, first_mentioned)
  values (('e1132f00-0000-0000-0000-0000000000' || t)::uuid, ('a1132f00-0000-0000-0000-0000000000' || t)::uuid,
          'Sam', 'sam', 'person', 1, '{}', '2024-02-02'),
         (('f1132f00-0000-0000-0000-0000000000' || t)::uuid, ('b1132f00-0000-0000-0000-0000000000' || t)::uuid,
          'Sam', 'sam', 'person', 3, '{}', '2025-02-02');
  insert into public.entries (id, user_id, transcript, status)
  values (('e2132f00-0000-0000-0000-0000000000' || t)::uuid, ('a1132f00-0000-0000-0000-0000000000' || t)::uuid,
          'a synthetic entry about a long week', 'enriched');
  insert into public.entry_parts (user_id, entry_id, part_id, name)
  values (('a1132f00-0000-0000-0000-0000000000' || t)::uuid, ('e2132f00-0000-0000-0000-0000000000' || t)::uuid,
          ('c1132f00-0000-0000-0000-0000000000' || t)::uuid, 'Critic');
  insert into public.entry_persons (user_id, entry_id, person_id, name)
  values (('a1132f00-0000-0000-0000-0000000000' || t)::uuid, ('e2132f00-0000-0000-0000-0000000000' || t)::uuid,
          ('e1132f00-0000-0000-0000-0000000000' || t)::uuid, 'Sam');
  -- An open "new part" suggestion the destination's Critic answers.
  insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
  values (('a2132f00-0000-0000-0000-0000000000' || t)::uuid, ('a1132f00-0000-0000-0000-0000000000' || t)::uuid,
          'journal_export', 1, 'test-1');
  insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence, status)
  values (('a3132f00-0000-0000-0000-0000000000' || t)::uuid, ('a1132f00-0000-0000-0000-0000000000' || t)::uuid,
          ('a2132f00-0000-0000-0000-0000000000' || t)::uuid, 'journal_export', 'Critic', 'critic',
          jsonb_build_array(jsonb_build_object('entry_id', ('e2132f00-0000-0000-0000-0000000000' || t))),
          0.8, 'open');
end;
$$;

-- ---- 1. The pieces exist, and no API role reaches them ------------------------------------------
select is((select enabled from public.kill_switches where app = 'goodparts' and key = 'claim_fold_after_rekey'),
  false, 'claim_fold_after_rekey is seeded for GoodParts, off');
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'private'
      and p.proname in ('claim_fold_after_rekey', 'claim_fold_after_rekey_on', 'claim_fold_parts_sealed',
                        'claim_assert_part_carries')
      and (has_function_privilege('anon', p.oid, 'execute')
           or has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('service_role', p.oid, 'execute'))),
  0, 'no API role can execute the fold after the rekey or its helpers');
select ok(not has_table_privilege('authenticated', 'private.claim_folds_pending', 'select')
          and not has_table_privilege('service_role', 'private.claim_folds_pending', 'select'),
  'no API role can read the pending folds');

-- ---- 2. Switch off: today's SQL fold, unchanged ---------------------------------------------------
select pg_temp.accounts('01');
select pg_temp.claim('a1132f00-0000-0000-0000-000000000001', 'b1132f00-0000-0000-0000-000000000001');
select set_eq(
  $$ select id from public.parts where user_id = 'b1132f00-0000-0000-0000-000000000001' $$,
  $$ values ('d1132f00-0000-0000-0000-000000000001'::uuid) $$,
  'switch off: the claim folds the Critic in SQL');
select is(
  (select name_aliases || array[description] from public.parts where id = 'd1132f00-0000-0000-0000-000000000001'),
  array['Inner Judge', 'a voice that checks'],
  'switch off: the carry merges the aliases and the user-owned description from plaintext');
select set_eq(
  $$ select id from public.persons where user_id = 'b1132f00-0000-0000-0000-000000000001' $$,
  $$ values ('f1132f00-0000-0000-0000-000000000001'::uuid) $$,
  'switch off: the claim folds Sam in SQL');
select is(
  (select existing_part_id from public.part_suggestions where id = 'a3132f00-0000-0000-0000-000000000001'),
  'd1132f00-0000-0000-0000-000000000001'::uuid,
  'switch off: the claim refills the suggestion');
select is((select count(*)::int from private.claim_folds_pending), 0, 'switch off: no pending fold is written');
-- The SQL fold's temp tables live until commit; the worker's fold runs in a transaction of its own.
drop table pg_temp._part_fold, pg_temp._person_fold;

-- ---- 3. Switch on: the claim records and skips ----------------------------------------------------
-- Step 15 drops these. The rollback restores them.
alter table public.parts drop constraint parts_user_id_canonical_name_key;
alter table public.persons drop constraint persons_user_id_canonical_name_kind_key;
update public.kill_switches set enabled = true where app = 'goodparts' and key = 'claim_fold_after_rekey';

select pg_temp.accounts('02');
-- The destination's Critic as the sealer leaves it, under version 1.
update public.parts
   set name_enc = pg_temp.sealed(1), name_bidx = pg_temp.bidx(1), name_aliases_enc = pg_temp.sealed(2),
       alias_bidx = '{}', triggers_enc = pg_temp.sealed(3), key_version = 1
 where id = 'd1132f00-0000-0000-0000-000000000002';
select lives_ok($$ select pg_temp.claim('a1132f00-0000-0000-0000-000000000002', 'b1132f00-0000-0000-0000-000000000002') $$,
  'switch on: a claim of a shared part and person succeeds once step 15''s keys are gone');
select set_eq(
  $$ select id from public.parts where user_id = 'b1132f00-0000-0000-0000-000000000002' $$,
  $$ values ('c1132f00-0000-0000-0000-000000000002'::uuid), ('d1132f00-0000-0000-0000-000000000002'::uuid) $$,
  'switch on: both Critics belong to the destination, unfolded');
select set_eq(
  $$ select id from public.persons where user_id = 'b1132f00-0000-0000-0000-000000000002' $$,
  $$ values ('e1132f00-0000-0000-0000-000000000002'::uuid), ('f1132f00-0000-0000-0000-000000000002'::uuid) $$,
  'switch on: both Sams belong to the destination, unfolded');
select ok(
  (select destination_id = 'b1132f00-0000-0000-0000-000000000002'
          and part_ids = array['c1132f00-0000-0000-0000-000000000002'::uuid]
          and person_ids = array['e1132f00-0000-0000-0000-000000000002'::uuid]
     from private.claim_folds_pending where source_id = 'a1132f00-0000-0000-0000-000000000002'),
  'switch on: the pending row lists the source''s part and person');
select is(
  (select existing_part_id from public.part_suggestions where id = 'a3132f00-0000-0000-0000-000000000002'),
  null, 'switch on: the claim leaves the refill to the worker');

-- The claim_rekey stays outstanding while the fold is pending.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
values ('b1132f00-0000-0000-0000-000000000002', 'claim_rekey', 'a1132f00-0000-0000-0000-000000000002')
on conflict do nothing;
update public.deletion_register set erased_at = now()
 where artifact_kind = 'claim_rekey' and artifact_ref = 'a1132f00-0000-0000-0000-000000000002';
select is(
  (select erased_at from public.deletion_register
    where artifact_kind = 'claim_rekey' and artifact_ref = 'a1132f00-0000-0000-0000-000000000002'),
  null, 'a claim_rekey whose fold is pending is not marked erased');

-- After the claim, the destination's pipeline joins the claimed Critic to its own: an edge whose two
-- ends the fold makes one part.
insert into public.part_relationships (user_id, source_part_id, target_part_id, type)
values ('b1132f00-0000-0000-0000-000000000002', 'c1132f00-0000-0000-0000-000000000002',
        'd1132f00-0000-0000-0000-000000000002', 'protective');

-- ---- 4. The worker's call refuses what it must ----------------------------------------------------
create temporary table _v on commit drop as
  select jsonb_build_object(
           'parts', (select jsonb_object_agg(id, xmin::text) from public.parts
                      where user_id = 'b1132f00-0000-0000-0000-000000000002'),
           'persons', (select jsonb_object_agg(id, xmin::text) from public.persons
                        where user_id = 'b1132f00-0000-0000-0000-000000000002'),
           'suggestions', (select coalesce(jsonb_object_agg(id, xmin::text), '{}') from public.part_suggestions
                            where user_id = 'b1132f00-0000-0000-0000-000000000002'
                              and status = 'open' and existing_part_id is null)) as versions,
         '[{"source_id":"c1132f00-0000-0000-0000-000000000002",
            "target_id":"d1132f00-0000-0000-0000-000000000002"}]'::jsonb as part_map,
         '[{"source_id":"e1132f00-0000-0000-0000-000000000002",
            "target_id":"f1132f00-0000-0000-0000-000000000002"}]'::jsonb as person_map,
         '[{"suggestion_id":"a3132f00-0000-0000-0000-000000000002",
            "part_id":"d1132f00-0000-0000-0000-000000000002"}]'::jsonb as refill_map,
         jsonb_build_array(jsonb_build_object(
           'target_id', 'd1132f00-0000-0000-0000-000000000002', 'key_version', 1,
           'name_aliases', jsonb_build_array('Inner Judge'), 'name_aliases_enc', pg_temp.hex(pg_temp.sealed(12)),
           'alias_bidx', jsonb_build_array(pg_temp.hex(pg_temp.bidx(12))),
           'description', 'a voice that checks', 'description_enc', pg_temp.hex(pg_temp.sealed(13)),
           'triggers', jsonb_build_array('meetings', 'deadlines'), 'triggers_enc', pg_temp.hex(pg_temp.sealed(14)),
           'beliefs', jsonb_build_array(), 'beliefs_enc', pg_temp.hex(pg_temp.sealed(15)))) as carries;

create function pg_temp.fold(p_versions jsonb, p_part_map jsonb, p_carries jsonb, p_person_map jsonb, p_refill jsonb)
returns text language sql as $$
  select private.claim_fold_after_rekey('a1132f00-0000-0000-0000-000000000002',
           'b1132f00-0000-0000-0000-000000000002', p_versions, p_part_map, p_carries, p_person_map, p_refill)
$$;

select throws_ok(
  $$ select pg_temp.fold(versions,
       '[{"source_id":"d1132f00-0000-0000-0000-000000000002","target_id":"c1132f00-0000-0000-0000-000000000002"}]',
       jsonb_build_array(carries->0 || jsonb_build_object('target_id', 'c1132f00-0000-0000-0000-000000000002')),
       '[]', '[]') from _v $$,
  'P0001', 'claim_fold_map_invalid', 'a map that folds the destination''s own part into the source''s is refused');
select throws_ok(
  $$ select pg_temp.fold(versions || jsonb_build_object('parts',
       (versions->'parts') || jsonb_build_object('d1132f00-0000-0000-0000-000000000002', '1')),
       part_map, carries, person_map, refill_map) from _v $$,
  '40001', 'claim_fold_stale', 'a row changed since the worker read it is refused: the worker retries');
select throws_ok(
  $$ select pg_temp.fold(versions || jsonb_build_object('suggestions', '{}'::jsonb),
       part_map, carries, person_map, refill_map) from _v $$,
  '40001', 'claim_fold_stale', 'an open suggestion the worker did not read is refused, map entry or not');
select throws_ok(
  $$ select pg_temp.fold(versions - 'suggestions', part_map, carries, person_map, refill_map) from _v $$,
  'P0001', 'claim_fold_map_invalid', 'a read set without its suggestions is refused');
select throws_ok(
  $$ select pg_temp.fold(versions, part_map, '[]', person_map, refill_map) from _v $$,
  'P0001', 'claim_fold_map_invalid', 'a part map with no carry for its target is refused');
select throws_ok(
  $$ select pg_temp.fold(versions, part_map, jsonb_build_array((carries->0) - 'triggers_enc'), person_map, refill_map) from _v $$,
  '22023', 'sealed_form_incomplete', 'a carry with a plaintext and no sealed copy is refused');
select throws_ok(
  $$ select pg_temp.fold(versions, part_map,
       jsonb_build_array((carries->0) || jsonb_build_object('key_version', 2)), person_map, refill_map) from _v $$,
  '40001', 'stale_key_version', 'a carry under another key version than its target is refused');
select is(
  (select private.claim_fold_after_rekey('a1132f00-0000-0000-0000-0000000000ff',
            'b1132f00-0000-0000-0000-000000000002', '{}', '[]', '[]', '[]', '[]')),
  'not_pending', 'a source with no pending fold is a no-op');

-- ---- 5. The fold ---------------------------------------------------------------------------------
select is((select pg_temp.fold(versions, part_map, carries, person_map, refill_map) from _v), 'folded',
  'the worker''s maps and carries fold the claim');
select set_eq(
  $$ select id from public.parts where user_id = 'b1132f00-0000-0000-0000-000000000002' $$,
  $$ values ('d1132f00-0000-0000-0000-000000000002'::uuid) $$,
  'the source''s Critic folds into the destination''s');
select ok(
  (select name_aliases = array['Inner Judge'] and name_aliases_enc = pg_temp.sealed(12)
          and alias_bidx = array[pg_temp.bidx(12)]
          and description = 'a voice that checks' and description_enc = pg_temp.sealed(13)
          and triggers = array['meetings', 'deadlines'] and triggers_enc = pg_temp.sealed(14)
          and beliefs = '{}' and beliefs_enc = pg_temp.sealed(15) and key_version = 1
          and name_enc = pg_temp.sealed(1) and name_bidx = pg_temp.bidx(1)
     from public.parts where id = 'd1132f00-0000-0000-0000-000000000002'),
  'the target holds the carry as sent, plaintext and sealed; its own sealed name is untouched');
select ok(
  (select description_set_by = 'user' and first_seen = '2024-01-01'
     from public.parts where id = 'd1132f00-0000-0000-0000-000000000002'),
  'SQL still carries the ownership flag and the older first_seen');
select is(
  (select part_id from public.entry_parts where entry_id = 'e2132f00-0000-0000-0000-000000000002'),
  'd1132f00-0000-0000-0000-000000000002'::uuid, 'the source''s entry link follows the fold');
select set_eq(
  $$ select id from public.persons where user_id = 'b1132f00-0000-0000-0000-000000000002' $$,
  $$ values ('f1132f00-0000-0000-0000-000000000002'::uuid) $$,
  'the source''s Sam folds into the destination''s');
select ok(
  (select first_mentioned = '2024-02-02' from public.persons where id = 'f1132f00-0000-0000-0000-000000000002')
  and (select person_id = 'f1132f00-0000-0000-0000-000000000002'::uuid from public.entry_persons
        where entry_id = 'e2132f00-0000-0000-0000-000000000002'),
  'the person fold carries the older first mention and moves the link');
select is(
  (select existing_part_id from public.part_suggestions where id = 'a3132f00-0000-0000-0000-000000000002'),
  'd1132f00-0000-0000-0000-000000000002'::uuid, 'the worker''s refill map fills the suggestion');
select is((select count(*)::int from private.claim_folds_pending where source_id = 'a1132f00-0000-0000-0000-000000000002'),
  0, 'the pending row goes with the fold');
select is((select count(*)::int from public.part_relationships where user_id = 'b1132f00-0000-0000-0000-000000000002'),
  0, 'the edge from the claimed Critic to its fold target goes rather than become a self-relationship');
select is((select pg_temp.fold(versions, part_map, carries, person_map, refill_map) from _v), 'not_pending',
  'a second call is a no-op');

-- ---- 6. A claim with nothing to fold still moves its snapshots' owner (switch on) -------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('a1132f00-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true),
       ('b1132f00-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'owner04@test.dev', now(), now(), false);
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
values ('c1132f00-0000-0000-0000-000000000004', 'a1132f00-0000-0000-0000-000000000004', 'Loner', 'loner', 'EXILE', 1),
       ('c2132f00-0000-0000-0000-000000000004', 'a1132f00-0000-0000-0000-000000000004', 'Late Loner', 'late_loner', 'EXILE', 1);
select pg_temp.as_user('a1132f00-0000-0000-0000-000000000004');
select public.merge_parts('c1132f00-0000-0000-0000-000000000004', 'c2132f00-0000-0000-0000-000000000004');
reset role;
select pg_temp.claim('a1132f00-0000-0000-0000-000000000004', 'b1132f00-0000-0000-0000-000000000004');
delete from auth.users where id = 'a1132f00-0000-0000-0000-000000000004';
select ok(
  (select snapshot->'primary'->>'user_id' = 'b1132f00-0000-0000-0000-000000000004'
          and snapshot->'secondary'->>'user_id' = 'b1132f00-0000-0000-0000-000000000004'
     from public.part_merge_history where user_id = 'b1132f00-0000-0000-0000-000000000004'),
  'switch on, nothing to fold: the claim still moves its snapshots'' owner');
create temporary table _h04 on commit drop as
  select id from public.part_merge_history where user_id = 'b1132f00-0000-0000-0000-000000000004';
grant select on _h04 to authenticated;
select pg_temp.as_user('b1132f00-0000-0000-0000-000000000004');
select lives_ok(
  $$ select public.undo_merge((select id from _h04)) $$,
  'and the claimer can undo the merge the anonymous session made');
reset role;
select is((select user_id from public.parts where id = 'c2132f00-0000-0000-0000-000000000004'),
  'b1132f00-0000-0000-0000-000000000004'::uuid, 'the restored part is the claimer''s');

-- ---- 7. Colliding edges with evidence: one survivor rule for the fold and the triggers ---------------
select pg_temp.accounts('05');
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, created_at)
values ('c2132f00-0000-0000-0000-000000000005', 'a1132f00-0000-0000-0000-000000000005', 'Guard', 'guard', 'PROTECTOR', 1, now() - interval '3 days'),
       ('d2132f00-0000-0000-0000-000000000005', 'b1132f00-0000-0000-0000-000000000005', 'Guard', 'guard', 'PROTECTOR', 1, now() - interval '8 days');
insert into public.entries (id, user_id, transcript, status)
values ('e3132f00-0000-0000-0000-000000000005', 'b1132f00-0000-0000-0000-000000000005', 'a synthetic day', 'enriched');
-- The anonymous edge is the older one, so the oldest-edge rule keeps it.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, created_at)
values ('a5132f00-0000-0000-0000-000000000005', 'a1132f00-0000-0000-0000-000000000005',
        'c1132f00-0000-0000-0000-000000000005', 'c2132f00-0000-0000-0000-000000000005', 'protective', now() - interval '6 days'),
       ('b5132f00-0000-0000-0000-000000000005', 'b1132f00-0000-0000-0000-000000000005',
        'd1132f00-0000-0000-0000-000000000005', 'd2132f00-0000-0000-0000-000000000005', 'protective', now() - interval '1 day');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values ('a5132f00-0000-0000-0000-000000000005', 'e2132f00-0000-0000-0000-000000000005', 'a1132f00-0000-0000-0000-000000000005', 'lived_take'),
       ('b5132f00-0000-0000-0000-000000000005', 'e3132f00-0000-0000-0000-000000000005', 'b1132f00-0000-0000-0000-000000000005', 'lived_take');
select pg_temp.claim('a1132f00-0000-0000-0000-000000000005', 'b1132f00-0000-0000-0000-000000000005');
delete from auth.users where id = 'a1132f00-0000-0000-0000-000000000005';
-- The earlier fold's temp tables live until commit; each worker fold has a transaction of its own.
drop table pg_temp._part_fold, pg_temp._person_fold, pg_temp._part_carry;
create function pg_temp.carry(target text, tag int) returns jsonb language sql as $$
  select jsonb_build_object('target_id', target, 'key_version', 1,
           'name_aliases', '[]'::jsonb, 'name_aliases_enc', pg_temp.hex(pg_temp.sealed(tag)), 'alias_bidx', '[]'::jsonb,
           'description', null, 'description_enc', null,
           'triggers', '[]'::jsonb, 'triggers_enc', pg_temp.hex(pg_temp.sealed(tag + 1)),
           'beliefs', '[]'::jsonb, 'beliefs_enc', pg_temp.hex(pg_temp.sealed(tag + 2)))
$$;
select is(
  private.claim_fold_after_rekey('a1132f00-0000-0000-0000-000000000005', 'b1132f00-0000-0000-0000-000000000005',
    jsonb_build_object(
      'parts', (select jsonb_object_agg(id, xmin::text) from public.parts where user_id = 'b1132f00-0000-0000-0000-000000000005'),
      'persons', (select jsonb_object_agg(id, xmin::text) from public.persons where user_id = 'b1132f00-0000-0000-0000-000000000005'),
      'suggestions', (select coalesce(jsonb_object_agg(id, xmin::text), '{}') from public.part_suggestions
                       where user_id = 'b1132f00-0000-0000-0000-000000000005' and status = 'open' and existing_part_id is null)),
    jsonb_build_array(
      jsonb_build_object('source_id', 'c1132f00-0000-0000-0000-000000000005', 'target_id', 'd1132f00-0000-0000-0000-000000000005'),
      jsonb_build_object('source_id', 'c2132f00-0000-0000-0000-000000000005', 'target_id', 'd2132f00-0000-0000-0000-000000000005')),
    jsonb_build_array(pg_temp.carry('d1132f00-0000-0000-0000-000000000005', 50),
                      pg_temp.carry('d2132f00-0000-0000-0000-000000000005', 60)),
    '[]', '[]'),
  'folded', 'a fold whose edges collide, both with evidence, applies');
select ok(
  (select array_agg(id order by id) = array['a5132f00-0000-0000-0000-000000000005'::uuid]
     from public.part_relationships where user_id = 'b1132f00-0000-0000-0000-000000000005'),
  'the oldest edge survives the collision');
select set_eq(
  $$ select entry_id from public.part_relationship_evidence where relationship_id = 'a5132f00-0000-0000-0000-000000000005' $$,
  $$ values ('e2132f00-0000-0000-0000-000000000005'::uuid), ('e3132f00-0000-0000-0000-000000000005'::uuid) $$,
  'and holds both edges'' evidence: the trigger moved it to the same survivor');

-- The claim reads the switch once: a toggle committed mid-claim cannot split it across both paths.
select ok(
  (select (length(d) - length(replace(d, 'private.claim_fold_after_rekey_on()', '')))
          / length('private.claim_fold_after_rekey_on()') = 1
     from pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure) d),
  'claim_anonymous_data reads claim_fold_after_rekey once, into a local');

select * from finish();
rollback;
