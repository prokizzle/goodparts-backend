-- GOO-1031: decision 031 step 10, parts. reconcile_part_v2 matches a mentioned part by blind
-- index as well as by canonical name, and writes the worker's sealed half in the same statement
-- as the plaintext, so the seal guard keeps it.
--
-- Matching, while both shapes exist:
--   * name_bidx = any(p_name_bidxs), or canonical_name = canonicalize_part_name(p_name);
--   * alias_bidx && p_name_bidxs, or an alias whose canonical form matches;
--   * a canonical hit ranks first, then created_at and id, as reconcile_part ranks;
--   * matched_by says which arm hit ('canonical', 'bidx', 'both', 'new'), with no content.
-- Writing:
--   * a new part gets name_enc, name_bidx, description_enc and key_version with its plaintext;
--   * a matched part's description_enc follows its description, unless the user set it;
--   * a part sealed under another key version gets plaintext only: the seal guard nulls what
--     the write made stale and the sealer reseals the row later;
--   * the entry_parts row carries quote_enc and key_version.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(35);

create function pg_temp.blob(p_version int, p_seed text default 'ab')
returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(p_version), 4, '0') || repeat(p_seed, 12 + 4 + 16), 'hex')
$$;

create function pg_temp.bidx(p_seed int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(p_seed), 32, '0'), 'hex')
$$;

-- Calls v2 as the worker does; returns the one row.
create function pg_temp.v2(
  p_name text, p_entry uuid default 'c1031000-0000-0000-0000-000000000e01',
  p_key_version int default 1, p_name_bidx bytea default null, p_name_bidxs bytea[] default null,
  p_name_enc bytea default null, p_description text default null, p_description_enc bytea default null,
  p_quote_enc bytea default null)
returns table(part_id uuid, entry_part_id uuid, created boolean, matched_by text,
              key_version int, name_enc bytea, description_enc bytea, name text, description text)
language sql as $$
  select r.part_id, r.entry_part_id, r.created, r.matched_by, r.key_version, r.name_enc,
         r.description_enc, r.name, r.description
    from public.reconcile_part_v2(
      'c1031000-0000-0000-0000-0000000000a1', p_entry, p_name, 'MANAGER'::public.role_category,
      p_description, 0.5, 'a synthetic quote', 'observing',
      p_key_version, p_name_bidx, p_name_bidxs, p_name_enc, p_description_enc, p_quote_enc) r
$$;

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1031000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
insert into public.entries (id, user_id, transcript, status) values
  ('c1031000-0000-0000-0000-000000000e01', 'c1031000-0000-0000-0000-0000000000a1', 'a synthetic take', 'enriched');

-- ---- Grants ---------------------------------------------------------------------------------

select ok(
  not has_function_privilege('authenticated',
    'public.reconcile_part_v2(uuid,uuid,text,public.role_category,text,numeric,text,text,integer,bytea,bytea[],bytea,bytea,bytea,bytea)', 'execute')
  and not has_function_privilege('anon',
    'public.reconcile_part_v2(uuid,uuid,text,public.role_category,text,numeric,text,text,integer,bytea,bytea[],bytea,bytea,bytea,bytea)', 'execute'),
  'no client role may call reconcile_part_v2');
select ok(
  not has_function_privilege('service_role',
    'public.reconcile_part_v2(uuid,uuid,text,public.role_category,text,numeric,text,text,integer,bytea,bytea[],bytea,bytea,bytea,bytea)', 'execute'),
  'nor may service_role (GOO-1152): the worker connects as postgres, which owns it');

-- ---- A new part ------------------------------------------------------------------------------

create temp table r_new as select * from pg_temp.v2(
  'Synthetic Planner', p_name_bidx => pg_temp.bidx(1), p_name_bidxs => array[pg_temp.bidx(1)],
  p_name_enc => pg_temp.blob(1, 'a1'), p_description => 'keeps lists', p_description_enc => pg_temp.blob(1, 'a2'),
  p_quote_enc => pg_temp.blob(1, 'a3'));
select is((select matched_by from r_new), 'new', 'an unknown name is inserted (matched_by new)');
select ok((select created from r_new), 'created is true for an insert');
select results_eq(
  $$ select name, canonical_name, name_enc, name_bidx, description, description_enc, key_version
       from public.parts where id = (select part_id from r_new) $$,
  $$ values ('Synthetic Planner'::text, 'synthetic_planner'::text, pg_temp.blob(1, 'a1'), pg_temp.bidx(1),
             'keeps lists'::text, pg_temp.blob(1, 'a2'), 1) $$,
  'the insert writes the plaintext and the sealed half together, and the guard keeps both');
select results_eq(
  $$ select r.name_enc, r.description_enc, r.key_version from r_new r $$,
  $$ values (pg_temp.blob(1, 'a1'), pg_temp.blob(1, 'a2'), 1) $$,
  'it returns the stored sealed values');
select results_eq(
  $$ select ep.part_id, ep.name, ep.quote, ep.quote_enc, ep.key_version from public.entry_parts ep
      where ep.id = (select entry_part_id from r_new) $$,
  $$ values ((select part_id from r_new), 'Synthetic Planner'::text, 'a synthetic quote'::text, pg_temp.blob(1, 'a3'), 1) $$,
  'the entry_parts row carries quote_enc and key_version');

-- ---- Matching ---------------------------------------------------------------------------------

-- A part whose stored canonical name differs from the mention's, but whose blind index is the one
-- the worker computed: only the bidx arm can find it.
insert into public.parts (id, user_id, name, canonical_name, name_bidx, name_enc, key_version) values
  ('c1031000-0000-0000-0000-0000000000c2', 'c1031000-0000-0000-0000-0000000000a1', 'Decoy Stored',
   'decoy_stored', pg_temp.bidx(2), pg_temp.blob(1, 'b1'), 1);
create temp table r_bidx as select * from pg_temp.v2('Hidden Guard', p_name_bidxs => array[pg_temp.bidx(2)]);
select is((select part_id from r_bidx), 'c1031000-0000-0000-0000-0000000000c2'::uuid, 'a blind-index hit finds the part');
select is((select matched_by from r_bidx), 'bidx', 'matched_by says bidx when only the index matched');
select ok(not (select created from r_bidx), 'created is false for a match');

create temp table r_both as select * from pg_temp.v2('Synthetic Planner', p_name_bidxs => array[pg_temp.bidx(1)]);
select is((select part_id from r_both), (select part_id from r_new), 'a canonical and bidx hit on one row');
select is((select matched_by from r_both), 'both', 'matched_by says both');

-- An unsealed part (no bidx) is found by its canonical name alone.
insert into public.parts (id, user_id, name, canonical_name) values
  ('c1031000-0000-0000-0000-0000000000c3', 'c1031000-0000-0000-0000-0000000000a1', 'Plain Keeper', 'plain_keeper');
create temp table r_canon as select * from pg_temp.v2('plain keeper', p_name_bidxs => array[pg_temp.bidx(99)]);
select is((select part_id from r_canon), 'c1031000-0000-0000-0000-0000000000c3'::uuid, 'an unsealed part is found by canonical name');
select is((select matched_by from r_canon), 'canonical', 'matched_by says canonical');

-- Ranking: a canonical hit wins over an older row that only the index matches.
insert into public.parts (id, user_id, name, canonical_name, name_bidx, name_enc, key_version, created_at) values
  ('c1031000-0000-0000-0000-0000000000c4', 'c1031000-0000-0000-0000-0000000000a1', 'Old Indexed',
   'old_indexed', pg_temp.bidx(4), pg_temp.blob(1, 'c1'), 1, now() - interval '30 days');
insert into public.parts (id, user_id, name, canonical_name, created_at) values
  ('c1031000-0000-0000-0000-0000000000c5', 'c1031000-0000-0000-0000-0000000000a1', 'Ranked Helper', 'ranked_helper', now());
select is(
  (select part_id from pg_temp.v2('Ranked Helper', p_name_bidxs => array[pg_temp.bidx(4)])),
  'c1031000-0000-0000-0000-0000000000c5'::uuid,
  'a canonical hit ranks before an older bidx-only hit');

-- Aliases: by alias index, and by the alias's canonical form for an unsealed part.
insert into public.parts (id, user_id, name, canonical_name, name_aliases, alias_bidx, name_enc, key_version) values
  ('c1031000-0000-0000-0000-0000000000c6', 'c1031000-0000-0000-0000-0000000000a1', 'Aliased One',
   'aliased_one', array['Former Spelling'], array[pg_temp.bidx(6)], pg_temp.blob(1, 'd1'), 1);
select is(
  (select part_id from pg_temp.v2('Unrelated Mention', p_name_bidxs => array[pg_temp.bidx(6)])),
  'c1031000-0000-0000-0000-0000000000c6'::uuid,
  'an alias blind index finds the part');
select is(
  (select part_id from pg_temp.v2('former spelling')),
  'c1031000-0000-0000-0000-0000000000c6'::uuid,
  'an alias canonical form finds the part, as reconcile_part does');

-- More than one live key version: any element of p_name_bidxs matches.
insert into public.parts (id, user_id, name, canonical_name, name_bidx, name_enc, key_version) values
  ('c1031000-0000-0000-0000-0000000000c7', 'c1031000-0000-0000-0000-0000000000a1', 'Version Two',
   'version_two_stored', pg_temp.bidx(72), pg_temp.blob(2, 'e1'), 2);
select is(
  (select part_id from pg_temp.v2('Versioned Mention', p_name_bidxs => array[pg_temp.bidx(71), pg_temp.bidx(72)])),
  'c1031000-0000-0000-0000-0000000000c7'::uuid,
  'a bidx under another live version matches');

-- ---- Updating a matched part --------------------------------------------------------------------

select pg_temp.v2('Synthetic Planner', p_name_bidxs => array[pg_temp.bidx(1)],
                  p_description => 'keeps longer lists', p_description_enc => pg_temp.blob(1, 'f1'));
select results_eq(
  $$ select description, description_enc, frequency from public.parts where id = (select part_id from r_new) $$,
  $$ values ('keeps longer lists'::text, pg_temp.blob(1, 'f1'), 3) $$,
  'a matched part takes the new description and its sealed copy together');

select pg_temp.v2('Synthetic Planner', p_name_bidxs => array[pg_temp.bidx(1)]);
select results_eq(
  $$ select description, description_enc from public.parts where id = (select part_id from r_new) $$,
  $$ values ('keeps longer lists'::text, pg_temp.blob(1, 'f1')) $$,
  'no new description keeps both copies');

update public.parts set description_set_by = 'user' where id = (select part_id from r_new);
select pg_temp.v2('Synthetic Planner', p_name_bidxs => array[pg_temp.bidx(1)],
                  p_description => 'model rewrite', p_description_enc => pg_temp.blob(1, 'f2'));
select results_eq(
  $$ select description, description_enc from public.parts where id = (select part_id from r_new) $$,
  $$ values ('keeps longer lists'::text, pg_temp.blob(1, 'f1')) $$,
  'a description the user set keeps its plaintext and its sealed copy');

-- An unsealed matched part takes the sealed half and the caller's version.
select pg_temp.v2('Plain Keeper', p_description => 'notices things', p_description_enc => pg_temp.blob(1, 'f3'));
select results_eq(
  $$ select description, description_enc, key_version from public.parts where id = 'c1031000-0000-0000-0000-0000000000c3' $$,
  $$ values ('notices things'::text, pg_temp.blob(1, 'f3'), 1) $$,
  'an unsealed matched part takes the sealed description and the version');

-- A part sealed under another version: plaintext only, the stale sealed copy is nulled, no raise.
select lives_ok(
  $$ select pg_temp.v2('Versioned Mention', p_name_bidxs => array[pg_temp.bidx(72)],
                       p_description => 'version one text', p_description_enc => pg_temp.blob(1, 'f4')) $$,
  'a key version mismatch does not raise');
select results_eq(
  $$ select description, description_enc, key_version, name_enc from public.parts where id = 'c1031000-0000-0000-0000-0000000000c7' $$,
  $$ values ('version one text'::text, null::bytea, 2, pg_temp.blob(2, 'e1')) $$,
  'it writes plaintext only; the guard nulls the stale description_enc and keeps the rest');

-- With no key version (sealing off), v2 is the plaintext reconcile_part.
create temp table r_plain as select * from pg_temp.v2('Unsealed Newcomer', p_key_version => null,
  p_name_enc => pg_temp.blob(1, 'aa'), p_description => 'plain', p_description_enc => pg_temp.blob(1, 'ab'));
select results_eq(
  $$ select name_enc, description_enc, key_version, name_bidx from public.parts where id = (select part_id from r_plain) $$,
  $$ values (null::bytea, null::bytea, null::int, null::bytea) $$,
  'without a key version, nothing sealed is written');
select is((select matched_by from r_plain), 'new', 'and the part is still inserted');

-- ---- Refusals and no-ops -------------------------------------------------------------------------

select throws_ok(
  $$ select pg_temp.v2('Anyone', p_entry => 'c1031000-0000-0000-0000-00000000ffff') $$,
  'P0002', 'entry_not_found', 'an entry the user does not own is refused');
select is((select count(*)::int from pg_temp.v2('  (MANAGER) ')), 0, 'a name that canonicalises to nothing returns no row');

-- A unique blind index still holds: a new part cannot take another part's index.
select throws_ok(
  $$ select pg_temp.v2('Fresh Name', p_name_bidx => pg_temp.bidx(2), p_name_bidxs => array[pg_temp.bidx(200)],
                       p_name_enc => pg_temp.blob(1, 'ff')) $$,
  '23505', null, 'an insert that would duplicate a blind index fails on the unique index');

-- ---- part_suggestions (run_id, name_bidx) ------------------------------------------------------

select has_index('public', 'part_suggestions', 'part_suggestions_run_name_bidx_key', 'part_suggestions has the (run_id, name_bidx) index');
select ok(
  (select indisunique from pg_index where indexrelid = 'public.part_suggestions_run_name_bidx_key'::regclass),
  'it is unique');

-- goodparts-b7f: a new part sealed by the worker stores its alias list sealed too; an existing part's
-- list is untouched, and the plaintext path stores none. The old 14-argument call still binds.
create temporary table _b7f on commit drop as
  select r.part_id, r.created
    from public.reconcile_part_v2(
      'c1031000-0000-0000-0000-0000000000a1', 'c1031000-0000-0000-0000-000000000e01', 'Plain Wisteria',
      'MANAGER'::public.role_category, null, 0.5, null, 'observing',
      1, pg_temp.bidx(9101), array[pg_temp.bidx(9101)], pg_temp.blob(1, '91'), null, null,
      pg_temp.blob(1, '92')) r;
select ok(
  (select b.created and p.name_aliases_enc = pg_temp.blob(1, '92') and p.key_version = 1
     from _b7f b join public.parts p on p.id = b.part_id),
  'a new sealed part stores its sealed alias list');
select is(
  (select p.name_aliases_enc
     from public.reconcile_part_v2(
       'c1031000-0000-0000-0000-0000000000a1', 'c1031000-0000-0000-0000-000000000e01', 'Plain Wisteria',
       'MANAGER'::public.role_category, null, 0.5, null, 'observing',
       1, pg_temp.bidx(9101), array[pg_temp.bidx(9101)], pg_temp.blob(1, '91'), null, null,
       pg_temp.blob(1, '93')) r
     join public.parts p on p.id = r.part_id),
  pg_temp.blob(1, '92'),
  'a matched part keeps the list it has');
select is(
  (select p.name_aliases_enc
     from public.reconcile_part_v2(
       'c1031000-0000-0000-0000-0000000000a1', 'c1031000-0000-0000-0000-000000000e01', 'Plain Yarrow',
       'MANAGER'::public.role_category, null, 0.5, null, 'observing',
       null, null, null, null, null, null, pg_temp.blob(1, '94')) r
     join public.parts p on p.id = r.part_id),
  null,
  'the plaintext path stores no sealed list');

select ok(
  position('private.assert_bidxs_cover_live(p_user_id, p_name_bidxs)' in pg_get_functiondef(
    'public.reconcile_part_v2(uuid,uuid,text,public.role_category,text,numeric,text,text,integer,bytea,bytea[],bytea,bytea,bytea,bytea)'::regprocedure)) > 0,
  'the new signature keeps GOO-1136 PR3''s check of every live version''s index');

select * from finish();
rollback;
