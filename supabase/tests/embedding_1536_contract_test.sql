-- GOO-1023 — the 1536 embedding contract step scrubs the legacy 1536 keys from merge snapshots.
--
-- merge_parts stores to_jsonb(part) for both sides in part_merge_history.snapshot, so a merge taken
-- before the contract migration carries `embedding` (a 1536 vector) and `embedding_hash` under
-- 'primary' and 'secondary'. Dropping the columns does not touch that jsonb; the migration's
-- scrub does. These assertions cover:
--   A. After the migration, no snapshot anywhere holds a 1536 key.
--   B. The scrub statement (mirrored verbatim from the *_embedding_1536_contract.sql migration)
--      removes exactly the four 1536 paths, keeps every other key (the 1024 cache, names,
--      entry_parts, relationship_evidence), leaves a snapshot without them untouched, and is
--      idempotent.
--   C. undo_merge still restores both parts from a scrubbed snapshot, 1024 cache included.
--   D. The guard (mirrored verbatim from the migration) can be re-run after the drops, so a
--      partial apply (a drop that hit lock_timeout) can be retried, and still refuses while a
--      table that keeps its 1536 column has rows with only a 1536 vector.
--
-- backend/scripts/embedding-1536-contract-copy.test.mjs holds the B and D copies to the
-- migration's text, so they cannot drift.
--
-- All identities are synthetic.
begin;
select plan(14);

-- ---- A. Post-migration state -------------------------------------------------------------------
select is_empty(
  $$ select id from public.part_merge_history
      where snapshot->'primary' ?| array['embedding', 'embedding_hash']
         or snapshot->'secondary' ?| array['embedding', 'embedding_hash'] $$,
  'no merge snapshot holds a 1536 embedding key after the contract migration');

-- ---- Fixtures ----------------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('a1023000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'synthetic-1023@test.dev', now(), now());

create temporary table vec (v text) on commit drop;
insert into vec values ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1023]), ',') || ']');

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency,
                          embedding_1024, embedding_1024_hash)
values
  ('a1023000-0000-0000-0000-000000000001', 'a1023000-0000-0000-0000-0000000000ff',
   'The Planner', 'planner', 'MANAGER', 3, null, 'hash-1024-primary'),
  ('a1023000-0000-0000-0000-000000000002', 'a1023000-0000-0000-0000-0000000000ff',
   'The Worrier', 'worrier', 'EXILE', 2, (select v from vec)::extensions.halfvec(1024), 'hash-1024-secondary');

insert into public.entries (id, user_id, transcript, status)
values ('a1023000-0000-0000-0000-0000000000ee', 'a1023000-0000-0000-0000-0000000000ff', 'synthetic entry', 'enriched');
insert into public.entry_parts (id, user_id, entry_id, part_id, name, role_category)
values ('a1023000-0000-0000-0000-0000000000e2', 'a1023000-0000-0000-0000-0000000000ff',
        'a1023000-0000-0000-0000-0000000000ee', 'a1023000-0000-0000-0000-000000000002', 'The Worrier', 'EXILE');

-- Merge as the owner, through the real RPC.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1023000-0000-0000-0000-0000000000ff","role":"authenticated"}';
select public.merge_parts('a1023000-0000-0000-0000-000000000001', 'a1023000-0000-0000-0000-000000000002',
                          'The Planner', null);
create temporary table _merge on commit drop as
  select merge_id from public.get_undoable_merge('a1023000-0000-0000-0000-000000000001');
reset role;

-- Make the snapshot look like one taken before the drop: the 1536 keys beside the 1024 ones.
update public.part_merge_history
   set snapshot = snapshot
       || jsonb_build_object('primary', (snapshot->'primary')
                                         || '{"embedding": "[0.1,0.2]", "embedding_hash": "hash-1536-primary"}'::jsonb)
       || jsonb_build_object('secondary', (snapshot->'secondary')
                                           || '{"embedding": "[0.3,0.4]", "embedding_hash": "hash-1536-secondary"}'::jsonb)
       || '{"relationship_evidence": [{"marker": "kept"}]}'::jsonb
 where id = (select merge_id from _merge);

-- A second, hand-written history row with no 1536 key at all: the scrub must leave it alone.
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
values ('a1023000-0000-0000-0000-0000000000c1', 'a1023000-0000-0000-0000-0000000000ff',
        'a1023000-0000-0000-0000-000000000001', 'a1023000-0000-0000-0000-000000000002',
        '{"primary": {"name": "p", "embedding_1024_hash": "h"}, "secondary": null, "entry_parts": []}'::jsonb);

create temporary table _before on commit drop as
  select id, snapshot, ctid::text as ctid_before from public.part_merge_history
   where user_id = 'a1023000-0000-0000-0000-0000000000ff';

-- ---- B. The scrub, verbatim from the migration ---------------------------------------------------
update public.part_merge_history
   set snapshot = snapshot #- '{primary,embedding}' #- '{primary,embedding_hash}'
                           #- '{secondary,embedding}' #- '{secondary,embedding_hash}'
 where (snapshot->'primary' ?| array['embedding', 'embedding_hash']
        or snapshot->'secondary' ?| array['embedding', 'embedding_hash'])
   and jsonb_typeof(snapshot->'primary') is distinct from 'array'
   and jsonb_typeof(snapshot->'secondary') is distinct from 'array';

select is_empty(
  $$ select id from public.part_merge_history
      where snapshot->'primary' ?| array['embedding', 'embedding_hash']
         or snapshot->'secondary' ?| array['embedding', 'embedding_hash'] $$,
  'the scrub removes every 1536 key from primary and secondary');

select is(
  (select h.snapshot from public.part_merge_history h where h.id = (select merge_id from _merge)),
  (select b.snapshot #- '{primary,embedding}' #- '{primary,embedding_hash}'
                     #- '{secondary,embedding}' #- '{secondary,embedding_hash}'
     from _before b where b.id = (select merge_id from _merge)),
  'the scrubbed snapshot is the original minus exactly the four 1536 paths');

select ok(
  (select snapshot->'primary'->>'embedding_1024_hash' = 'hash-1024-primary'
      and snapshot->'secondary'->>'embedding_1024_hash' = 'hash-1024-secondary'
      and snapshot->'secondary'->>'embedding_1024' is not null
      and snapshot->'secondary'->>'name' = 'The Worrier'
      and jsonb_array_length(snapshot->'entry_parts') = 1
      and snapshot->'relationship_evidence' = '[{"marker": "kept"}]'::jsonb
     from public.part_merge_history where id = (select merge_id from _merge)),
  'the 1024 cache, names, entry_parts and relationship_evidence survive the scrub');

select is(
  (select snapshot from public.part_merge_history where id = 'a1023000-0000-0000-0000-0000000000c1'),
  (select snapshot from _before where id = 'a1023000-0000-0000-0000-0000000000c1'),
  'a snapshot with no 1536 key is left as it was');

select is(
  (select ctid::text from public.part_merge_history where id = 'a1023000-0000-0000-0000-0000000000c1'),
  (select ctid_before from _before where id = 'a1023000-0000-0000-0000-0000000000c1'),
  'the scrub does not rewrite a row it has nothing to remove from');

create temporary table _after on commit drop as
  select id, snapshot from public.part_merge_history where user_id = 'a1023000-0000-0000-0000-0000000000ff';
update public.part_merge_history
   set snapshot = snapshot #- '{primary,embedding}' #- '{primary,embedding_hash}'
                           #- '{secondary,embedding}' #- '{secondary,embedding_hash}'
 where (snapshot->'primary' ?| array['embedding', 'embedding_hash']
        or snapshot->'secondary' ?| array['embedding', 'embedding_hash'])
   and jsonb_typeof(snapshot->'primary') is distinct from 'array'
   and jsonb_typeof(snapshot->'secondary') is distinct from 'array';
select set_eq(
  $$ select id, snapshot from public.part_merge_history where user_id = 'a1023000-0000-0000-0000-0000000000ff' $$,
  $$ select id, snapshot from _after $$,
  'the scrub is idempotent: a second run changes nothing');

-- ---- C. Undo from a scrubbed snapshot ------------------------------------------------------------
delete from public.part_merge_history where id = 'a1023000-0000-0000-0000-0000000000c1';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1023000-0000-0000-0000-0000000000ff","role":"authenticated"}';
select lives_ok(
  $$ select public.undo_merge((select merge_id from _merge)) $$,
  'undo_merge restores from a scrubbed snapshot');
reset role;

select is(
  (select name || '|' || frequency || '|' || embedding_1024_hash from public.parts
    where id = 'a1023000-0000-0000-0000-000000000002'),
  'The Worrier|2|hash-1024-secondary',
  'the absorbed part comes back with its name, frequency and 1024 cache key');
select ok(
  (select embedding_1024 is not null from public.parts where id = 'a1023000-0000-0000-0000-000000000002'),
  'the absorbed part comes back with its 1024 vector');
select is(
  (select name || '|' || frequency || '|' || embedding_1024_hash from public.parts
    where id = 'a1023000-0000-0000-0000-000000000001'),
  'The Planner|3|hash-1024-primary',
  'the surviving part is restored to its pre-merge state');

-- ---- D. The guard, verbatim from the migration ---------------------------------------------------
-- Fully contracted: no table has an `embedding` column left, and the guard must not trip on that.
select lives_ok($guard$
do $$
declare
  c record;
  n bigint;
  missing text;
begin
  for c in
    select * from (values
      ('entries', 'entries', ''),
      ('corpus', 'parts_knowledge_base', ' and user_id is null and source = ''corpus'''),
      ('parts', 'parts', ''),
      ('persons', 'persons', '')
    ) as t(label, tbl, extra)
  loop
    -- Already contracted by an earlier, partial apply: nothing left to check on this table.
    continue when not exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = c.tbl and column_name = 'embedding');
    execute format(
      'select count(*) from public.%I where embedding is not null and embedding_1024 is null%s',
      c.tbl, c.extra) into n;
    if n > 0 then
      missing := concat_ws(', ', missing, c.label || '=' || n);
    end if;
  end loop;
  if missing is not null then
    raise exception 'GOO-1023 contract: 1024 backfill incomplete (%); these rows still have only a 1536 vector. Embed them at 1024 before applying (the reembed-1024 script was removed by GOO-1023; restore it from git history if needed)', missing;
  end if;
end
$$
$guard$, 'the guard re-runs cleanly once every 1536 column is gone');

-- Partially contracted, as after a drop that hit lock_timeout: parts still has its 1536 column,
-- the other three do not. One synthetic part holds only a 1536 vector.
alter table public.parts add column embedding extensions.halfvec(1536);
update public.parts
   set embedding = ('[' || array_to_string(array_fill(0.5, array[1536]), ',') || ']')::extensions.halfvec(1536),
       embedding_1024 = null
 where id = 'a1023000-0000-0000-0000-000000000001';

select throws_like($guard$
do $$
declare
  c record;
  n bigint;
  missing text;
begin
  for c in
    select * from (values
      ('entries', 'entries', ''),
      ('corpus', 'parts_knowledge_base', ' and user_id is null and source = ''corpus'''),
      ('parts', 'parts', ''),
      ('persons', 'persons', '')
    ) as t(label, tbl, extra)
  loop
    -- Already contracted by an earlier, partial apply: nothing left to check on this table.
    continue when not exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = c.tbl and column_name = 'embedding');
    execute format(
      'select count(*) from public.%I where embedding is not null and embedding_1024 is null%s',
      c.tbl, c.extra) into n;
    if n > 0 then
      missing := concat_ws(', ', missing, c.label || '=' || n);
    end if;
  end loop;
  if missing is not null then
    raise exception 'GOO-1023 contract: 1024 backfill incomplete (%); these rows still have only a 1536 vector. Embed them at 1024 before applying (the reembed-1024 script was removed by GOO-1023; restore it from git history if needed)', missing;
  end if;
end
$$
$guard$, '%1024 backfill incomplete (parts=1)%',
  'on a partial apply the guard checks the table that kept its column, and only that one');

update public.parts set embedding = null where id = 'a1023000-0000-0000-0000-000000000001';
select lives_ok($guard$
do $$
declare
  c record;
  n bigint;
  missing text;
begin
  for c in
    select * from (values
      ('entries', 'entries', ''),
      ('corpus', 'parts_knowledge_base', ' and user_id is null and source = ''corpus'''),
      ('parts', 'parts', ''),
      ('persons', 'persons', '')
    ) as t(label, tbl, extra)
  loop
    -- Already contracted by an earlier, partial apply: nothing left to check on this table.
    continue when not exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = c.tbl and column_name = 'embedding');
    execute format(
      'select count(*) from public.%I where embedding is not null and embedding_1024 is null%s',
      c.tbl, c.extra) into n;
    if n > 0 then
      missing := concat_ws(', ', missing, c.label || '=' || n);
    end if;
  end loop;
  if missing is not null then
    raise exception 'GOO-1023 contract: 1024 backfill incomplete (%); these rows still have only a 1536 vector. Embed them at 1024 before applying (the reembed-1024 script was removed by GOO-1023; restore it from git history if needed)', missing;
  end if;
end
$$
$guard$, 'on a partial apply with nothing 1536-only left, the guard lets the retry through');

select * from finish();
rollback;
