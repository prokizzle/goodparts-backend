-- GOO-874 / GOO-1023 — the 1024-wide embedding objects are the only ones. The expand step
-- (20261001000002) added them beside the 1536 ones; the contract step (GOO-1023) dropped the
-- 1536 columns, their HNSW indexes and search_entries(halfvec, integer). Asserted absolutely:
-- the 1024 columns and indexes (hnsw, halfvec_cosine_ops), no client write privilege, and
-- search_entries_1024's contract (invoker, own rows only, null handling, clamp, 1536 refused).
begin;
select plan(33);

-- ---------------------------------------------------------------------------
-- Columns: the 1024 ones are in place.
-- ---------------------------------------------------------------------------
select col_type_is('public', 'entries',              'embedding_1024', 'extensions', 'halfvec(1024)', 'entries.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'parts_knowledge_base', 'embedding_1024', 'extensions', 'halfvec(1024)', 'parts_knowledge_base.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'parts',                'embedding_1024', 'extensions', 'halfvec(1024)', 'parts.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'persons',              'embedding_1024', 'extensions', 'halfvec(1024)', 'persons.embedding_1024 is halfvec(1024)');
select col_type_is('public', 'parts',   'embedding_1024_hash', 'text', 'parts has its own 1024 cache key');
select col_type_is('public', 'persons', 'embedding_1024_hash', 'text', 'persons has its own 1024 cache key');

-- The 1536 columns are gone (GOO-1023, the contract step). Their HNSW indexes went with them.
select hasnt_column('public', 'entries',              'embedding',      'entries.embedding (1536) is dropped');
select hasnt_column('public', 'parts_knowledge_base', 'embedding',      'parts_knowledge_base.embedding (1536) is dropped');
select hasnt_column('public', 'parts',                'embedding',      'parts.embedding (1536) is dropped');
select hasnt_column('public', 'parts',                'embedding_hash', 'parts.embedding_hash (the 1536 cache key) is dropped');
select hasnt_column('public', 'persons',              'embedding',      'persons.embedding (1536) is dropped');
select hasnt_column('public', 'persons',              'embedding_hash', 'persons.embedding_hash (the 1536 cache key) is dropped');

-- ---------------------------------------------------------------------------
-- Indexes: HNSW with halfvec_cosine_ops over the 1024 column; the 1536 twins are gone.
-- ---------------------------------------------------------------------------
select is(
  pg_get_indexdef('public.entries_embedding_1024_idx'::regclass),
  'CREATE INDEX entries_embedding_1024_idx ON public.entries USING hnsw (embedding_1024 halfvec_cosine_ops)',
  'entries_embedding_1024_idx is hnsw over embedding_1024 with halfvec_cosine_ops'
);
select is(
  pg_get_indexdef('public.parts_kb_embedding_1024_idx'::regclass),
  'CREATE INDEX parts_kb_embedding_1024_idx ON public.parts_knowledge_base USING hnsw (embedding_1024 halfvec_cosine_ops)',
  'parts_kb_embedding_1024_idx is hnsw over embedding_1024 with halfvec_cosine_ops'
);
select hasnt_index('public', 'entries',              'entries_embedding_idx',  'the 1536 entries index is gone');
select hasnt_index('public', 'parts_knowledge_base', 'parts_kb_embedding_idx', 'the 1536 parts_knowledge_base index is gone');

-- ---------------------------------------------------------------------------
-- Client privileges: no client role holds any column-level privilege on a 1024 column (the
-- 1536 columns had none either), and no client can write a vector or cache key.
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int
     from information_schema.column_privileges
    where table_schema = 'public'
      and grantee in ('anon', 'authenticated', 'PUBLIC')
      and privilege_type in ('INSERT', 'UPDATE', 'REFERENCES')
      and (table_name, column_name) in (('entries', 'embedding_1024'),
                                        ('parts_knowledge_base', 'embedding_1024'),
                                        ('parts', 'embedding_1024'), ('parts', 'embedding_1024_hash'),
                                        ('persons', 'embedding_1024'), ('persons', 'embedding_1024_hash'))),
  0,
  'no client role holds a write or REFERENCES privilege on a 1024 column'
);
select ok(
  not has_column_privilege('authenticated', 'public.parts'::regclass, 'embedding_1024_hash', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.persons'::regclass, 'embedding_1024_hash', 'INSERT')
  and not has_column_privilege('authenticated', 'public.entries'::regclass, 'embedding_1024', 'UPDATE'),
  'no client can write a 1024 vector or cache key'
);

-- ---------------------------------------------------------------------------
-- search_entries_1024 is the only journal search RPC; search_entries (1536) is dropped.
-- ---------------------------------------------------------------------------
select has_function('public', 'search_entries_1024', array['extensions.halfvec', 'integer'], 'search_entries_1024(halfvec, integer) exists');
select hasnt_function('public', 'search_entries', array['extensions.halfvec', 'integer'], 'search_entries(halfvec, integer) (1536) is dropped');
select is(
  (select row(p.prosecdef, p.provolatile, p.proconfig, pg_get_function_result(p.oid))::text
     from pg_proc p where p.oid = 'public.search_entries_1024(extensions.halfvec, integer)'::regprocedure),
  row(false, 's'::"char", array['search_path=""'],
      'TABLE(id uuid, title text, summary text, mood_primary text, mood_score numeric, themes text[], created_at timestamp with time zone, similarity double precision)')::text,
  'search_entries_1024: invoker, stable, empty search_path, the journal-search result columns'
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

-- ---------------------------------------------------------------------------
-- Behaviour: ranking, own rows only, null handling, clamp.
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

insert into public.entries (id, user_id, transcript, summary, status, embedding_1024, created_at)
values
  ('aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'near', 'near', 'enriched',
   (select vec from v where name = 'x1024')::extensions.halfvec(1024), now()),
  ('aaaaaaaa-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'far', 'far', 'enriched',
   (select vec from v where name = 'y1024')::extensions.halfvec(1024), now()),
  -- Enriched but never embedded: invisible.
  ('aaaaaaaa-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111', 'old', 'old', 'enriched',
   null, now()),
  -- Not enriched: invisible.
  ('aaaaaaaa-0000-0000-0000-000000000004', '11111111-1111-1111-1111-111111111111', 'live', 'live', 'received',
   (select vec from v where name = 'x1024')::extensions.halfvec(1024), now()),
  ('bbbbbbbb-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'bob', 'bob', 'enriched',
   (select vec from v where name = 'x1024')::extensions.halfvec(1024), now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select id from public.search_entries_1024((select vec from v where name = 'x1024')::extensions.halfvec(1024), 10) limit 1),
  'aaaaaaaa-0000-0000-0000-000000000001'::uuid,
  'the closest entry at 1024 ranks first'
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
