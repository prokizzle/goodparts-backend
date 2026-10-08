-- Column privileges for the cached entity embeddings (20260730000001). Run with:
-- supabase test db
--
-- parts.embedding_1024 / persons.embedding_1024 are derived, server-managed values. A client that
-- could write them would poison duplicate detection for its own account: the cache is
-- keyed by a hash of the embed text, so a forged (vector, hash) pair is served as a hit
-- and never recomputed. These assertions pin the lock in place. The 1536 cache
-- (embedding / embedding_hash) was dropped by the GOO-1023 contract step; the 1024 one
-- (20261001000002) is the only cache left.

begin;
select plan(22);

-- ---------------------------------------------------------------------------
-- Seed as the privileged migration role
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now());

insert into public.profiles (user_id) values ('11111111-1111-1111-1111-111111111111');

insert into public.parts (id, user_id, name, canonical_name)
values ('aaaaaaaa-0000-0000-0000-000000000001',
        '11111111-1111-1111-1111-111111111111', 'The Critic', 'the_critic');

insert into public.persons (id, user_id, name, canonical_name)
values ('bbbbbbbb-0000-0000-0000-000000000001',
        '11111111-1111-1111-1111-111111111111', 'Sam', 'sam');

-- Columns exist, AND carry the storage type the worker casts to. The type is asserted
-- rather than assumed: the worker writes `${literal}::extensions.halfvec(1024)`
-- (worker/src/embedding-width.ts), and a column of the wrong width or base type would fail at
-- runtime inside a non-fatal stage, where the error is swallowed and the only symptom is
-- duplicate detection quietly degrading to heuristic-only.
select has_column('public', 'parts', 'embedding_1024', 'parts.embedding_1024 exists');
select has_column('public', 'parts', 'embedding_1024_hash', 'parts.embedding_1024_hash exists');
select has_column('public', 'persons', 'embedding_1024', 'persons.embedding_1024 exists');
select has_column('public', 'persons', 'embedding_1024_hash', 'persons.embedding_1024_hash exists');

select is(
  (select format_type(atttypid, atttypmod) from pg_attribute
    where attrelid = 'public.parts'::regclass and attname = 'embedding_1024'),
  'halfvec(1024)', 'parts.embedding_1024 is halfvec(1024)'
);
select is(
  (select format_type(atttypid, atttypmod) from pg_attribute
    where attrelid = 'public.persons'::regclass and attname = 'embedding_1024'),
  'halfvec(1024)', 'persons.embedding_1024 is halfvec(1024)'
);
select is(
  (select data_type from information_schema.columns
    where table_schema = 'public' and table_name = 'parts' and column_name = 'embedding_1024_hash'),
  'text', 'parts.embedding_1024_hash is text'
);
select is(
  (select data_type from information_schema.columns
    where table_schema = 'public' and table_name = 'persons' and column_name = 'embedding_1024_hash'),
  'text', 'persons.embedding_1024_hash is text'
);

-- The 1536 cache is gone (GOO-1023).
select hasnt_column('public', 'parts', 'embedding', 'parts.embedding (1536) is dropped');
select hasnt_column('public', 'parts', 'embedding_hash', 'parts.embedding_hash (1536 cache key) is dropped');
select hasnt_column('public', 'persons', 'embedding', 'persons.embedding (1536) is dropped');
select hasnt_column('public', 'persons', 'embedding_hash', 'persons.embedding_hash (1536 cache key) is dropped');

-- These were column-list comparisons, derived from information_schema so that a re-grant
-- could not silently omit a column -- which had already happened once, when the first
-- UPDATE list was enumerated from the initial schema and dropped `summary`.
--
-- There is no list left to compare. 20260804000001 (GOO-334) revoked UPDATE on parts, and
-- 20260805000001 (GOO-340) revoked INSERT on both tables, each on the finding that no client
-- ever used them -- the goodparts client contains no `.insert()` or `.upsert()` at all, and
-- every write goes through a SECURITY DEFINER RPC.
--
-- So the assertion is now the stronger one: `authenticated` holds NO write privilege on
-- either table, by any verb, on any column. The embedding columns need no separate lock
-- because nothing is granted to withhold them from, and a future column is unreachable by
-- default rather than by remembering to exclude it.
select is(
  (select count(*)::int from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public'
      and table_name = 'parts' and privilege_type = 'UPDATE'),
  0,
  'parts: UPDATE stays fully revoked, so the new columns need no separate lock there'
);

select is(
  (select count(*)::int from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public'
      and table_name = 'parts' and privilege_type = 'INSERT'),
  0,
  'parts: INSERT is fully revoked from authenticated'
);

select is(
  (select count(*)::int from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public'
      and table_name = 'persons' and privilege_type = 'INSERT'),
  0,
  'persons: INSERT is fully revoked from authenticated'
);

select is(
  (select count(*)::int from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public'
      and table_name = 'persons' and privilege_type = 'UPDATE'),
  0,
  'persons: UPDATE stays fully revoked, so the new columns need no separate lock there'
);

-- ---------------------------------------------------------------------------
-- Become Alice — her OWN rows, so anything rejected below is a column privilege
-- failure and not RLS. That distinction is the point: RLS already stops her
-- touching other users' rows; this is about her not writing her own derived state.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select throws_ok(
  $$ update public.parts set embedding_1024_hash = 'forged'
      where id = 'aaaaaaaa-0000-0000-0000-000000000001' $$,
  '42501',
  null,
  'authenticated cannot write parts.embedding_1024_hash'
);

select throws_ok(
  $$ update public.persons set embedding_1024_hash = 'forged'
      where id = 'bbbbbbbb-0000-0000-0000-000000000001' $$,
  '42501',
  null,
  'authenticated cannot write persons.embedding_1024_hash'
);

-- This asserted `lives_ok` until 20260804000001 (GOO-334), on the principle that the
-- column lock must not cost the client a privilege it had. The audit for that migration
-- found the privilege was one no client used: `parts` is read twice in
-- src/supabase/journal.ts and never written, because every mutation goes through a
-- SECURITY DEFINER RPC. part_mutations_test.sql covers that path, which is the surface
-- that actually has to keep working.
select throws_ok(
  $$ update public.parts set color = '#ff0000'
      where id = 'aaaaaaaa-0000-0000-0000-000000000001' $$,
  '42501',
  null,
  'authenticated cannot write parts directly; mutations go through the RPCs'
);

-- The grant assertions above read information_schema; these exercise the effect. Alice is
-- inserting rows she would OWN, so a rejection here is a column/table privilege failure and
-- not RLS -- which is the distinction that matters, because parts_owner_all's WITH CHECK
-- would already have stopped her inserting somebody else's row. What 20260805000001 removed
-- is her ability to insert her own.
select throws_ok(
  $$ insert into public.parts (user_id, name, canonical_name)
     values ('11111111-1111-1111-1111-111111111111', 'Smuggled', 'smuggled') $$,
  '42501',
  null,
  'authenticated cannot insert a part directly; parts arrive from the pipeline'
);

select throws_ok(
  $$ insert into public.persons (user_id, name, canonical_name)
     values ('11111111-1111-1111-1111-111111111111', 'Smuggled', 'smuggled') $$,
  '42501',
  null,
  'authenticated cannot insert a person directly'
);

-- persons UPDATE was already fully revoked (20260709000005_mention_kind), so the new
-- column needed no extra lock there. Assert that premise rather than trusting it.
select throws_ok(
  $$ update public.persons set name = 'Samuel'
      where id = 'bbbbbbbb-0000-0000-0000-000000000001' $$,
  '42501',
  null,
  'persons UPDATE remains fully revoked from authenticated'
);

select * from finish();
rollback;
