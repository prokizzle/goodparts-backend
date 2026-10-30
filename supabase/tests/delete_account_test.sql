-- delete_account RPC: an authenticated user deletes ONLY their own auth.users row
-- and (via ON DELETE CASCADE) all their data, never another user's; anon blocked.
begin;
select plan(7);

-- Two users.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice + Bob each get a part and an entry (cascade targets).
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('c0000000-0000-0000-0000-00000000000a', 'a1111111-1111-1111-1111-111111111111',
   'Alice Part', 'alice_part', 'MANAGER', 1, now(), now()),
  ('c0000000-0000-0000-0000-00000000000b', 'b2222222-2222-2222-2222-222222222222',
   'Bob Part', 'bob_part', 'MANAGER', 1, now(), now());
insert into public.entries (id, user_id, transcript, status)
values
  ('e0000000-0000-0000-0000-00000000000a', 'a1111111-1111-1111-1111-111111111111', 'alice', 'enriched'),
  ('e0000000-0000-0000-0000-00000000000b', 'b2222222-2222-2222-2222-222222222222', 'bob', 'enriched');

-- Alice has an FK-less llm_calls row (soft user_id) — must be purged explicitly.
insert into public.llm_calls (user_id, stage, model, provider, latency_ms)
values ('a1111111-1111-1111-1111-111111111111', 'analyze', 'test-model', 'bedrock', 1);

-- ---- Become Alice and delete her account ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'Alice can delete her own account');

set local role postgres;
select is((select count(*)::int from auth.users where id = 'a1111111-1111-1111-1111-111111111111'),
          0, 'the auth.users row is removed');
select is((select count(*)::int from public.parts where user_id = 'a1111111-1111-1111-1111-111111111111'),
          0, 'the user''s parts are cascade-deleted');
select is((select count(*)::int from public.entries where user_id = 'a1111111-1111-1111-1111-111111111111'),
          0, 'the user''s entries are cascade-deleted');
select is((select count(*)::int from public.llm_calls where user_id = 'a1111111-1111-1111-1111-111111111111'),
          0, 'the user''s FK-less llm_calls rows are explicitly purged');

-- Bob is entirely untouched.
select is((select count(*)::int from public.parts where user_id = 'b2222222-2222-2222-2222-222222222222'),
          1, 'another user''s data is untouched');

-- ---- anon cannot execute ----
set local role anon;
set local "request.jwt.claims" = '';
select throws_ok(
  $$ select public.delete_account() $$,
  '42501', null, 'anon cannot execute delete_account (blocked by the execute grant)'
);

select * from finish();
rollback;
