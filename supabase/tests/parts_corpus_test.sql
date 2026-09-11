-- The shared IFS archetype corpus (GOO-333): seeded, shared, and still server-only.
begin;
select plan(7);

-- Seeded at all. The whole point of the ticket was that this table had never held a row.
select cmp_ok(
  (select count(*)::int from public.parts_knowledge_base where source = 'corpus'),
  '>=', 20,
  'the shared corpus is seeded');

-- SHARED, not owned. A null user_id is what makes these rows the corpus rather than one
-- user's private entries, and it is what lets every account match against them.
select is(
  (select count(*)::int from public.parts_knowledge_base where source = 'corpus' and user_id is not null),
  0, 'every corpus row is shared, with no owner');

-- Every IFS protector/burden category is represented. A corpus missing a whole category
-- would silently bias matching toward the ones present.
select is(
  (select count(distinct role_category)::int from public.parts_knowledge_base where user_id is null),
  4, 'managers, firefighters, exiles and unspecified protectors are all present');

select is(
  (select count(*)::int from public.parts_knowledge_base
    where user_id is null and role_category = 'UNKNOWN'),
  0, 'no corpus archetype is left uncategorised');

-- Text is seeded; vectors are not. A migration must be deterministic and offline, so
-- embedding happens afterwards via the worker's POST /admin/backfill-corpus-embeddings.
-- The consumer has to
-- tolerate a null embedding — an unembedded row is invisible to a similarity search
-- rather than wrong.
select is(
  (select count(*)::int from public.parts_knowledge_base where user_id is null and name is null),
  0, 'every archetype has a name for the embedder to work from');

-- Idempotency has to be enforced, not merely intended: without the unique index the
-- insert would duplicate every archetype on a re-run.
select throws_ok(
  $$ insert into public.parts_knowledge_base (user_id, name, canonical_name, role_category, source)
     values (null, 'Duplicate Critic', 'inner_critic', 'MANAGER', 'corpus') $$,
  '23505',
  null,
  'a second corpus row cannot claim an archetype that already exists');

-- Unchanged from rls_test, restated here because seeding rows is exactly the moment
-- someone might assume the table became client-readable.
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$ select count(*) from public.parts_knowledge_base $$,
  '42501',
  null,
  'seeding the corpus did not make it readable by clients');

select * from finish();
rollback;
