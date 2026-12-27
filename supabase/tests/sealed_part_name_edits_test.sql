-- The part name edits take sealed forms from the vault (GOO-1145 PR4a, decision 031 step 10).
-- rename_part_sealed, merge_parts_sealed and confirm_part_suggestion_sealed write the plaintext from
-- the plaintext inputs, as their plaintext twins do, and store the sealed name, aliases, blind
-- indexes and description the vault sends in the same statement, under the row's own key version.
-- The twins call them with no sealed forms and behave as before. undo_merge puts back the
-- survivor's sealed name forms from the merge snapshot.
--
-- The sealed bytes are only shaped like a field (format 1, a key version), and the blind indexes
-- are 16 arbitrary bytes. Synthetic names only.
begin;
select plan(53);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1145a00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.bidx(tag int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(tag), 4, '0') || repeat('cd', 14), 'hex')
$$;
create function pg_temp.pid(id_tail text) returns uuid language sql immutable as $$
  select ('c1145a00-0000-0000-0000-0000000000' || id_tail)::uuid
$$;
create function pg_temp.part(id_tail text, name text) returns void language sql as $$
  insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
  values (pg_temp.pid(id_tail), 'c1145a00-0000-0000-0000-0000000000ff', name,
          public.canonicalize_part_name(name), 'MANAGER', 1)
$$;
-- A part as the sealer leaves it: name, aliases and both indexes sealed under version 1.
create function pg_temp.seal_part(id_tail text, tag int) returns void language sql as $$
  update public.parts
     set name_enc = pg_temp.sealed(tag), name_bidx = pg_temp.bidx(tag),
         name_aliases_enc = pg_temp.sealed(tag + 1), alias_bidx = '{}', key_version = 1
   where id = pg_temp.pid(id_tail)
$$;
create function pg_temp.as_user() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1145a00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}', true)
$$;

select pg_temp.part('01', 'Plain Rowan');
select pg_temp.part('02', 'Plain Sorrel');
select pg_temp.seal_part('02', 21);
select pg_temp.part('03', 'Plain Tansy');
select pg_temp.seal_part('03', 31);
select pg_temp.part('04', 'Plain Umber');
select pg_temp.seal_part('04', 41);
select pg_temp.part('05', 'Plain Vetch');
select pg_temp.seal_part('05', 51);

-- ---- rename_part_sealed ---------------------------------------------------------------------
select pg_temp.as_user();
select is(
  (select r.canonical_name || '/' || r.collision::text
     from public.rename_part_sealed(pg_temp.pid('01'), 'Plain Rowan Two', 1, pg_temp.sealed(11), pg_temp.bidx(11),
                                    array[pg_temp.bidx(11)], pg_temp.sealed(12), array[pg_temp.bidx(12)],
                                    array['Plain Rowan']) r),
  'plain_rowan_two/false',
  'a sealed rename of an unsealed part applies');
reset role;
select ok(
  (select name = 'Plain Rowan Two' and canonical_name = 'plain_rowan_two' and name_aliases = array['Plain Rowan']
          and name_enc = pg_temp.sealed(11) and name_bidx = pg_temp.bidx(11)
          and name_aliases_enc = pg_temp.sealed(12) and alias_bidx = array[pg_temp.bidx(12)] and key_version = 1
     from public.parts where id = pg_temp.pid('01')),
  'SQL writes the plaintext from the plaintext name; the sealed forms are stored as sent, under the version sent');

select pg_temp.as_user();
select public.rename_part_sealed(pg_temp.pid('02'), 'Plain Sorrel Two', 1, pg_temp.sealed(23), pg_temp.bidx(23),
                                 array[pg_temp.bidx(23)], pg_temp.sealed(24), array[pg_temp.bidx(21)],
                                 array['Plain Sorrel']);
reset role;
select ok(
  (select name_enc = pg_temp.sealed(23) and name_bidx = pg_temp.bidx(23) and name_aliases_enc = pg_temp.sealed(24)
          and alias_bidx = array[pg_temp.bidx(21)] and key_version = 1
     from public.parts where id = pg_temp.pid('02')),
  'a sealed rename of a sealed part replaces its sealed forms: the seal guard keeps what the statement wrote');
select is(
  (select old_name_enc from private.name_events where entity_id = pg_temp.pid('02') and change = 'rename'),
  pg_temp.sealed(21),
  'the rename event holds the old name''s sealed copy, as a plaintext rename''s does');

select pg_temp.as_user();
select throws_ok(
  $$ select public.rename_part_sealed(pg_temp.pid('03'), 'Plain Tansy Two', 2, pg_temp.sealed(32, 2), pg_temp.bidx(32),
                                      array[pg_temp.bidx(32)], pg_temp.sealed(33, 2), '{}', '{Plain Tansy}') $$,
  '40001', 'stale_key_version',
  'forms sealed under another version than the row''s are refused: the vault reloads and retries');
select throws_ok(
  $$ select public.rename_part_sealed(pg_temp.pid('03'), 'Plain Tansy Two', 1, null, pg_temp.bidx(32),
                                      array[pg_temp.bidx(32)], pg_temp.sealed(33), '{}', '{Plain Tansy}') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed rename without its sealed name is refused');
select throws_ok(
  $$ select public.rename_part_sealed(pg_temp.pid('03'), 'Plain Tansy Two', 1, pg_temp.sealed(32), pg_temp.bidx(32),
                                      array[pg_temp.bidx(32)], null, '{}', '{Plain Tansy}') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed rename without its sealed aliases is refused');
select throws_ok(
  $$ select public.rename_part_sealed(pg_temp.pid('03'), 'Plain Tansy Two', 1, pg_temp.sealed(32), pg_temp.bidx(32),
                                      array[pg_temp.bidx(32)], pg_temp.sealed(33), '{}', null) $$,
  '22023', 'sealed_form_incomplete',
  'a sealed rename without the alias list it sealed is refused');
select throws_ok(
  $$ select public.rename_part_sealed(pg_temp.pid('03'), 'Plain Tansy Two', 1, pg_temp.sealed(32), pg_temp.bidx(32),
                                      array[pg_temp.bidx(32)], pg_temp.sealed(33), '{}', '{Plain Tansy,Plain Other}') $$,
  '40001', 'stale_aliases',
  'aliases sealed from another list than the one written are refused: the vault re-reads and retries');
select throws_ok(
  $$ select public.rename_part_sealed(pg_temp.pid('03'), 'Plain Tansy Two', null, pg_temp.sealed(32), null, null, null, null, null) $$,
  '22023', 'sealed_form_incomplete',
  'a sealed value without a key version is refused');
reset role;
select ok(
  (select name = 'Plain Tansy' and name_enc = pg_temp.sealed(31) from public.parts where id = pg_temp.pid('03')),
  'a refused rename changes nothing');

-- A different part holds the new name's index under some live version: the rename is a merge.
select pg_temp.as_user();
select is(
  (select row(r.collision, r.collision_part_id)::text
     from public.rename_part_sealed(pg_temp.pid('05'), 'Plain Willow', 1, pg_temp.sealed(52), pg_temp.bidx(52),
                                    array[pg_temp.bidx(52), pg_temp.bidx(41)], pg_temp.sealed(53), '{}', '{}') r),
  row(true, pg_temp.pid('04'))::text,
  'a collision is found by blind index as well as by canonical name');
reset role;
select is((select name from public.parts where id = pg_temp.pid('05')), 'Plain Vetch',
  'and the colliding rename is not applied');

-- The plaintext twin sends no sealed forms: the seal guard drops the stale copies, as before.
select pg_temp.as_user();
select is(
  (select r.collision from public.rename_part(pg_temp.pid('05'), 'Plain Vetch Renamed') r), false,
  'rename_part still renames from plaintext alone');
reset role;
select ok(
  (select name = 'Plain Vetch Renamed' and name_enc is null and name_bidx is null and name_aliases_enc is null
          and key_version is null
     from public.parts where id = pg_temp.pid('05')),
  'and leaves the stale sealed copies to the seal guard');

-- ---- merge_parts_sealed -----------------------------------------------------------------------
create temporary table _merges (primary_part_id uuid, id uuid) on commit drop;
grant select on _merges to authenticated;
create function pg_temp.note_merges() returns void language sql as $$
  insert into _merges select primary_part_id, id from public.part_merge_history
   where user_id = 'c1145a00-0000-0000-0000-0000000000ff' and id not in (select id from _merges)
$$;
insert into public.entries (id, user_id, status, transcript)
values ('c1145a00-0000-0000-0000-000000000e01', 'c1145a00-0000-0000-0000-0000000000ff', 'enriched', 'a take'),
       ('c1145a00-0000-0000-0000-000000000e02', 'c1145a00-0000-0000-0000-0000000000ff', 'enriched', 'another take');
select pg_temp.part('10', 'Plain Aster');
select pg_temp.seal_part('10', 91);
select pg_temp.part('11', 'Plain Basil');
insert into public.entry_parts (entry_id, part_id, user_id, name)
values ('c1145a00-0000-0000-0000-000000000e01', pg_temp.pid('11'), 'c1145a00-0000-0000-0000-0000000000ff', 'Plain Basil');

select pg_temp.as_user();
select is(
  public.merge_parts_sealed(pg_temp.pid('10'), pg_temp.pid('11'), 'Plain Aster Merged', 'Merged text.',
                            1, pg_temp.sealed(101), pg_temp.bidx(101), array[pg_temp.bidx(101)],
                            pg_temp.sealed(102), array[pg_temp.bidx(102), pg_temp.bidx(103)],
                            pg_temp.sealed(104), pg_temp.sealed(105), array['Plain Basil', 'Plain Aster'],
                            'Plain Aster'),
  pg_temp.pid('10'),
  'a sealed merge applies');
reset role;
select pg_temp.note_merges();
select ok(
  (select name = 'Plain Aster Merged' and name_aliases = array['Plain Aster', 'Plain Basil']
          and name_enc = pg_temp.sealed(101) and name_bidx = pg_temp.bidx(101)
          and name_aliases_enc = pg_temp.sealed(102) and alias_bidx = array[pg_temp.bidx(102), pg_temp.bidx(103)]
          and description = 'Merged text.' and description_enc = pg_temp.sealed(104) and key_version = 1
     from public.parts where id = pg_temp.pid('10')),
  'the survivor''s plaintext comes from the inputs and its sealed name, aliases and description are stored');
select ok(
  (select name = 'Plain Aster Merged' and name_enc = pg_temp.sealed(105) and key_version = 1
     from public.entry_parts where entry_id = 'c1145a00-0000-0000-0000-000000000e01'),
  'a mention moved to the survivor carries its new name sealed');
select ok(
  (select snapshot -> 'primary' ->> 'name_enc' is not null
     from public.part_merge_history where primary_part_id = pg_temp.pid('10')),
  'the merge snapshot holds the survivor''s sealed name');

-- undo_merge puts the survivor's sealed name forms back from the snapshot, under its version.
select pg_temp.as_user();
select is(
  public.undo_merge((select id from _merges where primary_part_id = pg_temp.pid('10'))),
  pg_temp.pid('11'),
  'the sealed merge undoes');
reset role;
select ok(
  (select name = 'Plain Aster' and name_enc = pg_temp.sealed(91) and name_bidx = pg_temp.bidx(91)
          and name_aliases_enc = pg_temp.sealed(92) and alias_bidx = '{}' and key_version = 1
     from public.parts where id = pg_temp.pid('10')),
  'undo puts back the survivor''s sealed name, aliases and indexes from the snapshot');

-- A merge or an undo that changes only an alias's spelling keeps the alias index the caller supplied
-- (the canonical set, and so its blind indexes, did not change): the fresh ciphertext beside it
-- proves the statement sealed the list itself, so seal_guard rule A leaves the index standing.
select pg_temp.part('20', 'Plain Yarrow');
update public.parts set name_aliases = array['Plain Zinnia'], name_enc = pg_temp.sealed(301), name_bidx = pg_temp.bidx(301),
       name_aliases_enc = pg_temp.sealed(302), alias_bidx = array[pg_temp.bidx(303)], key_version = 1
 where id = pg_temp.pid('20');
-- The merge keeps the lowercase spelling (ordered by canonical, then text), so the alias is respelled.
select pg_temp.part('21', 'plain zinnia');
select pg_temp.as_user();
select is(
  public.merge_parts_sealed(pg_temp.pid('20'), pg_temp.pid('21'), null, null,
                            1, pg_temp.sealed(301), pg_temp.bidx(301), array[pg_temp.bidx(301)],
                            pg_temp.sealed(304), array[pg_temp.bidx(303)],
                            null, pg_temp.sealed(305), array['plain zinnia'], 'Plain Yarrow'),
  pg_temp.pid('20'),
  'a sealed merge that only respells an alias applies');
reset role;
select pg_temp.note_merges();
select ok(
  (select name_aliases = array['plain zinnia']
          and name_aliases_enc = pg_temp.sealed(304) and alias_bidx = array[pg_temp.bidx(303)] and key_version = 1
     from public.parts where id = pg_temp.pid('20')),
  'the respelled alias keeps the alias index the merge supplied beside its fresh ciphertext');
select pg_temp.as_user();
select public.undo_merge((select id from _merges where primary_part_id = pg_temp.pid('20')));
reset role;
select ok(
  (select name_aliases = array['Plain Zinnia'] and name_aliases_enc = pg_temp.sealed(302)
          and alias_bidx = array[pg_temp.bidx(303)] and key_version = 1
     from public.parts where id = pg_temp.pid('20')),
  'undo restores the earlier spelling with the snapshot''s ciphertext and the same alias index, kept');
-- The guard itself: a plaintext-only alias edit still loses both the copy and the index.
update public.parts set name_aliases = array['plain fennel'] where id = pg_temp.pid('20');
select ok(
  (select name_aliases_enc is null and alias_bidx is null from public.parts where id = pg_temp.pid('20')),
  'a plaintext-only alias edit still drops the sealed copy and the index (rule A)');
-- And a partial write outside the RPCs (no app.sealed_write) that respells the list and rewrites the
-- ciphertext but not the index still loses the index: only a writer that proved the complete form sets the mark.
update public.parts set name_aliases_enc = pg_temp.sealed(306), alias_bidx = array[pg_temp.bidx(307)], key_version = 1
 where id = pg_temp.pid('20');
update public.parts set name_aliases = array['Plain Fennel'], name_aliases_enc = pg_temp.sealed(308)
 where id = pg_temp.pid('20');
select ok(
  (select name_aliases_enc = pg_temp.sealed(308) and alias_bidx is null from public.parts where id = pg_temp.pid('20')),
  'without the mark a partial sealed write keeps what it rewrote and loses the index it did not (rule A)');

-- A plaintext merge drops the survivor's sealed name; its undo puts it back.
select pg_temp.part('14', 'Plain Thistle');
select pg_temp.seal_part('14', 141);
select pg_temp.part('15', 'Plain Dill');
select pg_temp.as_user();
select public.merge_parts(pg_temp.pid('14'), pg_temp.pid('15'), 'Plain Thistle New');
reset role;
select pg_temp.note_merges();
select ok(
  (select name_enc is null and name_bidx is null from public.parts where id = pg_temp.pid('14')),
  'a plaintext merge leaves the renamed survivor''s stale sealed name to the seal guard, as before');
select pg_temp.as_user();
select public.undo_merge((select id from _merges where primary_part_id = pg_temp.pid('14')));
reset role;
select ok(
  (select name = 'Plain Thistle' and name_enc = pg_temp.sealed(141) and name_bidx = pg_temp.bidx(141)
          and name_aliases_enc = pg_temp.sealed(142) and key_version = 1
     from public.parts where id = pg_temp.pid('14')),
  'its undo puts the sealed name forms back: they open to the name restored beside them');

-- A survivor sealed under another version: undo leaves its sealed copies to the seal guard.
select pg_temp.part('16', 'Plain Endive');
select pg_temp.seal_part('16', 161);
select pg_temp.part('17', 'Plain Fennel');
select pg_temp.as_user();
select public.merge_parts(pg_temp.pid('16'), pg_temp.pid('17'), 'Plain Endive New');
reset role;
select pg_temp.note_merges();
update public.parts set summary = 'Endive summary.', summary_enc = pg_temp.sealed(163, 2), key_version = 2
 where id = pg_temp.pid('16');
select pg_temp.as_user();
select public.undo_merge((select id from _merges where primary_part_id = pg_temp.pid('16')));
reset role;
select ok(
  (select name = 'Plain Endive' and name_enc is null and name_bidx is null and key_version = 2
     from public.parts where id = pg_temp.pid('16')),
  'undo restores no sealed name onto a survivor on another key version');

-- Refusals.
select pg_temp.part('12', 'Plain Garlic');
select pg_temp.part('13', 'Plain Hyssop');
update public.parts set description = 'Hyssop text.', description_enc = pg_temp.sealed(131, 2), key_version = 2
 where id = pg_temp.pid('13');
select pg_temp.as_user();
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('12'), pg_temp.pid('13'), null, null,
                                      1, pg_temp.sealed(121), pg_temp.bidx(121), array[pg_temp.bidx(121)],
                                      pg_temp.sealed(122), '{}', null, pg_temp.sealed(123), '{}', 'Plain Garlic') $$,
  '40001', 'stale_key_version',
  'a sealed merge with a part on another key version is refused');
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('12'), pg_temp.pid('01'), null, 'A given text.',
                                      1, pg_temp.sealed(121), pg_temp.bidx(121), array[pg_temp.bidx(121)],
                                      pg_temp.sealed(122), '{}', null, pg_temp.sealed(123), '{}', 'Plain Garlic') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed merge that sets a description without its sealed copy is refused');
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('12'), pg_temp.pid('01'), null, null,
                                      1, pg_temp.sealed(121), pg_temp.bidx(121), array[pg_temp.bidx(121)],
                                      pg_temp.sealed(122), '{}', null, null, '{}', 'Plain Garlic') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed merge without the moved mentions'' sealed name is refused');
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('12'), pg_temp.pid('01'), null, null,
                                      1, pg_temp.sealed(121), pg_temp.bidx(121), array[pg_temp.bidx(121)],
                                      pg_temp.sealed(122), '{}', null, pg_temp.sealed(123), '{}', null) $$,
  '22023', 'sealed_form_incomplete',
  'a sealed merge without the survivor name the vault read is refused');
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('12'), pg_temp.pid('01'), null, null,
                                      1, pg_temp.sealed(121), pg_temp.bidx(121), array[pg_temp.bidx(121)],
                                      pg_temp.sealed(122), '{}', null, pg_temp.sealed(123), '{Plain Nothing}', 'Plain Garlic') $$,
  '40001', 'stale_aliases',
  'a merge whose sealed aliases are not the list written is refused, and rolled back');
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('12'), pg_temp.pid('01'), 'Plain Umber Two', null,
                                      1, pg_temp.sealed(121), pg_temp.bidx(121), array[pg_temp.bidx(41)],
                                      pg_temp.sealed(122), '{}', null, pg_temp.sealed(123), '{}', 'Plain Garlic') $$,
  'P0001', 'merged_name_collision',
  'a merged name another part holds by blind index is a collision');
reset role;
select pg_temp.part('18', 'Plain Ginger');
select pg_temp.part('19', 'Plain Hops');
insert into public.entry_parts (entry_id, part_id, user_id, name, quote, quote_enc, key_version)
values ('c1145a00-0000-0000-0000-000000000e01', pg_temp.pid('19'), 'c1145a00-0000-0000-0000-0000000000ff', 'Plain Hops',
        'A hops quote.', pg_temp.sealed(191, 2), 2);
select pg_temp.as_user();
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('18'), pg_temp.pid('19'), null, null,
                                      1, pg_temp.sealed(181), pg_temp.bidx(181), array[pg_temp.bidx(181)],
                                      pg_temp.sealed(182), '{}', null, pg_temp.sealed(183), '{}', 'Plain Ginger') $$,
  '40001', 'stale_key_version',
  'a sealed merge that would move a mention on another key version is refused');
reset role;

-- The survivor is renamed by case alone between the vault's read and the merge's lock (the person
-- merge's hole, review of #1136): the key version and the alias list are unchanged, so only the
-- survivor name the vault read tells the form is stale. With no merged name given, the merge would
-- otherwise keep the current spelling on the part and its moved mentions beside ciphertext of
-- the old one.
select pg_temp.part('30', 'Plain Juniper');
select pg_temp.seal_part('30', 501);
select pg_temp.part('31', 'Plain Kale');
insert into public.entry_parts (entry_id, part_id, user_id, name)
values ('c1145a00-0000-0000-0000-000000000e02', pg_temp.pid('31'), 'c1145a00-0000-0000-0000-0000000000ff', 'Plain Kale');
select pg_temp.as_user();
-- The vault prepared the merge form from 'Plain Juniper'; then a sealed rename changed its case.
select is(
  (select r.collision from public.rename_part_sealed(pg_temp.pid('30'), 'plain juniper', 1, pg_temp.sealed(502),
                                                     pg_temp.bidx(501), array[pg_temp.bidx(501)], pg_temp.sealed(503),
                                                     '{}', '{}') r),
  false,
  'a sealed rename by case alone applies, under the same version and alias list');
select throws_ok(
  $$ select public.merge_parts_sealed(pg_temp.pid('30'), pg_temp.pid('31'), null, null,
                                      1, pg_temp.sealed(501), pg_temp.bidx(501), array[pg_temp.bidx(501)],
                                      pg_temp.sealed(505), array[pg_temp.bidx(506)], null, pg_temp.sealed(507),
                                      array['Plain Kale'], 'Plain Juniper') $$,
  '40001', 'stale_name',
  'the stale merge form is refused: the survivor is no longer the name the vault sealed');
reset role;
select ok(
  exists (select 1 from public.parts where id = pg_temp.pid('31'))
  and (select part_id = pg_temp.pid('31') and name = 'Plain Kale' and name_enc is null
         from public.entry_parts where entry_id = 'c1145a00-0000-0000-0000-000000000e02' and part_id = pg_temp.pid('31')),
  'and the refused merge moved nothing');
select pg_temp.as_user();
select is(
  public.merge_parts_sealed(pg_temp.pid('30'), pg_temp.pid('31'), null, null,
                            1, pg_temp.sealed(502), pg_temp.bidx(501), array[pg_temp.bidx(501)],
                            pg_temp.sealed(505), array[pg_temp.bidx(506)], null, pg_temp.sealed(508),
                            array['Plain Kale'], 'plain juniper'),
  pg_temp.pid('30'),
  'the form prepared from the current spelling applies');
reset role;
select ok(
  (select name = 'plain juniper' and name_enc = pg_temp.sealed(502) and name_aliases = array['Plain Kale']
     from public.parts where id = pg_temp.pid('30'))
  and (select part_id = pg_temp.pid('30') and name = 'plain juniper' and name_enc = pg_temp.sealed(508) and key_version = 1
         from public.entry_parts where entry_id = 'c1145a00-0000-0000-0000-000000000e02' and name = 'plain juniper'),
  'and the part and its moved mentions carry the ciphertext of the spelling they hold');

-- ---- confirm_part_suggestion_sealed -----------------------------------------------------------
insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('c1145a00-0000-0000-0000-0000000000b1', 'c1145a00-0000-0000-0000-0000000000ff', 'journal_export', 1, 'test-1');
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, role_category, description, evidence, confidence)
values
  ('c1145a00-0000-0000-0000-0000000000c1', 'c1145a00-0000-0000-0000-0000000000ff', 'c1145a00-0000-0000-0000-0000000000b1',
   'journal_export', 'Plain Iris', public.canonicalize_part_name('Plain Iris'), 'MANAGER', 'An iris text.',
   '[{"entry_id":"c1145a00-0000-0000-0000-000000000e02","quote":null}]', 0.8),
  ('c1145a00-0000-0000-0000-0000000000c2', 'c1145a00-0000-0000-0000-0000000000ff', 'c1145a00-0000-0000-0000-0000000000b1',
   'journal_export', 'Plain Jasmine', public.canonicalize_part_name('Plain Jasmine'), 'MANAGER', null,
   '[{"entry_id":"c1145a00-0000-0000-0000-000000000e02","quote":null}]', 0.8),
  ('c1145a00-0000-0000-0000-0000000000c3', 'c1145a00-0000-0000-0000-0000000000ff', 'c1145a00-0000-0000-0000-0000000000b1',
   'journal_export', 'Plain Kale', public.canonicalize_part_name('Plain Kale'), 'MANAGER', 'A kale text.',
   '[{"entry_id":"c1145a00-0000-0000-0000-000000000e02","quote":null}]', 0.8);

select pg_temp.as_user();
create temporary table _iris on commit drop as
  select public.confirm_part_suggestion_sealed('c1145a00-0000-0000-0000-0000000000c1', null,
           1, pg_temp.sealed(201), pg_temp.bidx(201), array[pg_temp.bidx(201)], pg_temp.sealed(202)) as part_id;
reset role;
select ok(
  (select p.name = 'Plain Iris' and p.name_enc = pg_temp.sealed(201) and p.name_bidx = pg_temp.bidx(201)
          and p.description = 'An iris text.' and p.description_enc = pg_temp.sealed(202) and p.key_version = 1
     from public.parts p join _iris i on i.part_id = p.id),
  'a sealed confirm creates the part with its sealed name, index and description');

-- The suggestion's name matches an existing part only by blind index: it lands on that part, and an
-- entry already linked to it is not linked twice.
insert into public.entry_parts (entry_id, part_id, user_id, name)
values ('c1145a00-0000-0000-0000-000000000e02', pg_temp.pid('04'), 'c1145a00-0000-0000-0000-0000000000ff', 'Plain Umber');
select pg_temp.as_user();
select is(
  public.confirm_part_suggestion_sealed('c1145a00-0000-0000-0000-0000000000c2', null,
    1, pg_temp.sealed(211), pg_temp.bidx(211), array[pg_temp.bidx(211), pg_temp.bidx(41)], null),
  pg_temp.pid('04'),
  'a sealed confirm lands on the part its name matches by blind index');
reset role;
select is(
  (select count(*)::int from public.entry_parts
    where part_id = pg_temp.pid('04') and entry_id = 'c1145a00-0000-0000-0000-000000000e02'),
  1, 'and does not link an entry already linked to it again');

-- goodparts-b7f: a part a sealed confirm creates stores the alias list sealed, so the vault can rename
-- or merge it at once. A confirm landing on an existing part leaves that part's list as it is.
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, role_category, description, evidence, confidence)
values
  ('c1145a00-0000-0000-0000-0000000000c4', 'c1145a00-0000-0000-0000-0000000000ff', 'c1145a00-0000-0000-0000-0000000000b1',
   'journal_export', 'Plain Lilac', public.canonicalize_part_name('Plain Lilac'), 'MANAGER', null,
   '[{"entry_id":"c1145a00-0000-0000-0000-000000000e02","quote":null}]', 0.8),
  ('c1145a00-0000-0000-0000-0000000000c5', 'c1145a00-0000-0000-0000-0000000000ff', 'c1145a00-0000-0000-0000-0000000000b1',
   'journal_export', 'Plain Wren', public.canonicalize_part_name('Plain Wren'), 'MANAGER', null,
   '[{"entry_id":"c1145a00-0000-0000-0000-000000000e02","quote":null}]', 0.8);
select pg_temp.part('06', 'Plain Wren');
select pg_temp.seal_part('06', 61);
select pg_temp.as_user();
create temporary table _lilac on commit drop as
  select public.confirm_part_suggestion_sealed(
           p_suggestion_id => 'c1145a00-0000-0000-0000-0000000000c4', p_name => null, p_key_version => 1,
           p_name_enc => pg_temp.sealed(221), p_name_bidx => pg_temp.bidx(221), p_name_bidxs => array[pg_temp.bidx(221)],
           p_description_enc => null, p_name_aliases_enc => pg_temp.sealed(222)) as part_id;
select public.confirm_part_suggestion_sealed(
         p_suggestion_id => 'c1145a00-0000-0000-0000-0000000000c5', p_name => null, p_key_version => 1,
         p_name_enc => pg_temp.sealed(231), p_name_bidx => pg_temp.bidx(231), p_name_bidxs => array[pg_temp.bidx(231)],
         p_description_enc => null, p_name_aliases_enc => pg_temp.sealed(232));
reset role;
select ok(
  (select p.name_aliases_enc = pg_temp.sealed(222) and p.key_version = 1
     from public.parts p join _lilac l on l.part_id = p.id),
  'a part a sealed confirm creates stores its sealed alias list');
select is(
  (select name_aliases_enc from public.parts where id = pg_temp.pid('06')),
  pg_temp.sealed(62),
  'a confirm landing on an existing part leaves its sealed alias list as it is');
select ok(
  (select p.name_aliases_enc is null from public.parts p join _iris i on i.part_id = p.id),
  'a confirm without the list (the vault before goodparts-b7f) stores none, as before');
select is(to_regprocedure('public.confirm_part_suggestion_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea)'), null,
  'the seven-argument signature is gone, so no caller binds a stale overload');

select pg_temp.as_user();
select throws_ok(
  $$ select public.confirm_part_suggestion_sealed('c1145a00-0000-0000-0000-0000000000c3', null,
       1, pg_temp.sealed(221), pg_temp.bidx(221), array[pg_temp.bidx(221)], null) $$,
  '22023', 'sealed_form_incomplete',
  'a sealed confirm of a suggestion with a description, without its sealed copy, is refused');
select throws_ok(
  $$ select public.confirm_part_suggestion_sealed('c1145a00-0000-0000-0000-0000000000c3', 'Plain Hyssop',
       1, pg_temp.sealed(221), pg_temp.bidx(221), array[pg_temp.bidx(221)], pg_temp.sealed(222)) $$,
  '40001', 'stale_key_version',
  'a sealed confirm onto a part on another key version is refused');
reset role;

-- ---- grants -------------------------------------------------------------------------------------
select ok(
  has_function_privilege('authenticated',
    'public.rename_part_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],text[])', 'execute')
  and has_function_privilege('authenticated',
    'public.merge_parts_sealed(uuid,uuid,text,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,bytea,text[],text)', 'execute')
  and has_function_privilege('authenticated',
    'public.confirm_part_suggestion_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea)', 'execute'),
  'the signed-in user can call the sealed forms');
select ok(
  not has_function_privilege('anon',
    'public.rename_part_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],text[])', 'execute')
  and not has_function_privilege('anon',
    'public.merge_parts_sealed(uuid,uuid,text,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,bytea,text[],text)', 'execute')
  and not has_function_privilege('anon',
    'public.confirm_part_suggestion_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea)', 'execute'),
  'anon cannot');
select ok(
  not has_function_privilege('service_role',
    'public.rename_part_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],text[])', 'execute')
  and not has_function_privilege('service_role',
    'public.merge_parts_sealed(uuid,uuid,text,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,bytea,text[],text)', 'execute')
  and not has_function_privilege('service_role',
    'public.confirm_part_suggestion_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea)', 'execute'),
  'service_role cannot either: the default EXECUTE is revoked, as on the twins (GOO-1134, GOO-1152)');

select * from finish();
rollback;
