-- GOO-1026: decision 031 step 5, the expand migration (…_encryption_expand.sql).
--
-- What expand promises, and what this file holds it to:
--   1. Storage. Every sealed sibling `<col>_enc` is a nullable bytea with no default, every
--      table that holds one has one nullable integer key_version, parts and persons carry
--      name_bidx (bytea) and alias_bidx (bytea[]), part_suggestions carries name_bidx.
--   2. CHECKs. A sealed value is format byte 1, at least 31 bytes (header 15 + tag 16), and its
--      header version equals the row's key_version, which must be present. No upper bound.
--      key_version is 1..65535. A blind index is 16 bytes; every alias index element is 16 bytes;
--      a blind index needs key_version, except an empty alias index. Every _enc CHECK has one body.
--   3. Uniqueness and lookup. (user_id, name_bidx) is unique on parts; persons adds kind, as
--      its canonical_name uniqueness does. alias_bidx has a GIN index on both.
--   4. The seal guard (private.seal_guard, trigger zz_seal_guard, last BEFORE trigger):
--      A. a plaintext edit that leaves its sealed sibling unchanged nulls that sibling;
--      B. a re-own (user_id change) nulls every sealed value, blind index and key_version;
--      C. a key_version change that leaves a sealed value unchanged raises (an empty alias index
--         is exempt: it is the same under every version, and it does not keep key_version alive);
--      a status-only update touches nothing. Its trigger arguments are held to the storage set.
--   5. parts_preserve_user_corrections keeps the sealed siblings with the plaintext it keeps,
--      and the RPC bypass still lets an authoritative writer (the sealer) fill them; across a
--      key_version change it drops them instead, so a worker write at a new version is accepted.
--   6. seal_backfill exists, no client role can touch it, the retention purges cover it, and
--      nothing enqueues on it: no function names it, no trigger passes it, and the writes in this
--      file leave it empty (no producer until steps 6/8).
--   7. entries_letter_shape accepts a sealed-only addressee and still refuses none.
--   8. export_account_data's output carries no sealed, blind-index or key_version key, in any
--      table or merge snapshot, and still strips the vector keys; a snapshot that is not an object
--      is exported as stored.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(118);

-- A sealed value as field.ts lays it out: format | version u16 BE | nonce[12] | body | tag[16].
create function pg_temp.blob(p_version int, p_body int default 4, p_format int default 1)
returns bytea language sql immutable as $$
  select decode(lpad(to_hex(p_format), 2, '0') || lpad(to_hex(p_version), 4, '0')
                || repeat('ab', 12 + p_body + 16), 'hex')
$$;

-- A 16-byte blind index.
create function pg_temp.bidx(p_seed int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(p_seed), 32, '0'), 'hex')
$$;

-- ---- 1. Storage -------------------------------------------------------------------------------

create temporary table _expected (tbl text, col text, typ text) on commit drop;
insert into _expected
select t.tbl, c || '_enc', 'bytea'
  from (values
    ('entries', array['transcript', 'cleaned_transcript', 'summary', 'title', 'reflection', 'themes',
                      'mood_primary', 'mood_score', 'letter_addressee_name', 'embedding_1024']),
    ('entry_parts', array['name', 'quote', 'sentiment']),
    ('entry_persons', array['name', 'context', 'triggered_parts']),
    ('parts', array['name', 'name_aliases', 'description', 'summary', 'triggers', 'beliefs', 'embedding_1024']),
    ('persons', array['name', 'name_aliases', 'relationship', 'summary', 'valence', 'embedding_1024']),
    ('insights', array['title', 'body', 'detail_body']),
    ('memory', array['summary', 'key_insights', 'active_parts', 'recurring_themes', 'trigger_patterns',
                     'growth_areas']),
    ('forecasts', array['mood_trajectory', 'predicted_mood', 'risk_factors', 'protective_factors']),
    ('prompts', array['text', 'payload']),
    ('part_suggestions', array['name', 'description', 'triggers', 'beliefs', 'evidence']),
    ('part_relationships', array['evidence']),
    ('part_visits', array['label', 'note']),
    ('part_merge_history', array['snapshot'])) t(tbl, cols),
  unnest(t.cols) c;
insert into _expected
select tbl, 'key_version', 'integer' from (select distinct tbl from _expected) d;
insert into _expected values
  ('parts', 'name_bidx', 'bytea'), ('parts', 'alias_bidx', 'bytea[]'),
  ('persons', 'name_bidx', 'bytea'), ('persons', 'alias_bidx', 'bytea[]'),
  ('part_suggestions', 'name_bidx', 'bytea');

select is((select count(*)::int from _expected), 71, 'the expected set is 53 sealed columns, 13 key_versions, 5 blind indexes');

select set_eq(
  $$ select table_name::text, column_name::text from information_schema.columns
      where table_schema = 'public'
        and (column_name ~ '(_enc|_bidx)$' or column_name = 'key_version') $$,
  -- GOO-1031: person_delete_fences.key_version names the version of a blind-index fence; the
  -- table holds no sealed value, so it has no seal guard and is not in _expected.
  $$ select tbl, col from _expected union all select 'person_delete_fences', 'key_version' $$,
  'exactly the expected sealed, blind-index and key_version columns exist in public');

select is_empty(
  $$ select e.tbl, e.col from _expected e
       join information_schema.columns c
         on c.table_schema = 'public' and c.table_name = e.tbl and c.column_name = e.col
      where c.is_nullable <> 'YES' or c.column_default is not null
         or (select format_type(a.atttypid, a.atttypmod) from pg_attribute a
              where a.attrelid = ('public.' || e.tbl)::regclass and a.attname = e.col) <> e.typ $$,
  'every new column has its type, is nullable and has no default');

-- ---- 2. CHECKs --------------------------------------------------------------------------------

select set_eq(
  $$ select conrelid::regclass::text, conname::text from pg_constraint
      where connamespace = 'public'::regnamespace and contype = 'c'
        and conname ~ '(_enc_sealed|_key_version_range|_name_bidx_length|_alias_bidx_length)$' $$,
  $$ select tbl, tbl || '_' || col || '_sealed' from _expected where col like '%\_enc'
     union all select distinct tbl, tbl || '_key_version_range' from _expected
     union all select tbl, tbl || '_name_bidx_length' from _expected where col = 'name_bidx'
     union all select tbl, tbl || '_alias_bidx_length' from _expected where col = 'alias_bidx'
     union all select 'person_delete_fences', 'person_delete_fences_key_version_range' $$,
  'one CHECK per sealed column, per key_version, per blind index');

select is_empty(
  $$ select conname from pg_constraint
      where connamespace = 'public'::regnamespace and contype = 'c' and not convalidated
        and conname ~ '(_enc_sealed|_key_version_range|_name_bidx_length|_alias_bidx_length)$' $$,
  'every new CHECK is validated');

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1026000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true),
  ('c1026000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);

insert into public.entries (id, user_id, transcript, status)
values ('c1026000-0000-0000-0000-000000000e01', 'c1026000-0000-0000-0000-0000000000a1', 'a synthetic take', 'enriched');

select lives_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(1), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  'a well-formed sealed value with its matching key_version is accepted');
select lives_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(1, 0), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  'the 31-byte minimum (empty plaintext) is accepted');
select lives_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(1, 400000), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  'a 400 KB sealed transcript is accepted: no upper bound');
select lives_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(65535), key_version = 65535
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  'the highest key version is accepted');
select throws_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(1, 4, 2), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  '23514', null, 'a wrong format byte is refused');
select throws_ok(
  $$ update public.entries set transcript_enc = decode('010001' || repeat('ab', 27), 'hex'), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  '23514', null, 'a 30-byte value is refused');
select throws_ok(
  $$ update public.entries set transcript_enc = '\x'::bytea, key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  '23514', null, 'an empty value is refused as a CHECK violation, not a get_byte error');
select throws_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(2), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  '23514', null, 'a header version that differs from key_version is refused');
select throws_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(1), key_version = null
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  '23514', null, 'a sealed value without key_version is refused');
-- Rule D on INSERT: an unsealed row cannot arrive versioned.
select lives_ok(
  $$ insert into public.entries (id, user_id, transcript, key_version)
     values ('c1026000-0000-0000-0000-000000000e71', 'c1026000-0000-0000-0000-0000000000a1', 'x', 1) $$,
  'an unsealed INSERT naming a key_version is accepted');
select is(
  (select key_version from public.entries where id = 'c1026000-0000-0000-0000-000000000e71'),
  null::integer, 'an unsealed INSERT is stored with key_version null (rule D)');
select lives_ok(
  $$ update public.entries set key_version = 2 where id = 'c1026000-0000-0000-0000-000000000e71' $$,
  'an UPDATE that only names a key_version on an unsealed row is accepted');
select is(
  (select key_version from public.entries where id = 'c1026000-0000-0000-0000-000000000e71'),
  null::integer, 'an unsealed row keeps key_version null on UPDATE too (rule D)');
-- The range CHECK binds wherever a version persists, which is beside a sealed value.
select throws_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(0), key_version = 0
      where id = 'c1026000-0000-0000-0000-000000000e71' $$,
  '23514', 'new row for relation "entries" violates check constraint "entries_key_version_range"',
  'key_version 0 is refused');
-- A two-byte header cannot name 65536, so the sealed CHECK may report first; either is a 23514.
select throws_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(1), key_version = 65536
      where id = 'c1026000-0000-0000-0000-000000000e71' $$,
  '23514', null, 'key_version 65536 is refused');
select lives_ok(
  $$ insert into public.parts (id, user_id, name, canonical_name, alias_bidx, key_version)
     values ('c1026000-0000-0000-0000-000000000b71', 'c1026000-0000-0000-0000-0000000000a1',
             'Synthetic Empty Versioned', 'synthetic empty versioned', '{}', 1) $$,
  'an INSERT whose only sealed dependency is an empty alias index is accepted');
select is(
  (select key_version from public.parts where id = 'c1026000-0000-0000-0000-000000000b71'),
  null::integer, 'an empty alias index names no version on INSERT (rules C and D)');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, embedding_1024_enc, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'x', pg_temp.blob(3, 2048), 4) $$,
  '23514', null, 'an INSERT is held to the same CHECK (sealed embedding under the wrong version)');
select lives_ok(
  $$ insert into public.entries (user_id, transcript, embedding_1024_enc, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'x', pg_temp.blob(3, 2048), 3) $$,
  'a sealed embedding of any length >= 31 is accepted: no exact embedding length yet');

insert into public.parts (id, user_id, name, canonical_name)
values ('c1026000-0000-0000-0000-000000000b01', 'c1026000-0000-0000-0000-0000000000a1', 'Synthetic Guard', 'synthetic guard'),
       ('c1026000-0000-0000-0000-000000000b02', 'c1026000-0000-0000-0000-0000000000a1', 'Synthetic Keeper', 'synthetic keeper');

select lives_ok(
  $$ update public.parts set name_bidx = pg_temp.bidx(1), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b01' $$,
  'a 16-byte name_bidx is accepted');
select throws_ok(
  $$ update public.parts set name_bidx = decode(repeat('ab', 15), 'hex'), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b01' $$,
  '23514', null, 'a 15-byte name_bidx is refused');
select throws_ok(
  $$ update public.parts set name_bidx = decode(repeat('ab', 17), 'hex'), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b01' $$,
  '23514', null, 'a 17-byte name_bidx is refused');
-- alias_bidx is written only under the RPC bypass: outside it parts_preserve_user_corrections puts
-- the old value back (section 5).
select set_config('app.part_corrections', 'rpc', true);
select lives_ok(
  $$ update public.parts set alias_bidx = array[pg_temp.bidx(2), pg_temp.bidx(3)], key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b01' $$,
  'an alias index of 16-byte elements is accepted');
select lives_ok(
  $$ update public.parts set alias_bidx = '{}', key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b01' $$,
  'an empty alias index is accepted (no aliases)');
select throws_ok(
  $$ update public.parts set alias_bidx = array[pg_temp.bidx(2), decode(repeat('ab', 15), 'hex')], key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b01' $$,
  '23514', null, 'an alias index with a 15-byte element is refused');
select throws_ok(
  $$ update public.parts set alias_bidx = array[pg_temp.bidx(2), null], key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b01' $$,
  '23514', null, 'an alias index with a NULL element is refused');
select set_config('app.part_corrections', '', true);
select throws_ok(
  $$ insert into public.persons (user_id, name, canonical_name, alias_bidx, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Neighbour', 'synthetic neighbour',
             array[decode('ab', 'hex')], 1) $$,
  '23514', null, 'persons hold alias elements to 16 bytes too');
select throws_ok(
  $$ insert into public.part_suggestions (user_id, run_id, source_kind, name, canonical_name, evidence, confidence, name_bidx, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', gen_random_uuid(), 'journal_export', 'Synthetic', 'synthetic',
             '[{}]', 0.5, decode('ab', 'hex'), 1) $$,
  '23514', null, 'part_suggestions hold name_bidx to 16 bytes');

-- A blind index names the k_bidx version that produced it, through key_version, as a sealed value
-- does. An empty alias index holds no key material, so it needs none.
select throws_ok(
  $$ insert into public.parts (user_id, name, canonical_name, name_bidx)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Unversioned', 'synthetic unversioned', pg_temp.bidx(20)) $$,
  '23514', null, 'parts: a name_bidx without key_version is refused');
select throws_ok(
  $$ insert into public.persons (user_id, name, canonical_name, name_bidx)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Unversioned', 'synthetic unversioned', pg_temp.bidx(20)) $$,
  '23514', null, 'persons: a name_bidx without key_version is refused');
select throws_ok(
  $$ insert into public.part_suggestions (user_id, run_id, source_kind, name, canonical_name, evidence, confidence, name_bidx)
     values ('c1026000-0000-0000-0000-0000000000a1', gen_random_uuid(), 'journal_export', 'Synthetic', 'synthetic',
             '[{}]', 0.5, pg_temp.bidx(20)) $$,
  '23514', null, 'part_suggestions: a name_bidx without key_version is refused');
select throws_ok(
  $$ insert into public.parts (user_id, name, canonical_name, alias_bidx)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Unversioned Alias', 'synthetic unversioned alias', array[pg_temp.bidx(21)]) $$,
  '23514', null, 'parts: an alias index without key_version is refused');
select throws_ok(
  $$ insert into public.persons (user_id, name, canonical_name, alias_bidx)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Unversioned Alias', 'synthetic unversioned alias', array[pg_temp.bidx(21)]) $$,
  '23514', null, 'persons: an alias index without key_version is refused');
select lives_ok(
  $$ insert into public.parts (user_id, name, canonical_name, alias_bidx)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Empty', 'synthetic empty', '{}') $$,
  'an empty alias index needs no key_version: it holds no key material');

-- Every CHECK of a kind has one body. The behaviour above is exercised on entries.transcript_enc;
-- this holds the other 50 sealed columns to the same text, and the blind-index CHECKs to each other.
select is_empty(
  $$ select e.tbl, e.col
       from _expected e
       cross join (select pg_get_constraintdef(oid) as d from pg_constraint
                    where conrelid = 'public.entries'::regclass and conname = 'entries_transcript_enc_sealed') canon
       left join pg_constraint c
         on c.conrelid = ('public.' || e.tbl)::regclass and c.conname = e.tbl || '_' || e.col || '_sealed'
      where e.col like '%\_enc'
        and pg_get_constraintdef(c.oid) is distinct from replace(canon.d, 'transcript_enc', e.col) $$,
  'every _enc CHECK has the body of entries_transcript_enc_sealed, with its own column');
select is(
  (select count(distinct pg_get_constraintdef(oid))::int from pg_constraint
    where connamespace = 'public'::regnamespace and contype = 'c' and conname ~ '_name_bidx_length$'),
  1, 'the three name_bidx CHECKs share one body');
select is(
  (select count(distinct pg_get_constraintdef(oid))::int from pg_constraint
    where connamespace = 'public'::regnamespace and contype = 'c' and conname ~ '_alias_bidx_length$'),
  1, 'the two alias_bidx CHECKs share one body');

-- ---- 3. Uniqueness and lookup ------------------------------------------------------------------

select set_config('app.part_corrections', 'rpc', true);
update public.parts set name_bidx = pg_temp.bidx(1), alias_bidx = null, key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000b01';
select set_config('app.part_corrections', '', true);
select throws_ok(
  $$ update public.parts set name_bidx = pg_temp.bidx(1), key_version = 1
      where id = 'c1026000-0000-0000-0000-000000000b02' $$,
  '23505', null, 'two parts of one account cannot share a name_bidx');
insert into public.parts (user_id, name, canonical_name, name_bidx, key_version)
values ('c1026000-0000-0000-0000-0000000000b2', 'Synthetic Guard', 'synthetic guard', pg_temp.bidx(1), 1);
select pass('another account may hold the same name_bidx (indexes are per user anyway)');

insert into public.persons (id, user_id, name, canonical_name, kind, name_bidx, key_version)
values ('c1026000-0000-0000-0000-000000000c01', 'c1026000-0000-0000-0000-0000000000a1', 'Synthetic Sam', 'synthetic sam', 'person', pg_temp.bidx(9), 1);
select lives_ok(
  $$ insert into public.persons (user_id, name, canonical_name, kind, name_bidx, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Sam', 'synthetic sam', 'pet', pg_temp.bidx(9), 1) $$,
  'a person and a pet may share a name_bidx, as they share a canonical_name today');
select throws_ok(
  $$ insert into public.persons (user_id, name, canonical_name, kind, name_bidx, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'Synthetic Sam B', 'synthetic sam b', 'person', pg_temp.bidx(9), 1) $$,
  '23505', null, 'two persons of one kind cannot share a name_bidx');

select set_eq(
  $$ select c.relname::text from pg_index i
       join pg_class c on c.oid = i.indexrelid
       join pg_am am on am.oid = c.relam
      where am.amname = 'gin'
        and i.indrelid in ('public.parts'::regclass, 'public.persons'::regclass)
        and pg_get_indexdef(i.indexrelid) ~ '\(alias_bidx\)' $$,
  $$ values ('parts_alias_bidx_gin'), ('persons_alias_bidx_gin') $$,
  'parts and persons have a GIN index on alias_bidx');
select ok(
  (select i.indisunique and i.indisvalid from pg_index i where i.indexrelid = 'public.parts_user_name_bidx_key'::regclass)
  and (select i.indisunique and i.indisvalid from pg_index i where i.indexrelid = 'public.persons_user_name_bidx_kind_key'::regclass),
  'the unique blind-index indexes are unique and valid');

-- ---- 4. The seal guard -------------------------------------------------------------------------

select is_empty(
  $$ select r.relname from pg_class r
      where r.relnamespace = 'public'::regnamespace
        and r.relname in (select distinct tbl from _expected)
        and (select t.tgname from pg_trigger t
              where t.tgrelid = r.oid and not t.tgisinternal and (t.tgtype & 2) = 2  -- BEFORE
                -- GOO-1136's version floor runs after it and only raises: it never changes the
                -- row, so the guard still sees every change another trigger makes.
                and t.tgname <> 'zzz_key_version_floor'
              order by t.tgname desc limit 1) is distinct from 'zz_seal_guard' $$,
  'zz_seal_guard is the last BEFORE trigger that can change the row on all 13 tables');
select is(
  (select count(*)::int from pg_trigger t
    where t.tgname = 'zz_seal_guard' and t.tgfoid = 'private.seal_guard()'::regprocedure
      and (t.tgtype & 1) = 1 and (t.tgtype & 4) = 4 and (t.tgtype & 16) = 16),
  13, 'each is a FOR EACH ROW BEFORE INSERT OR UPDATE trigger on private.seal_guard()');

-- entries: A, status-only, B, C
update public.entries set transcript = 'a synthetic take', transcript_enc = pg_temp.blob(1),
                          summary = 'a synthetic summary', summary_enc = pg_temp.blob(1), key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000e01';
select ok(
  (select transcript_enc is not null and summary_enc is not null from public.entries
    where id = 'c1026000-0000-0000-0000-000000000e01'),
  'entries: plaintext and its sealed sibling written together are both kept');

update public.entries set status = 'failed' where id = 'c1026000-0000-0000-0000-000000000e01';
select ok(
  (select transcript_enc = pg_temp.blob(1) and summary_enc = pg_temp.blob(1) and key_version = 1
     from public.entries where id = 'c1026000-0000-0000-0000-000000000e01'),
  'entries: a status-only update leaves every sealed value and key_version untouched');

update public.entries set summary = 'an edited synthetic summary' where id = 'c1026000-0000-0000-0000-000000000e01';
select ok(
  (select summary_enc is null and transcript_enc = pg_temp.blob(1) and key_version = 1
     from public.entries where id = 'c1026000-0000-0000-0000-000000000e01'),
  'rule A (entries): a plaintext edit nulls its stale sealed sibling and nothing else');

update public.entries set summary = null where id = 'c1026000-0000-0000-0000-000000000e01';
update public.entries set transcript = null where id = 'c1026000-0000-0000-0000-000000000e01';
select ok(
  (select transcript_enc is null and key_version is null
     from public.entries where id = 'c1026000-0000-0000-0000-000000000e01'),
  'rule A (entries): nulling the plaintext nulls the sealed value; with nothing sealed left, key_version goes too');

update public.entries set transcript = 'a synthetic take', transcript_enc = pg_temp.blob(1),
                          title = 'Synthetic', title_enc = pg_temp.blob(1), key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000e01';
select throws_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(2), key_version = 2
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  'P0001', 'seal_guard_partial_reseal',
  'rule C (entries): a key_version change that leaves a sealed value unchanged raises');
select lives_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(2), title_enc = pg_temp.blob(2), key_version = 2
      where id = 'c1026000-0000-0000-0000-000000000e01' $$,
  'rule C (entries): a whole-row reseal under the new version is accepted');

update public.entries set user_id = 'c1026000-0000-0000-0000-0000000000b2' where id = 'c1026000-0000-0000-0000-000000000e01';
select ok(
  (select transcript_enc is null and title_enc is null and key_version is null
          and transcript = 'a synthetic take' and title = 'Synthetic'
     from public.entries where id = 'c1026000-0000-0000-0000-000000000e01'),
  'rule B (entries): a re-own nulls every sealed value and key_version, and keeps the plaintext');

-- parts: A on the name pair and the bidx links, B
update public.parts set name_enc = pg_temp.blob(1), name_bidx = pg_temp.bidx(1),
                        name_aliases = array['Old Synthetic'], name_aliases_enc = pg_temp.blob(1),
                        alias_bidx = array[pg_temp.bidx(5)], summary = 's', summary_enc = pg_temp.blob(1), key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000b01';
select ok(
  (select name_aliases = '{}' and name_aliases_enc is null and alias_bidx is null and name_enc is not null
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b01'),
  'parts: outside the RPC bypass the aliases, their sealed copy and their index stay as they were');

select set_config('app.part_corrections', 'rpc', true);
update public.parts set name_aliases = array['Old Synthetic'], name_aliases_enc = pg_temp.blob(1),
                        alias_bidx = array[pg_temp.bidx(5)]
 where id = 'c1026000-0000-0000-0000-000000000b01';
select set_config('app.part_corrections', '', true);
select ok(
  (select name_aliases_enc is not null and alias_bidx = array[pg_temp.bidx(5)]
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b01'),
  'parts: under the RPC bypass the aliases and their sealed copy and index are written');

update public.parts set name = 'Synthetic GUARD' where id = 'c1026000-0000-0000-0000-000000000b01';
select ok(
  (select name_enc is null and name_bidx = pg_temp.bidx(1) and summary_enc is not null
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b01'),
  'rule A (parts): a display-name edit nulls name_enc and keeps name_bidx while canonical_name holds');

select set_config('app.part_corrections', 'rpc', true);
update public.parts set name = 'Synthetic Warden', canonical_name = 'synthetic warden',
                        name_aliases = array['Synthetic GUARD', 'Old Synthetic']
 where id = 'c1026000-0000-0000-0000-000000000b01';
select set_config('app.part_corrections', '', true);
select ok(
  (select name_bidx is null and name_aliases_enc is null and alias_bidx is null and summary_enc is not null
          and key_version = 1
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b01'),
  'rule A (parts): a rename nulls name_bidx with canonical_name, and the alias copy and index with the aliases');

update public.parts set summary = 'edited' where id = 'c1026000-0000-0000-0000-000000000b01';
select ok(
  (select summary_enc is null and key_version is null from public.parts
    where id = 'c1026000-0000-0000-0000-000000000b01'),
  'rule A (parts): the last sealed value going stale takes key_version with it');

-- parts_preserve_user_corrections composes with the guard
update public.parts set description = 'the user wrote this', description_set_by = 'user'
 where id = 'c1026000-0000-0000-0000-000000000b02';
select set_config('app.part_corrections', 'rpc', true);
update public.parts set description = 'the user wrote this', description_enc = pg_temp.blob(1), key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000b02';
select set_config('app.part_corrections', '', true);
select ok(
  (select description_enc = pg_temp.blob(1) from public.parts where id = 'c1026000-0000-0000-0000-000000000b02'),
  'corrections: the sealer fills a user description''s sealed copy under the RPC bypass');

update public.parts set description = 'the model wrote this', description_enc = pg_temp.blob(1, 9), key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000b02';
select ok(
  (select description = 'the user wrote this' and description_enc = pg_temp.blob(1)
          and description_set_by = 'user'
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b02'),
  'corrections: a worker-style dual write keeps the user''s description AND its sealed copy');

update public.parts set description = 'the model wrote this', key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000b02';
select ok(
  (select description = 'the user wrote this' and description_enc = pg_temp.blob(1)
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b02'),
  'corrections: a plaintext-only worker write neither replaces the description nor nulls its sealed copy');

select set_config('app.part_corrections', 'rpc', true);
update public.parts set description_set_by = 'model' where id = 'c1026000-0000-0000-0000-000000000b02';
select set_config('app.part_corrections', '', true);
update public.parts set description = 'the model wrote this' where id = 'c1026000-0000-0000-0000-000000000b02';
select ok(
  (select description = 'the model wrote this' and description_enc is null
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b02'),
  'corrections: a model-owned description takes the write and the guard nulls the stale copy');

update public.parts set description_enc = pg_temp.blob(1), key_version = 1, summary = 's', summary_enc = pg_temp.blob(1)
 where id = 'c1026000-0000-0000-0000-000000000b02';
select set_config('app.part_corrections', 'rpc', true);
update public.parts set user_id = 'c1026000-0000-0000-0000-0000000000b2', canonical_name = 'synthetic keeper two'
 where id = 'c1026000-0000-0000-0000-000000000b02';
select set_config('app.part_corrections', '', true);
select ok(
  (select description_enc is null and summary_enc is null and name_bidx is null and key_version is null
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b02'),
  'rule B (parts): a re-own under the claim''s bypass nulls every sealed value and index');

-- persons: B with a blind index
update public.persons set name_enc = pg_temp.blob(1), alias_bidx = array[pg_temp.bidx(7)]
 where id = 'c1026000-0000-0000-0000-000000000c01';
update public.persons set user_id = 'c1026000-0000-0000-0000-0000000000b2' where id = 'c1026000-0000-0000-0000-000000000c01';
select ok(
  (select name_enc is null and name_bidx is null and alias_bidx is null and key_version is null and name = 'Synthetic Sam'
     from public.persons where id = 'c1026000-0000-0000-0000-000000000c01'),
  'rule B (persons): a re-own nulls name_enc, name_bidx, alias_bidx and key_version');

update public.persons set relationship = 'synthetic friend', relationship_enc = pg_temp.blob(1), key_version = 1
 where id = 'c1026000-0000-0000-0000-000000000c01';
update public.persons set relationship = 'synthetic colleague' where id = 'c1026000-0000-0000-0000-000000000c01';
select ok(
  (select relationship_enc is null from public.persons where id = 'c1026000-0000-0000-0000-000000000c01'),
  'rule A (persons): a relationship edit nulls its stale sealed copy');

-- memory: keyed by user_id (its primary key)
insert into public.memory (user_id, summary, key_insights, summary_enc, key_insights_enc, key_version)
values ('c1026000-0000-0000-0000-0000000000a1', 'a synthetic memory', array['one'], pg_temp.blob(1), pg_temp.blob(1), 1);
update public.memory set synthesized_take_count = 3 where user_id = 'c1026000-0000-0000-0000-0000000000a1';
select ok(
  (select summary_enc is not null and key_insights_enc is not null from public.memory
    where user_id = 'c1026000-0000-0000-0000-0000000000a1'),
  'memory: a bookkeeping-only update leaves the sealed values untouched');
update public.memory set key_insights = array['one', 'two'] where user_id = 'c1026000-0000-0000-0000-0000000000a1';
select ok(
  (select key_insights_enc is null and summary_enc is not null from public.memory
    where user_id = 'c1026000-0000-0000-0000-0000000000a1'),
  'rule A (memory): an array edit nulls its sealed copy only');
select throws_ok(
  $$ update public.memory set key_version = 2 where user_id = 'c1026000-0000-0000-0000-0000000000a1' $$,
  'P0001', 'seal_guard_partial_reseal', 'rule C (memory): a bare key_version bump raises');
update public.memory set user_id = 'c1026000-0000-0000-0000-0000000000b2' where user_id = 'c1026000-0000-0000-0000-0000000000a1';
select ok(
  (select summary_enc is null and key_version is null and summary = 'a synthetic memory' from public.memory
    where user_id = 'c1026000-0000-0000-0000-0000000000b2'),
  'rule B (memory): re-keying the row to another user nulls every sealed value');

-- prompts: jsonb sealed whole
insert into public.prompts (id, user_id, type, text, payload, text_enc, payload_enc, key_version)
values ('c1026000-0000-0000-0000-000000000d01', 'c1026000-0000-0000-0000-0000000000a1', 'reflect', 'a synthetic prompt',
        '{"source":"synthetic","reason":"r"}', pg_temp.blob(1), pg_temp.blob(1), 1);
update public.prompts set status = 'dismissed' where id = 'c1026000-0000-0000-0000-000000000d01';
select ok(
  (select payload_enc is not null and text_enc is not null from public.prompts where id = 'c1026000-0000-0000-0000-000000000d01'),
  'prompts: a status-only update leaves the sealed values untouched');
update public.prompts set payload = payload || '{"reason":"edited"}' where id = 'c1026000-0000-0000-0000-000000000d01';
select ok(
  (select payload_enc is null and text_enc is not null from public.prompts where id = 'c1026000-0000-0000-0000-000000000d01'),
  'rule A (prompts): any payload edit nulls the whole sealed payload');

-- part_merge_history: the snapshot sealed whole
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot, snapshot_enc, key_version)
values ('c1026000-0000-0000-0000-000000000f01', 'c1026000-0000-0000-0000-0000000000a1',
        'c1026000-0000-0000-0000-000000000b01', 'c1026000-0000-0000-0000-000000000b02',
        '{"primary":{"name":"Synthetic"},"secondary":{"name":"Other"},"entry_parts":[]}', pg_temp.blob(1), 1);
update public.part_merge_history set undone_at = now() where id = 'c1026000-0000-0000-0000-000000000f01';
select ok(
  (select snapshot_enc is not null from public.part_merge_history where id = 'c1026000-0000-0000-0000-000000000f01'),
  'part_merge_history: marking a merge undone leaves the sealed snapshot untouched');
update public.part_merge_history set snapshot = snapshot || '{"visits":[]}' where id = 'c1026000-0000-0000-0000-000000000f01';
select ok(
  (select snapshot_enc is null and key_version is null from public.part_merge_history
    where id = 'c1026000-0000-0000-0000-000000000f01'),
  'rule A (part_merge_history): a snapshot rewrite nulls the sealed snapshot');

-- part_suggestions: canonical_name drives name_bidx
insert into public.entry_imports (id, user_id, source_kind, entry_count, client_key)
values ('c1026000-0000-0000-0000-000000000a11', 'c1026000-0000-0000-0000-0000000000a1', 'journal_export', 1, 'goo1026-import');
insert into public.part_suggestion_runs (id, user_id, source_kind, import_id, entry_count, extractor_version)
values ('c1026000-0000-0000-0000-000000000a12', 'c1026000-0000-0000-0000-0000000000a1', 'journal_export',
        'c1026000-0000-0000-0000-000000000a11', 1, 'test-1');
insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence,
                                     name_enc, name_bidx, evidence_enc, key_version)
values ('c1026000-0000-0000-0000-000000000a13', 'c1026000-0000-0000-0000-0000000000a1', 'c1026000-0000-0000-0000-000000000a12',
        'journal_export', 'Synthetic Pleaser', 'synthetic pleaser', '[{"entry_id":null,"quote":"q"}]', 0.5,
        pg_temp.blob(1), pg_temp.bidx(11), pg_temp.blob(1), 1);
update public.part_suggestions set name = 'Synthetic pleaser' where id = 'c1026000-0000-0000-0000-000000000a13';
select ok(
  (select name_enc is null and name_bidx = pg_temp.bidx(11) and evidence_enc is not null
     from public.part_suggestions where id = 'c1026000-0000-0000-0000-000000000a13'),
  'rule A (part_suggestions): a case-only name edit nulls name_enc and keeps name_bidx');

-- The guard's arguments, decoded: one row per (table, plaintext, dependent). Rules A, B and C only
-- cover what these name, so they are held to the storage set in _expected, not sampled.
create function pg_temp.guard_links() returns table (tbl text, plain text, dep text) language sql stable as $$
  select c.relname::text, l.a[1], d
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    cross join lateral unnest(string_to_array(encode(t.tgargs, 'escape'), '\000')) arg
    cross join lateral (select string_to_array(arg, ':') as a) l
    cross join lateral unnest(l.a[2:]) d
   where t.tgname = 'zz_seal_guard' and arg <> ''
$$;
select bag_eq(
  $$ select tbl, dep from pg_temp.guard_links() $$,
  $$ select tbl, col from _expected where col ~ '(_enc|_bidx)$' $$,
  'the guard names every sealed column and blind index of its table as a dependent, each once');
select is_empty(
  $$ select g.tbl, g.plain from pg_temp.guard_links() g
      where not exists (select 1 from information_schema.columns c
                         where c.table_schema = 'public' and c.table_name = g.tbl and c.column_name = g.plain) $$,
  'every plaintext the guard compares is a real column of its table');
select is_empty(
  $$ select tbl, plain, dep from pg_temp.guard_links()
      where not (dep = plain || '_enc'
                 or (dep = 'name_bidx' and plain = 'canonical_name')
                 or (dep = 'alias_bidx' and plain = 'name_aliases')) $$,
  'each sealed value hangs off its own plaintext; name_bidx off canonical_name, alias_bidx off name_aliases');

-- An empty alias index is '{}' under every key version (no element for the new key to change), so
-- it is not a value a reseal must rewrite (rule C), nor one that keeps key_version alive (rule D).
insert into public.parts (id, user_id, name, canonical_name, name_enc, name_aliases_enc, name_bidx, alias_bidx, key_version)
values ('c1026000-0000-0000-0000-000000000b04', 'c1026000-0000-0000-0000-0000000000a1', 'Synthetic Quiet', 'synthetic quiet',
        pg_temp.blob(1), pg_temp.blob(1), pg_temp.bidx(30), '{}', 1);
select set_config('app.part_corrections', 'rpc', true);
select lives_ok(
  $$ update public.parts set name_enc = pg_temp.blob(2), name_aliases_enc = pg_temp.blob(2), name_bidx = pg_temp.bidx(31),
                             key_version = 2
      where id = 'c1026000-0000-0000-0000-000000000b04' $$,
  'rule C (parts): a whole-row reseal is accepted on a part whose alias index is empty');
select set_config('app.part_corrections', '', true);
select ok(
  (select alias_bidx = '{}' and name_aliases_enc = pg_temp.blob(2) and key_version = 2
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b04'),
  'rule C (parts): the resealed row keeps its empty alias index at the new version');

insert into public.parts (id, user_id, name, canonical_name, summary, summary_enc, alias_bidx, key_version)
values ('c1026000-0000-0000-0000-000000000b05', 'c1026000-0000-0000-0000-0000000000a1', 'Synthetic Lone', 'synthetic lone',
        's', pg_temp.blob(1), '{}', 1);
update public.parts set summary = 'edited' where id = 'c1026000-0000-0000-0000-000000000b05';
select ok(
  (select summary_enc is null and key_version is null and alias_bidx = '{}'
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b05'),
  'rule D (parts): an empty alias index left alone does not keep key_version alive');

-- A step-6 worker write at a new key version, outside the bypass, on a part with user corrections:
-- the restored old-version sealed copies cannot stand beside the new version, so they are dropped
-- (the plaintext stays; the sealer reseals it under the bypass) instead of tripping rule C.
insert into public.parts (id, user_id, name, canonical_name, description, description_set_by, name_aliases, summary,
                          name_enc, name_bidx, description_enc, name_aliases_enc, alias_bidx, summary_enc, key_version)
values ('c1026000-0000-0000-0000-000000000b06', 'c1026000-0000-0000-0000-0000000000a1', 'Synthetic Rotator', 'synthetic rotator',
        'the user wrote this', 'user', array['Old Rotator'], 's',
        pg_temp.blob(1), pg_temp.bidx(41), pg_temp.blob(1), pg_temp.blob(1), array[pg_temp.bidx(40)], pg_temp.blob(1), 1);
select lives_ok(
  $$ update public.parts set description = 'the model wrote this', description_enc = pg_temp.blob(2, 9),
                             name_enc = pg_temp.blob(2), name_bidx = pg_temp.bidx(42), summary_enc = pg_temp.blob(2),
                             key_version = 2
      where id = 'c1026000-0000-0000-0000-000000000b06' $$,
  'corrections: a worker write at a new key version is accepted on a part with user corrections');
select ok(
  (select description = 'the user wrote this' and description_enc is null
          and name_aliases = array['Old Rotator'] and name_aliases_enc is null and alias_bidx is null
          and name_enc = pg_temp.blob(2) and summary_enc = pg_temp.blob(2) and key_version = 2
     from public.parts where id = 'c1026000-0000-0000-0000-000000000b06'),
  'corrections: across a version change the user''s text stays and its old-version sealed copies are dropped');

-- ---- 5. The function surface -------------------------------------------------------------------

select ok(
  not exists (select 1 from unnest(array['anon', 'authenticated', 'service_role']) r
               where has_function_privilege(r, 'private.seal_guard()'::regprocedure, 'EXECUTE')),
  'no client role or service_role can execute the guard');
-- The alias helper is the opposite: a CHECK's function is executed as the writing role, so every
-- role that can write parts or persons must hold EXECUTE on it (review of 5b718bd4).
select ok(
  (select bool_and(has_function_privilege(r, 'private.bidx_array_ok(bytea[])'::regprocedure, 'EXECUTE'))
     from unnest(array['anon', 'authenticated', 'service_role']) r)
  and not has_function_privilege('public', 'private.bidx_array_ok(bytea[])'::regprocedure, 'EXECUTE'),
  'anon, authenticated and service_role can execute the alias helper the alias_bidx CHECKs call; PUBLIC cannot');
select ok(
  (select provolatile = 'i' and proparallel = 's' from pg_proc where oid = 'private.bidx_array_ok(bytea[])'::regprocedure),
  'the alias helper is immutable and parallel safe');
select ok(
  not (select prosecdef from pg_proc where oid = 'private.seal_guard()'::regprocedure)
  and (select array_to_string(proconfig, ',') ~ 'search_path=""' from pg_proc where oid = 'private.seal_guard()'::regprocedure),
  'the guard is SECURITY INVOKER with an empty search_path');

-- ---- 6. seal_backfill --------------------------------------------------------------------------

select ok(exists (select 1 from pgmq.list_queues() where queue_name = 'seal_backfill'), 'the seal_backfill queue exists');
select ok(
  not exists (select 1 from unnest(array['pgmq.q_seal_backfill', 'pgmq.a_seal_backfill']) t,
                            unnest(array['anon', 'authenticated', 'service_role']) r
               where has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')),
  'no client role or service_role holds any privilege on the seal_backfill tables');
select is(
  (select relacl::text from pg_class where oid = 'pgmq.q_seal_backfill'::regclass),
  (select relacl::text from pg_class where oid = 'pgmq.q_entry_pipeline'::regclass),
  'seal_backfill carries the same ACL as the existing queues');
-- No producer until steps 6/8, in any form: no function outside pgmq names the queue (an enqueue
-- trigger or an RPC calling pgmq.send), and no trigger passes it as an argument to a generic
-- enqueue function. The behavioural check, after writes to all 13 tables, is at the end of the file.
select is_empty(
  $$ select p.oid::regprocedure from pg_proc p
      where p.pronamespace <> 'pgmq'::regnamespace and p.prosrc ~* 'seal_backfill' $$,
  'no function outside pgmq names seal_backfill: no trigger or RPC enqueues on it');
select is_empty(
  $$ select t.tgrelid::regclass, t.tgname from pg_trigger t
      where not t.tgisinternal and encode(t.tgargs, 'escape') ~* 'seal_backfill' $$,
  'no trigger passes seal_backfill to its function');

select pgmq.send('seal_backfill', jsonb_build_object('table', 'entries', 'id', 'c1026000-0000-0000-0000-000000000e01',
                                                     'user_id', 'c1026000-0000-0000-0000-0000000000a1'));
select pgmq.archive('seal_backfill', pgmq.send('seal_backfill',
  jsonb_build_object('table', 'parts', 'id', 'c1026000-0000-0000-0000-000000000b01',
                     'user_id', 'c1026000-0000-0000-0000-0000000000a1')));
select ok(public.purge_pgmq_for_user('c1026000-0000-0000-0000-0000000000a1') >= 2,
  'retention: the account purge removes seal_backfill messages, live and archived');
select is((select count(*)::int from pgmq.q_seal_backfill) + (select count(*)::int from pgmq.a_seal_backfill), 0,
  'retention: nothing naming the account is left on seal_backfill');
select pgmq.archive('seal_backfill', pgmq.send('seal_backfill',
  jsonb_build_object('table', 'parts', 'id', 'c1026000-0000-0000-0000-000000000b01',
                     'user_id', 'c1026000-0000-0000-0000-0000000000b2')));
update pgmq.a_seal_backfill set archived_at = clock_timestamp() - interval '2 days';
select ok(public.purge_pgmq_archives() >= 1, 'retention: the hourly archive purge ages out seal_backfill');
select is((select count(*)::int from pgmq.a_seal_backfill), 0, 'retention: the aged seal_backfill archive is gone');

-- ---- 7. entries_letter_shape -------------------------------------------------------------------

select lives_ok(
  $$ insert into public.entries (user_id, transcript, letter_kind, letter_part_id, letter_addressee_name_enc, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'dear part', 'to_part', 'c1026000-0000-0000-0000-000000000b01',
             pg_temp.blob(1), 1) $$,
  'letter shape: a to_part letter with only a sealed addressee is valid');
select lives_ok(
  $$ insert into public.entries (user_id, transcript, letter_kind, letter_person_id, letter_addressee_name, letter_addressee_name_enc, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'dear friend', 'to_person', 'c1026000-0000-0000-0000-000000000c01',
             'Synthetic Sam', pg_temp.blob(1), 1) $$,
  'letter shape: a to_person letter with both shapes is valid');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, letter_kind, letter_part_id)
     values ('c1026000-0000-0000-0000-0000000000a1', 'dear nobody', 'from_part', 'c1026000-0000-0000-0000-000000000b01') $$,
  '23514', null, 'letter shape: an addressed letter with neither shape is still refused');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, letter_kind, letter_addressee_name_enc, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'dear me', 'to_self_past', pg_temp.blob(1), 1) $$,
  '23514', null, 'letter shape: a letter to oneself carries no addressee in either shape');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, letter_addressee_name_enc, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'not a letter', pg_temp.blob(1), 1) $$,
  '23514', null, 'letter shape: a non-letter carries no addressee in either shape');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, letter_kind, letter_person_id, letter_part_id, letter_addressee_name_enc, key_version)
     values ('c1026000-0000-0000-0000-0000000000a1', 'dear both', 'to_person', 'c1026000-0000-0000-0000-000000000c01',
             'c1026000-0000-0000-0000-000000000b01', pg_temp.blob(1), 1) $$,
  '23514', null, 'letter shape: the id rules are unchanged (to_person names no part)');
select ok(
  (select convalidated from pg_constraint where conrelid = 'public.entries'::regclass and conname = 'entries_letter_shape'),
  'letter shape: the widened constraint is validated');

-- ---- 8. export_account_data --------------------------------------------------------------------

-- One sealed row in each of the 13 tables for a fresh account, x1026.
insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous)
values ('c1026000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
create function pg_temp.seed_sealed() returns void language plpgsql as $$
declare
  u uuid := 'c1026000-0000-0000-0000-0000000000c3';
  b bytea := pg_temp.blob(1);
begin
  insert into public.entries (id, user_id, transcript, summary, themes, mood_score, embedding_1024_enc, transcript_enc, summary_enc, themes_enc, mood_score_enc, key_version)
    values ('c1026000-0000-0000-0000-0000000003e1', u, 'sealed take', 's', array['t'], 0.5, b, b, b, b, b, 1);
  insert into public.parts (id, user_id, name, canonical_name, description, name_enc, description_enc, name_aliases_enc, name_bidx, alias_bidx, key_version)
    values ('c1026000-0000-0000-0000-0000000003b1', u, 'Sealed Critic', 'sealed critic', 'd', b, b, b, pg_temp.bidx(1), array[pg_temp.bidx(2)], 1),
           ('c1026000-0000-0000-0000-0000000003b2', u, 'Sealed Exile', 'sealed exile', null, b, null, null, pg_temp.bidx(3), null, 1);
  insert into public.persons (id, user_id, name, canonical_name, name_enc, relationship_enc, name_bidx, alias_bidx, key_version)
    values ('c1026000-0000-0000-0000-0000000003c1', u, 'Sealed Friend', 'sealed friend', b, b, pg_temp.bidx(4), array[pg_temp.bidx(5)], 1);
  insert into public.entry_parts (entry_id, part_id, user_id, name, quote, name_enc, quote_enc, key_version)
    values ('c1026000-0000-0000-0000-0000000003e1', 'c1026000-0000-0000-0000-0000000003b1', u, 'Sealed Critic', 'q', b, b, 1);
  insert into public.entry_persons (entry_id, person_id, user_id, name, context, name_enc, context_enc, triggered_parts_enc, key_version)
    values ('c1026000-0000-0000-0000-0000000003e1', 'c1026000-0000-0000-0000-0000000003c1', u, 'Sealed Friend', 'c', b, b, b, 1);
  insert into public.part_relationships (user_id, source_part_id, target_part_id, type, evidence, evidence_enc, key_version)
    values (u, 'c1026000-0000-0000-0000-0000000003b1', 'c1026000-0000-0000-0000-0000000003b2', 'protects', 'e', b, 1);
  insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot, snapshot_enc, key_version)
    values (u, 'c1026000-0000-0000-0000-0000000003b1', 'c1026000-0000-0000-0000-0000000003b2',
            jsonb_build_object(
              'primary', jsonb_build_object('name', 'Sealed Critic', 'name_enc', '\x01', 'name_bidx', '\x02',
                                            'key_version', 1, 'embedding_1024', '[0.1]', 'embedding_1024_hash', 'h'),
              'secondary', jsonb_build_object('name', 'Sealed Exile', 'description_enc', '\x01', 'alias_bidx', '{}'),
              'entry_parts', jsonb_build_array(jsonb_build_object('name', 'Sealed Critic', 'quote_enc', '\x01', 'key_version', 1)),
              'relationships', jsonb_build_array(jsonb_build_object('type', 'protects', 'evidence_enc', '\x01', 'key_version', 1))),
            b, 1);
  insert into public.part_visits (user_id, kind, part_id, prompt_id, started_at, completed_at, client_key, note, note_enc, key_version)
    values (u, 'part', 'c1026000-0000-0000-0000-0000000003b1', 'p1', now(), now(), 'goo1026-visit', 'n', b, 1);
  insert into public.entry_imports (id, user_id, source_kind, entry_count, client_key)
    values ('c1026000-0000-0000-0000-0000000003a1', u, 'journal_export', 1, 'goo1026-sealed-import');
  insert into public.part_suggestion_runs (id, user_id, source_kind, import_id, entry_count, extractor_version)
    values ('c1026000-0000-0000-0000-0000000003a2', u, 'journal_export', 'c1026000-0000-0000-0000-0000000003a1', 1, 'test-1');
  insert into public.part_suggestions (user_id, run_id, source_kind, name, canonical_name, evidence, confidence, name_enc, evidence_enc, name_bidx, key_version)
    values (u, 'c1026000-0000-0000-0000-0000000003a2', 'journal_export', 'Sealed Pleaser', 'sealed pleaser', '[{}]', 0.5, b, b, pg_temp.bidx(6), 1);
  insert into public.insights (user_id, type, title, body, title_enc, body_enc, detail_body_enc, key_version)
    values (u, 'pattern', 'Sealed insight', 'body', b, b, b, 1);
  insert into public.prompts (user_id, type, text, payload, text_enc, payload_enc, key_version)
    values (u, 'reflect', 'sealed prompt', '{"reason":"r"}', b, b, 1);
  insert into public.forecasts (user_id, mood_trajectory, predicted_mood, mood_trajectory_enc, predicted_mood_enc, risk_factors_enc, protective_factors_enc, key_version)
    values (u, 'up', 0.5, b, b, b, b, 1);
  insert into public.memory (user_id, summary, summary_enc, key_insights_enc, active_parts_enc, recurring_themes_enc, trigger_patterns_enc, growth_areas_enc, key_version)
    values (u, 'sealed memory', b, b, b, b, b, b, 1);
end $$;
select pg_temp.seed_sealed();

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1026000-0000-0000-0000-0000000000c3","role":"authenticated","is_anonymous":true}';
create temporary table _x on commit drop as select public.export_account_data() as doc;
reset role;

-- Every object an exported section holds: rows of the 13 tables, and every merge-snapshot part.
create function pg_temp.export_objects() returns table (section text, obj jsonb) language sql stable as $$
  with rows as (
    select s.key as section, r as obj
      from _x, jsonb_each(doc) s,
           jsonb_array_elements(case jsonb_typeof(s.value) when 'array' then s.value
                                                           else jsonb_build_array(s.value) end) r
     where jsonb_typeof(r) = 'object')
  select section, obj from rows
  union all
  select 'snapshot.' || k, v from rows, jsonb_each(rows.obj -> 'snapshot') s(k, v)
   where rows.section = 'part_merge_history' and jsonb_typeof(v) = 'object'
  union all
  select 'snapshot.' || k, e from rows, jsonb_each(rows.obj -> 'snapshot') s(k, v), jsonb_array_elements(v) e
   where rows.section = 'part_merge_history' and jsonb_typeof(v) = 'array' and jsonb_typeof(e) = 'object'
$$;

select set_eq(
  $$ select distinct section from pg_temp.export_objects()
      where section in ('entries', 'entry_parts', 'entry_persons', 'parts', 'persons', 'insights', 'memory',
                        'forecast', 'prompts', 'part_suggestions', 'part_relationships', 'part_visits',
                        'part_merge_history') $$,
  $$ values ('entries'), ('entry_parts'), ('entry_persons'), ('parts'), ('persons'), ('insights'), ('memory'),
            ('forecast'), ('prompts'), ('part_suggestions'), ('part_relationships'), ('part_visits'),
            ('part_merge_history') $$,
  'export: every one of the 13 sealed tables has a row in the export');
select is_empty(
  $$ select section, k from pg_temp.export_objects(), jsonb_object_keys(obj) k
      where k ~ '(_enc|_bidx)$' or k = 'key_version' $$,
  'export: no row or snapshot part carries a sealed, blind-index or key_version key');
select is_empty(
  $$ select section, k from pg_temp.export_objects(), jsonb_object_keys(obj) k
      where k in ('embedding', 'embedding_hash', 'embedding_1024', 'embedding_1024_hash') $$,
  'export: the vector keys are still stripped, snapshot parts included');
select is(
  (select doc -> 'part_merge_history' -> 0 -> 'snapshot' from _x),
  '{"primary":{"name":"Sealed Critic"},"secondary":{"name":"Sealed Exile"},
    "entry_parts":[{"name":"Sealed Critic"}],"relationships":[{"type":"protects"}]}'::jsonb,
  'export: a snapshot taken after expand reads exactly as one taken before');
select ok(
  (select doc -> 'entries' -> 0 ->> 'transcript' = 'sealed take'
          and doc -> 'memory' ->> 'summary' = 'sealed memory'
          and doc -> 'forecast' ->> 'mood_trajectory' = 'up' from _x),
  'export: the plaintext is still exported');

-- A snapshot that is not an object (no writer makes one; GOO-1023's scrub allows for it) is
-- exported as stored, instead of failing the whole export (a right-of-access path).
insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous)
values ('c1026000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
set local session_replication_role = replica;
insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot) values
  ('c1026000-0000-0000-0000-0000000000d4', gen_random_uuid(), gen_random_uuid(), '["synthetic"]'),
  ('c1026000-0000-0000-0000-0000000000d4', gen_random_uuid(), gen_random_uuid(), '"synthetic"');
set local session_replication_role = origin;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1026000-0000-0000-0000-0000000000d4","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ create temporary table _x4 on commit drop as select public.export_account_data() as doc $$,
  'export: a merge snapshot that is not an object does not fail the export');
reset role;
select set_eq(
  $$ select r -> 'snapshot' from _x4, jsonb_array_elements(doc -> 'part_merge_history') r $$,
  $$ values ('["synthetic"]'::jsonb), ('"synthetic"'::jsonb) $$,
  'export: such a snapshot is exported as stored');

-- After writes to all 13 tables (sections 2-8): nothing enqueued on seal_backfill.
select is(
  (select count(*)::int from pgmq.q_seal_backfill), 0,
  'none of the writes in this file enqueued a seal_backfill message');

-- ---- Non-owner writers (review of 5b718bd4) ------------------------------------------------------
-- The alias_bidx CHECKs call private.bidx_array_ok, and Postgres checks EXECUTE on a CHECK's
-- function for the role doing the write, before any short-circuit. service_role writes parts and
-- persons directly (grants mirrored from production inside this transaction: the CI pin's image
-- gives API roles no default table grants); authenticated writes them only through SECURITY
-- DEFINER RPCs (no direct INSERT or UPDATE in production), whose body runs as the owner.
grant select, insert, update on public.parts, public.persons to service_role;
set local role service_role;
select lives_ok(
  $$ insert into public.parts (id, user_id, name, canonical_name)
     values ('c1026000-0000-0000-0000-000000000b91', 'c1026000-0000-0000-0000-0000000000a1',
             'Synthetic Steward', 'synthetic steward');
     update public.parts set summary = 'synthetic' where id = 'c1026000-0000-0000-0000-000000000b91' $$,
  'service_role inserts and updates a part (the alias_bidx CHECK runs as service_role)');
select lives_ok(
  $$ insert into public.persons (id, user_id, name, canonical_name)
     values ('c1026000-0000-0000-0000-000000000c91', 'c1026000-0000-0000-0000-0000000000a1',
             'Synthetic Neighbour', 'synthetic neighbour');
     update public.persons set summary = 'synthetic' where id = 'c1026000-0000-0000-0000-000000000c91' $$,
  'service_role inserts and updates a person');
reset role;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1026000-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"c1026000-0000-0000-0000-0000000000a1"}';
select lives_ok(
  $$ select public.rename_part('c1026000-0000-0000-0000-000000000b91', 'Synthetic Warden') $$,
  'authenticated renames its part through rename_part');
select lives_ok(
  $$ select public.rename_person('c1026000-0000-0000-0000-000000000c91', 'Synthetic Friend') $$,
  'authenticated renames its person through rename_person');
reset role;

select * from finish();
rollback;
