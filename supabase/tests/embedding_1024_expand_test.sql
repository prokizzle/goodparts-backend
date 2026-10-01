-- GOO-874 — the 1024-wide embedding objects sit beside the 1536 ones and mirror them exactly:
-- same index method and operator class, same client privileges, and a search RPC with
-- search_entries' contract (invoker, own rows only, null handling, clamp). Expand only, so the
-- 1536 objects are asserted unchanged too: the gateway worker live when this lands still needs them.
begin;
select plan(32);

-- ---------------------------------------------------------------------------
-- Columns: the new ones at 1024, the old ones still at 1536.
-- ---------------------------------------------------------------------------
select col_type_is('public', 'entries',              'embedding_1024', 'extensions', 'halfvec(1024)', 'entries.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'parts_knowledge_base', 'embedding_1024', 'extensions', 'halfvec(1024)', 'parts_knowledge_base.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'parts',                'embedding_1024', 'extensions', 'halfvec(1024)', 'parts.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'persons',              'embedding_1024', 'extensions', 'halfvec(1024)', 'persons.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'parts',   'embedding_1024_hash', 'text', 'parts has its own 1024 cache key');
select col_type_is('public', 'persons', 'embedding_1024_hash', 'text', 'persons has its own 1024 cache key');

select col_type_is('public', 'entries',              'embedding', 'extensions', 'halfvec(1536)', 'entries.embedding is untouched');
select col_type_is('public', 'parts_knowledge_base', 'embedding', 'extensions', 'halfvec(1536)', 'parts_knowledge_base.embedding is untouched');
select col_type_is('public', 'parts',                'embedding', 'extensions', 'halfvec(1536)', 'parts.embedding is untouched');
select col_type_is('public', 'persons',              'embedding', 'extensions', 'halfvec(1536)', 'persons.embedding is untouched');

-- ---------------------------------------------------------------------------
-- Indexes: each 1024 index has its 1536 twin's definition with only the column renamed.
-- ---------------------------------------------------------------------------
-- The definition with the index name cut off, so only method, opclass and column are compared.
create function pg_temp.index_body(idx regclass) returns text language sql as $$
  select regexp_replace(pg_get_indexdef(idx), '^CREATE INDEX \S+ ', '')
$$;
select is(
  pg_temp.index_body('public.entries_embedding_1024_idx'),
  replace(pg_temp.index_body('public.entries_embedding_idx'), '(embedding ', '(embedding_1024 '),
  'entries_embedding_1024_idx is entries_embedding_idx over the new column (hnsw, halfvec_cosine_ops)'
);
select is(
  pg_temp.index_body('public.parts_kb_embedding_1024_idx'),
  replace(pg_temp.index_body('public.parts_kb_embedding_idx'), '(embedding ', '(embedding_1024 '),
  'parts_kb_embedding_1024_idx is parts_kb_embedding_idx over the new column'
);
select is(
  pg_temp.index_body('public.entries_embedding_idx'),
  'ON public.entries USING hnsw (embedding halfvec_cosine_ops)',
  'the 1536 entries index is still in place'
);

-- ---------------------------------------------------------------------------
-- Client privileges on each new column equal its 1536 sibling's, verb by verb.
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int
     from (values ('entries', 'embedding_1024', 'embedding'),
                  ('parts_knowledge_base', 'embedding_1024', 'embedding'),
                  ('parts', 'embedding_1024', 'embedding'),
                  ('parts', 'embedding_1024_hash', 'embedding_hash'),
                  ('persons', 'embedding_1024', 'embedding'),
                  ('persons', 'embedding_1024_hash', 'embedding_hash')) as c(tbl, new_col, old_col)
     cross join (values ('anon'), ('authenticated')) as r(role)
     cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) as v(verb)
    where has_column_privilege(r.role, ('public.' || c.tbl)::regclass, c.new_col, v.verb)
       <> has_column_privilege(r.role, ('public.' || c.tbl)::regclass, c.old_col, v.verb)),
  0,
  'every new column carries exactly its 1536 sibling''s client privileges'
);
select ok(
  not has_column_privilege('authenticated', 'public.parts'::regclass, 'embedding_1024_hash', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.persons'::regclass, 'embedding_1024_hash', 'INSERT')
  and not has_column_privilege('authenticated', 'public.entries'::regclass, 'embedding_1024', 'UPDATE'),
  'no client can write a 1024 vector or cache key'
);

-- ---------------------------------------------------------------------------
-- search_entries_1024: the same function shape as search_entries.
-- ---------------------------------------------------------------------------
select has_function('public', 'search_entries_1024', array['extensions.halfvec', 'integer'], 'search_entries_1024(halfvec, integer) exists');
select has_function('public', 'search_entries', array['extensions.halfvec', 'integer'], 'search_entries(halfvec, integer) is still there');
select is(
  (select row(p.prosecdef, p.provolatile, p.proconfig, pg_get_function_result(p.oid))::text
     from pg_proc p where p.oid = 'public.search_entries_1024(extensions.halfvec, integer)'::regprocedure),
  (select row(p.prosecdef, p.provolatile, p.proconfig, pg_get_function_result(p.oid))::text
     from pg_proc p where p.oid = 'public.search_entries(extensions.halfvec, integer)'::regprocedure),
  'search_entries_1024 matches search_entries: invoker, stable, empty search_path, same result columns'
);
select ok(
  not (select prosecdef from pg_proc where oid = 'public.search_entries_1024(extensions.halfvec, integer)'::regprocedure),
  'search_entries_1024 is SECURITY INVOKER, so RLS still applies'
);
select ok(
  has_function_privilege('authenticated', 'public.search_entries_1024(extensions.halfvec, integer)', 'execute')
  and not has_function_privilege('anon', 'public.search_entries_1024(extensions.halfvec, integer)', 'execute')
  and not exists (select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a
                   where p.oid = 'public.search_entries_1024(extensions.halfvec, integer)'::regprocedure
                     and a.grantee = 0),
  'search_entries_1024 is executable by authenticated only, never anon or PUBLIC'
);
select is(
  has_function_privilege('authenticated', 'public.search_entries_1024(extensions.halfvec, integer)', 'execute'),
  has_function_privilege('authenticated', 'public.search_entries(extensions.halfvec, integer)', 'execute'),
  'authenticated holds EXECUTE on both widths alike'
);

-- ---------------------------------------------------------------------------
-- Behaviour, as search_entries_test.sql asserts it for 1536.
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@test.dev', now(), now());

create temporary table v (name text primary key, vec text) on commit drop;
insert into v values
  ('x1024', '[' || array_to_string(array[1.0] || array_fill(0.0, array[1023]), ',') || ']'),
  ('y1024', '[' || array_to_string(array[0.0, 1.0] || array_fill(0.0, array[1022]), ',') || ']'),
  ('x1536', '[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']');
grant select on v to authenticated;

insert into public.entries (id, user_id, transcript, summary, status, embedding, embedding_1024, created_at)
values
  -- near at 1024; at 1536 it is the FAR one, so a wrong column choice flips the ranking.
  ('aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'near', 'near', 'enriched',
   ('[' || array_to_string(array[0.0, 1.0] || array_fill(0.0, array[1534]), ',') || ']')::extensions.halfvec(1536),
   (select vec from v where name = 'x1024')::extensions.halfvec(1024), now()),
  ('aaaaaaaa-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'far', 'far', 'enriched',
   (select vec from v where name = 'x1536')::extensions.halfvec(1536),
   (select vec from v where name = 'y1024')::extensions.halfvec(1024), now()),
  -- Embedded at 1536 only (written by the gateway worker, not yet backfilled): invisible here.
  ('aaaaaaaa-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111', 'old', 'old', 'enriched',
   (select vec from v where name = 'x1536')::extensions.halfvec(1536), null, now()),
  -- Not enriched: invisible.
  ('aaaaaaaa-0000-0000-0000-000000000004', '11111111-1111-1111-1111-111111111111', 'live', 'live', 'received',
   null, (select vec from v where name = 'x1024')::extensions.halfvec(1024), now()),
  ('bbbbbbbb-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'bob', 'bob', 'enriched',
   null, (select vec from v where name = 'x1024')::extensions.halfvec(1024), now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select id from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), 10) limit 1),
  'aaaaaaaa-0000-0000-0000-000000000001'::uuid,
  'the closest entry at 1024 ranks first'
);
select is(
  (select id from public.search_entries((select vec from v where name = 'x1536')::extensions.halfvec(1536), 10) limit 1),
  'aaaaaaaa-0000-0000-0000-000000000002'::uuid,
  'search_entries still ranks by the 1536 column'
);
select is(
  (select round(similarity::numeric, 3) from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), 10) limit 1),
  1.000,
  'similarity is 1 minus cosine distance'
);
select set_eq(
  $$ select id from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), 10) $$,
  $$ values ('aaaaaaaa-0000-0000-0000-000000000001'::uuid), ('aaaaaaaa-0000-0000-0000-000000000002'::uuid) $$,
  'only the caller''s enriched entries with a 1024 vector come back'
);
select is(
  (select count(*)::int from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), 1)),
  1, 'match_count limits results'
);
select is(
  (select count(*)::int from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), 0)),
  1, 'match_count is clamped to at least one'
);
select is(
  (select count(*)::int from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), null)),
  2, 'an explicit null match_count falls back to the default'
);
select is(
  (select count(*)::int from public.search_entries_1024(null, 10)),
  0, 'a null query_embedding returns nothing rather than an arbitrary order'
);
select throws_ok(
  $$ select * from public.search_entries_1024((select vec from v where name = 'x1536')::extensions.halfvec, 10) $$,
  '22000', null,
  'a 1536-wide vector is refused by the 1024 RPC, never compared across models'
);

-- RLS, not only the function's own filter: as Bob, Alice's 1024 vectors are unreachable.
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';
select set_eq(
  $$ select id from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), 20) $$,
  $$ values ('bbbbbbbb-0000-0000-0000-000000000001'::uuid) $$,
  'another user sees only their own rows'
);

-- anon cannot call it at all.
reset role;
set local role anon;
select throws_ok(
  $$ select * from public.search_entries_1024(null, 10) $$,
  '42501', null,
  'anon is refused EXECUTE'
);

select * from finish();
rollback;
