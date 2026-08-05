-- Column privileges for the cached entity embeddings (20260730000001). Run with:
-- supabase test db
--
-- parts.embedding / persons.embedding are derived, server-managed values. A client that
-- could write them would poison duplicate detection for its own account: the cache is
-- keyed by a hash of the embed text, so a forged (vector, hash) pair is served as a hit
-- and never recomputed. These assertions pin the lock in place.

begin;
select plan(16);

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
-- rather than assumed: the worker writes `${literal}::extensions.halfvec(1536)`, and a
-- column of the wrong width or base type would fail at runtime inside a non-fatal stage,
-- where the error is swallowed and the only symptom is duplicate detection quietly
-- degrading to heuristic-only.
select has_column('public', 'parts', 'embedding', 'parts.embedding exists');
select has_column('public', 'parts', 'embedding_hash', 'parts.embedding_hash exists');
select has_column('public', 'persons', 'embedding', 'persons.embedding exists');
select has_column('public', 'persons', 'embedding_hash', 'persons.embedding_hash exists');

select is(
  (select format_type(atttypid, atttypmod) from pg_attribute
    where attrelid = 'public.parts'::regclass and attname = 'embedding'),
  'halfvec(1536)', 'parts.embedding is halfvec(1536)'
);
select is(
  (select format_type(atttypid, atttypmod) from pg_attribute
    where attrelid = 'public.persons'::regclass and attname = 'embedding'),
  'halfvec(1536)', 'persons.embedding is halfvec(1536)'
);
select is(
  (select data_type from information_schema.columns
    where table_schema = 'public' and table_name = 'parts' and column_name = 'embedding_hash'),
  'text', 'parts.embedding_hash is text'
);
select is(
  (select data_type from information_schema.columns
    where table_schema = 'public' and table_name = 'persons' and column_name = 'embedding_hash'),
  'text', 'persons.embedding_hash is text'
);

-- The column lock must withhold EXACTLY the two new columns -- for every verb that can
-- write them, on both tables. Derived from information_schema rather than restating the
-- migration's grant lists, because restating them reproduces the two bugs this guards
-- against: the first UPDATE list was enumerated from the initial schema and silently
-- dropped `summary` (added later by 20260627000002), and the first version of this
-- migration locked UPDATE while leaving INSERT table-wide, so a forged
-- (embedding, embedding_hash) pair could still arrive on a client INSERT. A hand-written
-- list cannot catch its own omission; these comparisons catch every future one.
-- UPDATE on parts is no longer a column-list question: 20260804000001 (GOO-334) revoked it
-- outright, on the finding that no client ever used it. So this is now the same
-- zero-privilege assertion made for persons below, and the derivation described above
-- applies only to the INSERT comparison that follows.
select is(
  (select count(*)::int from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public'
      and table_name = 'parts' and privilege_type = 'UPDATE'),
  0,
  'parts: UPDATE stays fully revoked, so the new columns need no separate lock there'
);

select is(
  (select string_agg(column_name, ',' order by column_name)
     from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public'
      and table_name = 'parts' and privilege_type = 'INSERT'),
  (select string_agg(column_name, ',' order by column_name)
     from information_schema.columns
    where table_schema = 'public' and table_name = 'parts'
      and column_name not in ('embedding', 'embedding_hash')),
  'parts: authenticated keeps INSERT on every column except the two server-managed ones'
);

select is(
  (select string_agg(column_name, ',' order by column_name)
     from information_schema.column_privileges
    where grantee = 'authenticated' and table_schema = 'public'
      and table_name = 'persons' and privilege_type = 'INSERT'),
  (select string_agg(column_name, ',' order by column_name)
     from information_schema.columns
    where table_schema = 'public' and table_name = 'persons'
      and column_name not in ('embedding', 'embedding_hash')),
  'persons: authenticated keeps INSERT on every column except the two server-managed ones'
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
  $$ update public.parts set embedding_hash = 'forged'
      where id = 'aaaaaaaa-0000-0000-0000-000000000001' $$,
  '42501',
  null,
  'authenticated cannot write parts.embedding_hash'
);

select throws_ok(
  $$ update public.persons set embedding_hash = 'forged'
      where id = 'bbbbbbbb-0000-0000-0000-000000000001' $$,
  '42501',
  null,
  'authenticated cannot write persons.embedding_hash'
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
