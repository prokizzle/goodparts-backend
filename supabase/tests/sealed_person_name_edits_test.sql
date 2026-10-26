-- The person name edits take sealed forms from the vault (GOO-1145 PR4b, decision 031 step 10).
-- rename_person_sealed and merge_persons_sealed write the plaintext from the plaintext inputs, as
-- their plaintext twins do, and store the sealed name, aliases, blind indexes, summary and the
-- mentions' name the vault sends in the same statement, under the rows' own key version. The twins
-- call them with no sealed forms and behave as before. A rename logs the applied person event
-- GOO-1156 added, on both paths.
--
-- The sealed bytes are only shaped like a field (format 1, a key version), and the blind indexes
-- are 16 arbitrary bytes. Synthetic names only.
begin;
select plan(44);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1145b00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.bidx(tag int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(tag), 4, '0') || repeat('cd', 14), 'hex')
$$;
create function pg_temp.pid(id_tail text) returns uuid language sql immutable as $$
  select ('c1145b00-0000-0000-0000-0000000000' || id_tail)::uuid
$$;
create function pg_temp.eid(id_tail text) returns uuid language sql immutable as $$
  select ('c1145b00-0000-0000-0000-000000000e' || id_tail)::uuid
$$;
create function pg_temp.person(id_tail text, name text, kind public.mention_kind default 'person') returns void
language sql as $$
  insert into public.persons (id, user_id, name, canonical_name, kind, frequency)
  values (pg_temp.pid(id_tail), 'c1145b00-0000-0000-0000-0000000000ff', name,
          public.canonicalize_part_name(name), kind, 1)
$$;
-- A person as the sealer leaves them: name, aliases and both indexes sealed under a version.
create function pg_temp.seal_person(id_tail text, tag int, version int default 1) returns void language sql as $$
  update public.persons
     set name_enc = pg_temp.sealed(tag, version), name_bidx = pg_temp.bidx(tag),
         name_aliases_enc = pg_temp.sealed(tag + 1, version), alias_bidx = '{}', key_version = version
   where id = pg_temp.pid(id_tail)
$$;
-- A mention of a person, its name sealed under a version when one is given.
create function pg_temp.mention(entry_tail text, id_tail text, version int default null) returns void
language sql as $$
  insert into public.entry_persons (entry_id, person_id, user_id, name, name_enc, key_version)
  select pg_temp.eid(entry_tail), p.id, p.user_id, p.name,
         case when version is not null then pg_temp.sealed(70, version) end, version
    from public.persons p where p.id = pg_temp.pid(id_tail)
$$;
create function pg_temp.as_user() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1145b00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}', true)
$$;

insert into public.entries (id, user_id, status, transcript)
select pg_temp.eid(t), 'c1145b00-0000-0000-0000-0000000000ff', 'enriched', 'a take'
  from unnest(array['01', '02', '03', '04', '05']) t;

select pg_temp.person('01', 'Plain Ansel');
select pg_temp.mention('01', '01');
select pg_temp.person('02', 'Plain Brisk');
select pg_temp.seal_person('02', 21);
select pg_temp.person('03', 'Plain Corvin');
select pg_temp.seal_person('03', 31);
select pg_temp.person('04', 'Plain Dace');
select pg_temp.seal_person('04', 41);
select pg_temp.person('05', 'Plain Ember');
select pg_temp.seal_person('05', 51);
select pg_temp.person('06', 'Plain Fennick', 'pet');
select pg_temp.seal_person('06', 61);
select pg_temp.person('07', 'Plain Garnet');
select pg_temp.mention('02', '07', 2);

-- ---- rename_person_sealed -------------------------------------------------------------------
select pg_temp.as_user();
select is(
  (select r.canonical_name || '/' || r.collision::text
     from public.rename_person_sealed(pg_temp.pid('01'), 'Plain Ansel Two', 1, pg_temp.sealed(11), pg_temp.bidx(11),
                                      array[pg_temp.bidx(11)], pg_temp.sealed(12), array[pg_temp.bidx(12)],
                                      pg_temp.sealed(13), array['Plain Ansel']) r),
  'plain_ansel_two/false',
  'a sealed rename of an unsealed person applies');
reset role;
select ok(
  (select name = 'Plain Ansel Two' and canonical_name = 'plain_ansel_two' and name_aliases = array['Plain Ansel']
          and name_enc = pg_temp.sealed(11) and name_bidx = pg_temp.bidx(11)
          and name_aliases_enc = pg_temp.sealed(12) and alias_bidx = array[pg_temp.bidx(12)] and key_version = 1
     from public.persons where id = pg_temp.pid('01')),
  'SQL writes the plaintext from the plaintext name; the sealed forms are stored as sent, under the version sent');
select ok(
  (select name = 'Plain Ansel Two' and name_enc = pg_temp.sealed(13) and key_version = 1
     from public.entry_persons where person_id = pg_temp.pid('01')),
  'the mentions take the new name and its sealed copy in the same statement');
select is(
  (select row(old_name, old_name_enc, old_key_version, applied_sync)::text
     from private.name_events where entity_kind = 'person' and entity_id = pg_temp.pid('01')),
  row('Plain Ansel', null::bytea, null::int, false)::text,
  'the rename logs the person event for the worker, with the old plaintext name when there was no sealed one');

select pg_temp.as_user();
select public.rename_person_sealed(pg_temp.pid('02'), 'Plain Brisk Two', 1, pg_temp.sealed(23), pg_temp.bidx(23),
                                   array[pg_temp.bidx(23)], pg_temp.sealed(24), array[pg_temp.bidx(21)],
                                   pg_temp.sealed(25), array['Plain Brisk']);
reset role;
select ok(
  (select name_enc = pg_temp.sealed(23) and name_bidx = pg_temp.bidx(23) and name_aliases_enc = pg_temp.sealed(24)
          and alias_bidx = array[pg_temp.bidx(21)] and key_version = 1
     from public.persons where id = pg_temp.pid('02')),
  'a sealed rename of a sealed person replaces its sealed forms: the seal guard keeps what the statement wrote');
select is(
  (select row(old_name, old_name_enc, old_key_version)::text
     from private.name_events where entity_kind = 'person' and entity_id = pg_temp.pid('02')),
  row(null::text, pg_temp.sealed(21), 1)::text,
  'the event holds the old name''s sealed copy alone, as GOO-1156''s plaintext path does');

select pg_temp.as_user();
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('03'), 'Plain Corvin Two', 2, pg_temp.sealed(32, 2),
                                        pg_temp.bidx(32), array[pg_temp.bidx(32)], pg_temp.sealed(33, 2), '{}',
                                        pg_temp.sealed(34, 2), '{}') $$,
  '40001', 'stale_key_version',
  'forms sealed under another version than the person''s are refused: the vault reloads and retries');
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('07'), 'Plain Garnet Two', 1, pg_temp.sealed(72),
                                        pg_temp.bidx(72), array[pg_temp.bidx(72)], pg_temp.sealed(73), '{}',
                                        pg_temp.sealed(74), '{}') $$,
  '40001', 'stale_key_version',
  'so are forms for a person with a mention under another version');
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('03'), 'Plain Corvin Two', 1, null, pg_temp.bidx(32),
                                        array[pg_temp.bidx(32)], pg_temp.sealed(33), '{}', pg_temp.sealed(34), '{}') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed rename without its sealed name is refused');
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('03'), 'Plain Corvin Two', 1, pg_temp.sealed(32),
                                        pg_temp.bidx(32), array[pg_temp.bidx(32)], null, '{}', pg_temp.sealed(34), '{}') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed rename without its sealed aliases is refused');
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('03'), 'Plain Corvin Two', 1, pg_temp.sealed(32),
                                        pg_temp.bidx(32), array[pg_temp.bidx(32)], pg_temp.sealed(33), '{}', null, '{}') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed rename without the mentions'' sealed name is refused');
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('03'), 'Plain Corvin Two', 1, pg_temp.sealed(32),
                                        pg_temp.bidx(32), array[pg_temp.bidx(32)], pg_temp.sealed(33), '{}',
                                        pg_temp.sealed(34), null) $$,
  '22023', 'sealed_form_incomplete',
  'a sealed rename without the alias list it sealed is refused');
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('03'), 'Plain Corvin Two', 1, pg_temp.sealed(32),
                                        pg_temp.bidx(32), array[pg_temp.bidx(32)], pg_temp.sealed(33), '{}',
                                        pg_temp.sealed(34), '{Plain Other}') $$,
  '40001', 'stale_aliases',
  'aliases sealed from another list than the one written are refused, and the rename rolled back');
select throws_ok(
  $$ select public.rename_person_sealed(pg_temp.pid('03'), 'Plain Corvin Two', null, pg_temp.sealed(32),
                                        null, null, null, null, null, null) $$,
  '22023', 'sealed_form_incomplete',
  'a sealed value without a key version is refused');
reset role;
select ok(
  (select name = 'Plain Corvin' and name_enc = pg_temp.sealed(31) from public.persons where id = pg_temp.pid('03'))
  and not exists (select 1 from private.name_events where entity_id in (pg_temp.pid('03'), pg_temp.pid('07'))),
  'a refused rename changes nothing and logs nothing');

-- Another person of the same kind holds the new name's index under some live version: a merge.
select pg_temp.as_user();
select is(
  (select row(r.collision, r.collision_person_id)::text
     from public.rename_person_sealed(pg_temp.pid('05'), 'Plain Hollis', 1, pg_temp.sealed(52), pg_temp.bidx(52),
                                      array[pg_temp.bidx(52), pg_temp.bidx(41)], pg_temp.sealed(53), '{}',
                                      pg_temp.sealed(54), '{}') r),
  row(true, pg_temp.pid('04'))::text,
  'a collision is found by blind index as well as by canonical name');
reset role;
select is((select name from public.persons where id = pg_temp.pid('05')), 'Plain Ember',
  'and the colliding rename is not applied');

-- A pet holding that index is no collision: names are scoped by kind.
select pg_temp.as_user();
select is(
  (select r.collision
     from public.rename_person_sealed(pg_temp.pid('05'), 'Plain Ivo', 1, pg_temp.sealed(55), pg_temp.bidx(55),
                                      array[pg_temp.bidx(55), pg_temp.bidx(61)], pg_temp.sealed(56), '{}',
                                      pg_temp.sealed(57), array['Plain Ember']) r),
  false,
  'an index held by a person of another kind is no collision');

-- The plaintext twin sends no sealed forms: the seal guard drops the stale copies, as before.
select is(
  (select r.collision from public.rename_person(pg_temp.pid('04'), 'Plain Dace Renamed') r), false,
  'rename_person still renames from plaintext alone');
reset role;
select ok(
  (select name = 'Plain Dace Renamed' and name_enc is null and name_bidx is null and name_aliases_enc is null
          and key_version is null
     from public.persons where id = pg_temp.pid('04')),
  'and leaves the stale sealed copies to the seal guard');
select is(
  (select old_name_enc from private.name_events where entity_kind = 'person' and entity_id = pg_temp.pid('04')),
  pg_temp.sealed(41),
  'and still logs the applied person event');

-- ---- merge_persons_sealed -----------------------------------------------------------------------
select pg_temp.person('10', 'Plain Juniper');
select pg_temp.seal_person('10', 81);
update public.persons set summary = 'an old summary', summary_enc = null where id = pg_temp.pid('10');
select pg_temp.person('11', 'Plain Kestrel');
select pg_temp.mention('03', '11');
select pg_temp.person('12', 'Plain Linden');
select pg_temp.seal_person('12', 91);
select pg_temp.person('13', 'Plain Marrow');
select pg_temp.seal_person('13', 93, 2);
select pg_temp.person('14', 'Plain Nettle');
select pg_temp.mention('04', '14', 2);

select pg_temp.as_user();
select is(
  public.merge_persons_sealed(pg_temp.pid('10'), pg_temp.pid('11'), 'a new summary', 1, pg_temp.sealed(86),
                              array[pg_temp.bidx(83)], pg_temp.sealed(84), pg_temp.sealed(85),
                              array['Plain Kestrel'], 'Plain Juniper'),
  pg_temp.pid('10'),
  'a sealed merge applies');
reset role;
select ok(
  (select name_aliases = array['Plain Kestrel'] and name_aliases_enc = pg_temp.sealed(86)
          and alias_bidx = array[pg_temp.bidx(83)] and name_enc = pg_temp.sealed(81) and key_version = 1
     from public.persons where id = pg_temp.pid('10')),
  'SQL merges the plaintext aliases; the sealed alias list and indexes are stored as sent, the name kept');
select ok(
  (select summary = 'a new summary' and summary_enc = pg_temp.sealed(84)
     from public.persons where id = pg_temp.pid('10')),
  'the given summary is stored with its sealed copy');
select ok(
  (select person_id = pg_temp.pid('10') and name = 'Plain Juniper' and name_enc = pg_temp.sealed(85) and key_version = 1
     from public.entry_persons where entry_id = pg_temp.eid('03')),
  'the moved mentions take the survivor''s name and its sealed copy in the same statement');

select pg_temp.as_user();
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('12'), pg_temp.pid('13'), null, 1, pg_temp.sealed(92),
                                        '{}', null, pg_temp.sealed(95), '{}', 'Plain Linden') $$,
  '40001', 'stale_key_version',
  'a secondary under another version is refused');
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('12'), pg_temp.pid('14'), null, 1, pg_temp.sealed(92),
                                        '{}', null, pg_temp.sealed(95), '{}', 'Plain Linden') $$,
  '40001', 'stale_key_version',
  'so is a secondary with a mention under another version');
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('12'), pg_temp.pid('14'), 'a summary', 1, pg_temp.sealed(92),
                                        '{}', null, pg_temp.sealed(95), '{}', 'Plain Linden') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed merge with a given summary but no sealed summary is refused');
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('12'), pg_temp.pid('14'), null, 1, null,
                                        '{}', null, pg_temp.sealed(95), '{}', 'Plain Linden') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed merge without its sealed aliases is refused');
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('12'), pg_temp.pid('14'), null, 1, pg_temp.sealed(92),
                                        '{}', null, pg_temp.sealed(95), null, 'Plain Linden') $$,
  '22023', 'sealed_form_incomplete',
  'a sealed merge without the alias list it sealed is refused');
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('12'), pg_temp.pid('14'), null, 1, pg_temp.sealed(92),
                                        '{}', null, pg_temp.sealed(95), '{}', null) $$,
  '22023', 'sealed_form_incomplete',
  'a sealed merge without the survivor name it sealed is refused');
reset role;
select pg_temp.person('17', 'Plain Quill');
select pg_temp.as_user();
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('12'), pg_temp.pid('17'), null, 1, pg_temp.sealed(92),
                                        '{}', null, pg_temp.sealed(95), '{Plain Nothing}', 'Plain Linden') $$,
  '40001', 'stale_aliases',
  'a merge whose sealed aliases are not the list written is refused, and rolled back');
reset role;
select is((select count(*)::int from public.persons where id in (pg_temp.pid('13'), pg_temp.pid('14'), pg_temp.pid('17'))), 3,
  'a refused merge changes nothing');

-- An unsealed survivor takes the form's key version with its first sealed values.
select pg_temp.person('15', 'Plain Osier');
select pg_temp.person('16', 'Plain Pippin');
select pg_temp.as_user();
select public.merge_persons_sealed(pg_temp.pid('15'), pg_temp.pid('16'), null, 1, pg_temp.sealed(96),
                                   array[pg_temp.bidx(97)], null, pg_temp.sealed(98), array['Plain Pippin'],
                                   'Plain Osier');
reset role;
select ok(
  (select name_aliases_enc = pg_temp.sealed(96) and alias_bidx = array[pg_temp.bidx(97)] and key_version = 1
     from public.persons where id = pg_temp.pid('15')),
  'a sealed merge onto an unsealed survivor stores its forms under the version sent');

-- The plaintext twin sends no sealed forms: the seal guard drops the stale alias copies, as before.
select pg_temp.as_user();
select public.merge_persons(pg_temp.pid('12'), pg_temp.pid('14'));
reset role;
select ok(
  (select name_aliases = array['Plain Nettle'] and name_aliases_enc is null and alias_bidx is null
          and name_enc = pg_temp.sealed(91) and key_version = 1
     from public.persons where id = pg_temp.pid('12')),
  'merge_persons still merges from plaintext alone, and leaves the stale alias copies to the seal guard');

-- A merge that adds a second spelling of an alias (the persons merge keeps distinct spellings; the
-- canonical set, and so the alias index, is unchanged) keeps the index the caller supplied beside the
-- fresh ciphertext: the RPC sets app.sealed_write around the write.
select pg_temp.person('20', 'Plain Osprey');
update public.persons set name_enc = pg_temp.sealed(401), name_bidx = pg_temp.bidx(401),
       name_aliases = array['Plain Quail'], name_aliases_enc = pg_temp.sealed(402), alias_bidx = array[pg_temp.bidx(403)],
       key_version = 1
 where id = pg_temp.pid('20');
select pg_temp.person('21', 'plain quail');
select pg_temp.as_user();
select is(
  public.merge_persons_sealed(pg_temp.pid('20'), pg_temp.pid('21'), null, 1, pg_temp.sealed(404),
                              array[pg_temp.bidx(403)], null, pg_temp.sealed(405), array['Plain Quail', 'plain quail'],
                              'Plain Osprey'),
  pg_temp.pid('20'),
  'a sealed merge that adds a spelling of an alias applies');
reset role;
select ok(
  (select name_aliases = array['plain quail', 'Plain Quail'] and name_aliases_enc = pg_temp.sealed(404)
          and alias_bidx = array[pg_temp.bidx(403)] and key_version = 1
     from public.persons where id = pg_temp.pid('20')),
  'the alias list changed under the same canonical set and keeps the alias index the merge supplied');

-- The survivor is renamed by case alone between the vault's read and the merge's lock (review of
-- #1136): the key version and the alias list are unchanged, so only the survivor name the vault
-- sealed for the moved mentions tells the form is stale. The merge would otherwise write the
-- current spelling beside ciphertext of the old one.
select pg_temp.person('30', 'Plain Rook');
select pg_temp.seal_person('30', 501);
select pg_temp.person('31', 'Plain Sable');
select pg_temp.mention('05', '31');
select pg_temp.as_user();
-- The vault prepared the merge form from 'Plain Rook'; then a sealed rename changed its case.
select is(
  (select r.collision from public.rename_person_sealed(pg_temp.pid('30'), 'plain rook', 1, pg_temp.sealed(502),
                                                       pg_temp.bidx(501), array[pg_temp.bidx(501)], pg_temp.sealed(503),
                                                       '{}', pg_temp.sealed(504), '{}') r),
  false,
  'a sealed rename by case alone applies, under the same version and alias list');
select throws_ok(
  $$ select public.merge_persons_sealed(pg_temp.pid('30'), pg_temp.pid('31'), null, 1, pg_temp.sealed(505),
                                        array[pg_temp.bidx(506)], null, pg_temp.sealed(507), array['Plain Sable'],
                                        'Plain Rook') $$,
  '40001', 'stale_name',
  'the stale merge form is refused: the survivor is no longer the name its mentions'' copy was sealed from');
reset role;
select ok(
  exists (select 1 from public.persons where id = pg_temp.pid('31'))
  and (select person_id = pg_temp.pid('31') and name = 'Plain Sable' and name_enc is null
         from public.entry_persons where entry_id = pg_temp.eid('05')),
  'and the refused merge moved nothing');
select pg_temp.as_user();
select public.merge_persons_sealed(pg_temp.pid('30'), pg_temp.pid('31'), null, 1, pg_temp.sealed(505),
                                   array[pg_temp.bidx(506)], null, pg_temp.sealed(508), array['Plain Sable'],
                                   'plain rook');
reset role;
select ok(
  (select name = 'plain rook' and name_enc = pg_temp.sealed(502) from public.persons where id = pg_temp.pid('30'))
  and (select person_id = pg_temp.pid('30') and name = 'plain rook' and name_enc = pg_temp.sealed(508) and key_version = 1
         from public.entry_persons where entry_id = pg_temp.eid('05')),
  'the form prepared from the current spelling applies, and the moved mentions carry its ciphertext');

-- ---- grants -----------------------------------------------------------------------------------
select ok(
  has_function_privilege('authenticated',
    'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])', 'execute')
  and has_function_privilege('authenticated',
    'public.merge_persons_sealed(uuid, uuid, text, integer, bytea, bytea[], bytea, bytea, text[], text)', 'execute'),
  'the sealed forms are granted to authenticated');
select ok(
  not has_function_privilege('anon',
    'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])', 'execute')
  and not has_function_privilege('anon',
    'public.merge_persons_sealed(uuid, uuid, text, integer, bytea, bytea[], bytea, bytea, text[], text)', 'execute')
  and not has_function_privilege('anon', 'public.rename_person(uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.merge_persons(uuid, uuid, text)', 'execute'),
  'and to no anonymous caller, nor are the twins');

-- Supabase's default EXECUTE for service_role is revoked on every new definer, as GOO-1134 and
-- GOO-1152 took it from the plaintext twins (review of #1135).
select ok(
  not has_function_privilege('service_role', 'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])', 'execute')
  and not has_function_privilege('service_role', 'public.merge_persons_sealed(uuid, uuid, text, integer, bytea, bytea[], bytea, bytea, text[], text)', 'execute'),
  'service_role cannot execute the sealed person edits');

select * from finish();
rollback;
