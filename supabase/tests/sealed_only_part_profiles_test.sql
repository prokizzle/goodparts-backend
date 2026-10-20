-- A part's description and lists can be sealed-only, and the SQL that moves them keeps them
-- (GOO-1146 B2b, decision 031). A tainted model answer is written with its plaintext null and its
-- `_enc` set. merge_parts, undo_merge and confirm_part_suggestion rebuilt the description and the
-- lists from the plaintext alone, so the seal guard (rule A) deleted a sealed-only copy. In sync,
-- each chooses and unions as before.
--
-- The sealed bytes are only shaped like a field (format 1, key version 1). Synthetic names only.
begin;
select plan(31);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1146d00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

create function pg_temp.part(id_tail text, name text, description text, triggers text[]) returns void
language sql as $$
  insert into public.parts (id, user_id, name, canonical_name, role_category, description, triggers, frequency)
  values (('c1146d00-0000-0000-0000-0000000000' || id_tail)::uuid, 'c1146d00-0000-0000-0000-0000000000ff', name,
          public.canonicalize_part_name(name), 'MANAGER', description, triggers, 1)
$$;
create function pg_temp.pid(id_tail text) returns uuid language sql immutable as $$
  select ('c1146d00-0000-0000-0000-0000000000' || id_tail)::uuid
$$;

-- ---- the lists can be sealed-only ---------------------------------------------------------
select lives_ok(
  $$ select pg_temp.part('01', 'Plain Keeper', null, null) $$,
  'a part whose triggers are null is stored: the lists can be sealed-only');

-- Parts for the merges. A: sealed-only description, B: plaintext. C: none, D: sealed-only.
-- E: sealed-only triggers, F: plaintext. G: no triggers, H: sealed-only. I and J: plaintext.
-- K: sealed-only description (undo), L: plaintext.
select pg_temp.part('0a', 'Plain Alder', null, '{}');
select pg_temp.part('0b', 'Plain Birch', 'Plain birch text.', '{}');
select pg_temp.part('0c', 'Plain Cedar', null, '{}');
select pg_temp.part('0d', 'Plain Dogwood', null, '{}');
select pg_temp.part('0e', 'Plain Elm', null, null);
select pg_temp.part('0f', 'Plain Fir', null, array['fir trigger']);
select pg_temp.part('a0', 'Plain Gum', null, '{}');
select pg_temp.part('a1', 'Plain Hazel', null, null);
select pg_temp.part('a2', 'Plain Ivy', null, array['ivy trigger']);
select pg_temp.part('a3', 'Plain Juniper', null, array['juniper trigger']);
select pg_temp.part('a4', 'Plain Kapok', null, '{}');
select pg_temp.part('a5', 'Plain Larch', 'Plain larch text.', '{}');
update public.parts set description_enc = pg_temp.sealed(1), key_version = 1, description_set_by = 'model' where id = pg_temp.pid('0a');
update public.parts set description_enc = pg_temp.sealed(2), key_version = 1, description_set_by = 'model'
 where id = pg_temp.pid('0d');
update public.parts set triggers_enc = pg_temp.sealed(3), key_version = 1 where id = pg_temp.pid('0e');
update public.parts set triggers_enc = pg_temp.sealed(4), key_version = 1 where id = pg_temp.pid('a1');
update public.parts set description_enc = pg_temp.sealed(5), key_version = 1, description_set_by = 'model' where id = pg_temp.pid('a4');

-- D came in a claim not yet rekeyed: listed, its sealed copy still under the source's key (GOO-1154).
insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
values ('parts', pg_temp.pid('0d'), 'c1146d00-0000-0000-0000-0000000000aa', 'c1146d00-0000-0000-0000-0000000000ff');

-- The worker's write stamped D's sealed-only description as the model's (the B1 trigger).
create temporary table _d_marker on commit drop as
  select description_model_written_at as at from public.parts where id = pg_temp.pid('0d');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146d00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
select public.merge_parts(pg_temp.pid('0a'), pg_temp.pid('0b'));
select public.merge_parts(pg_temp.pid('0c'), pg_temp.pid('0d'));
select public.merge_parts(pg_temp.pid('0e'), pg_temp.pid('0f'));
select public.merge_parts(pg_temp.pid('a0'), pg_temp.pid('a1'));
select public.merge_parts(pg_temp.pid('a2'), pg_temp.pid('a3'));
create temporary table _k_merge on commit drop as
  select public.merge_parts(pg_temp.pid('a4'), pg_temp.pid('a5')) as survivor;
reset role;

-- ---- merge_parts: the description ---------------------------------------------------------
select ok(
  (select description is null and description_enc = pg_temp.sealed(1) from public.parts where id = pg_temp.pid('0a')),
  'a sealed-only survivor description is kept, not replaced by the absorbed part''s plaintext');
select ok(
  (select description is null and description_enc = pg_temp.sealed(2) and key_version = 1 from public.parts where id = pg_temp.pid('0c')),
  'a survivor with no description takes the absorbed part''s sealed-only one, sealed copy and key version');
select ok(
  (select p.description_model_written_at = d.at and d.at is not null from public.parts p, _d_marker d where p.id = pg_temp.pid('0c')),
  'with the provenance it had');

-- ---- merge_parts: the lists ---------------------------------------------------------------
select ok(
  exists (select 1 from private.claim_sealed_reowns
           where table_name = 'parts' and row_id = pg_temp.pid('0c') and source_id = 'c1146d00-0000-0000-0000-0000000000aa'),
  'the survivor that took a listed part''s sealed copy is listed under that source, for the claim rekey');
select ok(
  not exists (select 1 from private.claim_sealed_reowns where table_name = 'parts' and row_id = pg_temp.pid('0a')),
  'a survivor that took nothing from a listed part is not listed');
select ok(
  (select triggers is null and triggers_enc = pg_temp.sealed(3) from public.parts where id = pg_temp.pid('0e')),
  'a sealed-only survivor list is kept: the absorbed list stays in the merge snapshot');
select ok(
  (select triggers is null and triggers_enc = pg_temp.sealed(4) from public.parts where id = pg_temp.pid('a0')),
  'a survivor with an empty list takes the absorbed part''s sealed-only list');
select is(
  (select triggers from public.parts where id = pg_temp.pid('a2')), array['ivy trigger', 'juniper trigger'],
  'in plaintext, the lists are unioned as before');
select is(
  (select snapshot #> '{secondary,triggers}' from public.part_merge_history where primary_part_id = pg_temp.pid('0e')),
  '["fir trigger"]'::jsonb,
  'the absorbed part''s list is in the merge snapshot');

-- ---- undo_merge -----------------------------------------------------------------------------
-- A later plaintext write replaces K's sealed-only description (rule A takes its sealed copy).
update public.parts set description = 'A later plain text.' where id = pg_temp.pid('a4');
select ok(
  (select description_enc is null from public.parts where id = pg_temp.pid('a4')),
  'the later plaintext write took the sealed copy');
-- A later plaintext write replaces E's sealed-only list the merge kept.
update public.parts set triggers = array['a later trigger'] where id = pg_temp.pid('0e');
create temporary table _undo on commit drop as
  select primary_part_id, id from public.part_merge_history
   where primary_part_id in (pg_temp.pid('a4'), pg_temp.pid('a0'), pg_temp.pid('0e'), pg_temp.pid('0c'));
grant select on _undo to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146d00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
select public.undo_merge((select id from _undo where primary_part_id = pg_temp.pid('a4')));
select public.undo_merge((select id from _undo where primary_part_id = pg_temp.pid('a0')));
select public.undo_merge((select id from _undo where primary_part_id = pg_temp.pid('0e')));
select public.undo_merge((select id from _undo where primary_part_id = pg_temp.pid('0c')));
reset role;
select ok(
  (select description is null and description_enc is null and description_model_written_at is null
     from public.parts where id = pg_temp.pid('0c')),
  'undo takes back a sealed-only description the merge carried onto a survivor that had none');
select ok(
  (select description is null and description_enc = pg_temp.sealed(2) from public.parts where id = pg_temp.pid('0d')),
  'and the absorbed part comes back with it');
select ok(
  (select triggers is null and triggers_enc = pg_temp.sealed(3) from public.parts where id = pg_temp.pid('0e')),
  'undo restores the survivor''s sealed-only list over a later plaintext one');
select ok(
  (select description is null and description_enc = pg_temp.sealed(5) from public.parts where id = pg_temp.pid('a4')),
  'undo restores the survivor''s sealed-only description from the snapshot');
select ok(
  (select triggers is not distinct from '{}'::text[] and triggers_enc is null from public.parts where id = pg_temp.pid('a0')),
  'undo restores the survivor''s own empty list, not the one it took');
select ok(
  (select triggers is null and triggers_enc = pg_temp.sealed(4) from public.parts where id = pg_temp.pid('a1')),
  'and re-inserts the absorbed part with its sealed-only list');

-- ---- confirm_part_suggestion -----------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"c1146d00-0000-0000-0000-0000000000ff","role":"authenticated"}';
select public.import_entries('journal_export',
  '[{"text":"a page about the keeper and its lists","occurred_at":"2023-01-10T08:00:00Z"}]'::jsonb, 'k-1146d');
set local "request.jwt.claims" = '';
update public.parts set triggers_enc = pg_temp.sealed(6), key_version = 1 where id = pg_temp.pid('01');
insert into public.part_suggestion_runs (id, user_id, source_kind, import_id, entry_count, extractor_version)
select 'c1146d00-0000-0000-0000-0000000000b1', 'c1146d00-0000-0000-0000-0000000000ff', 'journal_export', e.import_id, 1, 'test-1'
  from public.entries e where e.user_id = 'c1146d00-0000-0000-0000-0000000000ff' and e.import_id is not null;
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, role_category, triggers, beliefs, evidence, confidence)
select 'c1146d00-0000-0000-0000-0000000000c1', 'c1146d00-0000-0000-0000-0000000000ff', 'c1146d00-0000-0000-0000-0000000000b1',
       'journal_export', 'Plain Keeper', public.canonicalize_part_name('Plain Keeper'), 'MANAGER',
       array['a suggested trigger'], array['a suggested belief'],
       jsonb_build_array(jsonb_build_object('entry_id', e.id, 'quote', null)), 0.8
  from public.entries e where e.user_id = 'c1146d00-0000-0000-0000-0000000000ff' and e.import_id is not null;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146d00-0000-0000-0000-0000000000ff","role":"authenticated"}';
select is(public.confirm_part_suggestion('c1146d00-0000-0000-0000-0000000000c1'), pg_temp.pid('01'),
  'the suggestion confirms onto the existing part');
reset role;
select ok(
  (select triggers is null and triggers_enc = pg_temp.sealed(6) from public.parts where id = pg_temp.pid('01')),
  'a sealed-only list is kept: the suggestion''s list stays on the suggestion');
select is(
  (select beliefs from public.parts where id = pg_temp.pid('01')), array['a suggested belief'],
  'a plaintext list still takes the suggestion''s, as before');

-- ---- review fixes (#1125) ---------------------------------------------------------------------
-- A survivor with no list in either copy takes an absorbed sealed-only list; undo takes it back.
select pg_temp.part('c0', 'Plain Oak', null, null);
select pg_temp.part('c1', 'Plain Pine', null, null);
update public.parts set triggers_enc = pg_temp.sealed(10), key_version = 1 where id = pg_temp.pid('c1');
update public.parts set beliefs = null where id = pg_temp.pid('c0');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146d00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
select public.merge_parts(pg_temp.pid('c0'), pg_temp.pid('c1'));
reset role;
select ok(
  (select triggers is null and triggers_enc = pg_temp.sealed(10) from public.parts where id = pg_temp.pid('c0')),
  'a survivor with no list takes the absorbed sealed-only one');
create temporary table _undo2 on commit drop as
  select id from public.part_merge_history where primary_part_id = pg_temp.pid('c0');
grant select on _undo2 to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146d00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
select public.undo_merge((select id from _undo2));
reset role;
select ok(
  (select triggers is null and triggers_enc is null from public.parts where id = pg_temp.pid('c0')),
  'undo takes it back: the snapshot held the survivor''s list as null in both copies, not as a missing field');
select ok(
  (select triggers is null and triggers_enc = pg_temp.sealed(10) from public.parts where id = pg_temp.pid('c1')),
  'and the absorbed part comes back with it');

-- Clearing a description through set_part_overrides clears a sealed-only one too.
select pg_temp.part('c2', 'Plain Rowan', null, '{}');
update public.parts set description_enc = pg_temp.sealed(11), key_version = 1, description_set_by = 'model'
 where id = pg_temp.pid('c2');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146d00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
select public.set_part_overrides(pg_temp.pid('c2'), null, null);
reset role;
select ok(
  (select description is null and description_enc is null from public.parts where id = pg_temp.pid('c2')),
  'set_part_overrides clearing the description clears a sealed-only one too, not only the null plaintext');

-- ---- the seal guard would have taken it ------------------------------------------------------
select ok(
  (select count(*) = 0 from public.parts where user_id = 'c1146d00-0000-0000-0000-0000000000ff'
     and description is null and description_enc is null and description_set_by = 'model'
     and id in (pg_temp.pid('0a'), pg_temp.pid('a4'))),
  'no sealed-only description was lost');
select ok(
  (select count(*) = 0 from public.parts where user_id = 'c1146d00-0000-0000-0000-0000000000ff'
     and triggers is null and triggers_enc is null
     -- C0 had no list before its merge, and undo gave it back none.
     and id <> pg_temp.pid('c0')),
  'no sealed-only list was lost');

-- ---- system edges: never an endpoint whose checked text is sealed-only ------------------------
select pg_temp.part('b0', 'Plain Guardian', 'Guards.', '{}');
select pg_temp.part('b1', 'Plain Little One', 'Waits.', '{}');
update public.parts set role_category = 'PROTECTOR' where id = pg_temp.pid('b0');
update public.parts set role_category = 'EXILE' where id = pg_temp.pid('b1');
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength)
values ('c1146d00-0000-0000-0000-0000000000e1', 'c1146d00-0000-0000-0000-0000000000ff', pg_temp.pid('b0'), pg_temp.pid('b1'), 'supportive', 0.7);
insert into public.entries (id, user_id, status, transcript)
values ('c1146d00-0000-0000-0000-0000000000f1', 'c1146d00-0000-0000-0000-0000000000ff', 'enriched', 'a take'),
       ('c1146d00-0000-0000-0000-0000000000f2', 'c1146d00-0000-0000-0000-0000000000ff', 'enriched', 'another take');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values ('c1146d00-0000-0000-0000-0000000000e1', 'c1146d00-0000-0000-0000-0000000000f1', 'c1146d00-0000-0000-0000-0000000000ff', 'lived_take', 'supportive'),
       ('c1146d00-0000-0000-0000-0000000000e1', 'c1146d00-0000-0000-0000-0000000000f2', 'c1146d00-0000-0000-0000-0000000000ff', 'lived_take', 'supportive');
select is(
  (select count(*)::int from private.system_relationship_candidates('c1146d00-0000-0000-0000-0000000000ff')
    where source_part_id = pg_temp.pid('b0')),
  1, 'an edge between in-sync parts is offered');
update public.parts set summary_enc = pg_temp.sealed(7), key_version = 1 where id = pg_temp.pid('b1');
select is(
  (select count(*)::int from private.system_relationship_candidates('c1146d00-0000-0000-0000-0000000000ff')
    where source_part_id = pg_temp.pid('b0')),
  0, 'one whose endpoint holds a sealed-only summary is not: the crisis check cannot read it');
update public.parts set summary_enc = null where id = pg_temp.pid('b1');

-- A polarized pair between two protectors, then each side's checked text sealed-only in turn.
select pg_temp.part('b2', 'Plain Driver', 'Drives.', '{}');
update public.parts set role_category = 'MANAGER' where id = pg_temp.pid('b2');
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength)
values ('c1146d00-0000-0000-0000-0000000000e2', 'c1146d00-0000-0000-0000-0000000000ff', pg_temp.pid('b0'), pg_temp.pid('b2'), 'polarized', 0.7);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values ('c1146d00-0000-0000-0000-0000000000e2', 'c1146d00-0000-0000-0000-0000000000f1', 'c1146d00-0000-0000-0000-0000000000ff', 'lived_take', 'polarized'),
       ('c1146d00-0000-0000-0000-0000000000e2', 'c1146d00-0000-0000-0000-0000000000f2', 'c1146d00-0000-0000-0000-0000000000ff', 'lived_take', 'polarized');
select is(
  (select count(*)::int from private.system_relationship_candidates('c1146d00-0000-0000-0000-0000000000ff')),
  2, 'with every endpoint in sync, both edges are offered, the supportive and the polarized');
update public.parts set description = null, description_enc = pg_temp.sealed(8), key_version = 1 where id = pg_temp.pid('b0');
select is(
  (select count(*)::int from private.system_relationship_candidates('c1146d00-0000-0000-0000-0000000000ff')),
  0, 'neither is, once the shared source''s description is sealed-only');
update public.parts set description = 'Guards.', description_enc = null where id = pg_temp.pid('b0');
update public.parts set beliefs = null, beliefs_enc = pg_temp.sealed(9), key_version = 1 where id = pg_temp.pid('b2');
select is(
  (select count(*)::int from private.system_relationship_candidates('c1146d00-0000-0000-0000-0000000000ff')),
  1, 'nor the polarized one whose other end holds a sealed-only list');

select * from finish();
rollback;
