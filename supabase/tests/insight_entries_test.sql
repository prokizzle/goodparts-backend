-- insight_entries: the evidence linking an insight to the entries it was drawn from.
-- Run with: supabase test db
--
-- These rows are the receipts behind a claim the app makes about the user, so the
-- guarantees under test are (a) a user can only ever read their own, (b) only the server
-- may write them, and (c) they cannot outlive either end of the link — a stale receipt
-- pointing at a deleted entry, or surviving a synthesis that replaced the insight, would
-- show the user evidence for a claim that no longer exists.

begin;
select plan(8);

-- ---------------------------------------------------------------------------
-- Seed (as the privileged migration role)
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@test.dev', now(), now());

insert into public.entries (id, user_id, transcript)
values
  ('aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'alice older entry'),
  ('aaaaaaaa-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'alice other entry'),
  ('bbbbbbbb-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'bob entry');

insert into public.insights (id, user_id, type, title, body)
values
  ('cccccccc-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'pattern', 'Alice claim', 'B'),
  ('dddddddd-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'pattern', 'Bob claim', 'B');

insert into public.insight_entries (insight_id, entry_id, user_id)
values
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111'),
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111'),
  ('dddddddd-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222');

-- ---------------------------------------------------------------------------
-- Structural guarantees (still the privileged role)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.insight_entries (insight_id, entry_id, user_id)
     values ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001',
             '11111111-1111-1111-1111-111111111111') $$,
  '23505',
  null,
  'the same entry cannot be linked to the same insight twice'
);

-- Every synthesis deletes and re-inserts the user's insights. If the linkage did not go
-- with them, the next run would render receipts belonging to a claim that no longer exists.
select lives_ok(
  $$ delete from public.insights where id = 'dddddddd-0000-0000-0000-000000000001' $$,
  'deleting an insight is allowed server-side'
);
select is(
  (select count(*)::int from public.insight_entries
    where insight_id = 'dddddddd-0000-0000-0000-000000000001'),
  0,
  'deleting an insight cascades its evidence away'
);

-- A user deleting an entry must not leave it cited as evidence somewhere else.
select lives_ok(
  $$ delete from public.entries where id = 'aaaaaaaa-0000-0000-0000-000000000002' $$,
  'deleting an entry is allowed'
);
select is(
  (select count(*)::int from public.insight_entries
    where entry_id = 'aaaaaaaa-0000-0000-0000-000000000002'),
  0,
  'deleting an entry cascades away any evidence citing it'
);

-- ---------------------------------------------------------------------------
-- Become Alice
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select count(*)::int from public.insight_entries),
  1,
  'alice sees only her own remaining evidence row (RLS row isolation)'
);

select is(
  (select count(*)::int from public.insight_entries
    where user_id = '22222222-2222-2222-2222-222222222222'),
  0,
  'alice cannot see evidence belonging to bob'
);

-- Evidence is server-derived: it records what the model actually cited. A client that
-- could write it could manufacture a receipt for a claim the app never made.
select throws_ok(
  $$ insert into public.insight_entries (insight_id, entry_id, user_id)
     values ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001',
             '11111111-1111-1111-1111-111111111111') $$,
  '42501',
  null,
  'alice CANNOT write her own evidence rows (server-only table)'
);

select * from finish();
rollback;
