-- GOO-144 — semantic entry search ranks by similarity and never crosses users.
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, summary, status, embedding, created_at)
values
  ('aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'near', 'near', 'enriched',
   ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536), now()),
  ('aaaaaaaa-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'far', 'far', 'enriched',
   ('[' || array_to_string(array[0.0, 1.0] || array_fill(0.0, array[1534]), ',') || ']')::extensions.halfvec(1536), now()),
  ('bbbbbbbb-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'bob', 'bob', 'enriched',
   ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536), now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select id from public.search_entries(
    ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536), 10
  ) limit 1),
  'aaaaaaaa-0000-0000-0000-000000000001'::uuid,
  'the closest entry ranks first'
);
select is(
  (select count(*)::integer from public.search_entries(
    ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536), 10
  )),
  2,
  'only the signed-in user entries are returned'
);
select is(
  (select count(*)::integer from public.search_entries(
    ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536), 1
  )),
  1,
  'match_count limits results'
);
select is(
  (select count(*)::integer from public.search_entries(
    ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536), 0
  )),
  1,
  'match_count is clamped to at least one'
);


-- --- explicit nulls (GOO-144 follow-up) --------------------------------------------
-- A default applies to an OMITTED argument, never to an explicit null, and
-- `greatest`/`least` ignore null arguments — so `least(greatest(null,1),20)` folded to
-- 1 and a caller passing `match_count => null` got ONE row instead of ten. Nothing
-- escaped RLS (the function is security invoker and filters on auth.uid()), but the
-- signature promised something it did not deliver.

select is(
  (select count(*)::int from public.search_entries(
    ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536),
    null
  )),
  2, 'an explicit null match_count falls back to the default, not to one row');

-- The cap still binds. Asserted alongside the null case so a future coalesce cannot be
-- "fixed" into ignoring the upper bound.
select is(
  (select count(*)::int from public.search_entries(
    ('[' || array_to_string(array[1.0] || array_fill(0.0, array[1535]), ',') || ']')::extensions.halfvec(1536),
    1
  )),
  1, 'an explicit match_count is still honoured');

-- A null vector has no meaningful ordering, so the query is refused rather than answered
-- with arbitrary rows. Still the caller's own rows either way — this is about the answer
-- being honest, not about containment.
select is(
  (select count(*)::int from public.search_entries(null, 10)),
  0, 'a null query_embedding returns nothing rather than an arbitrary order');

select * from finish();
rollback;
