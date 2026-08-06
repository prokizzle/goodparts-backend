-- GOO-144 — semantic entry search ranks by similarity and never crosses users.
begin;
select plan(4);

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

select * from finish();
rollback;
