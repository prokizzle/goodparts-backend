-- register_live_activity_token: a card belongs to whoever is signed in right now, and one
-- user must never be able to reach another's Lock Screen (GOO-355).
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('e3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ari@test.dev', now(), now(), true),
  ('f4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bo@test.dev', now(), now(), false);

set local role authenticated;
set local request.jwt.claims = '{"sub":"e3333333-3333-3333-3333-333333333333","role":"authenticated"}';

select lives_ok(
  $$ select public.register_live_activity_token('80a1b2c3') $$,
  'a signed-in caller can register an activity token');

reset role;
select is(
  (select user_id from public.live_activity_tokens where token = '80a1b2c3'),
  'e3333333-3333-3333-3333-333333333333'::uuid,
  'the token is owned by the caller, not by anything the caller passed');

-- startOrUpdate runs on every pipeline tick and the client deduplicates, but a retry after
-- a failed round trip re-sends the same token. That must not accumulate rows.
set local role authenticated;
set local request.jwt.claims = '{"sub":"e3333333-3333-3333-3333-333333333333","role":"authenticated"}';
select lives_ok(
  $$ select public.register_live_activity_token('80a1b2c3') $$,
  'registering the same token again is idempotent');
reset role;
select is(
  (select count(*)::int from public.live_activity_tokens where token = '80a1b2c3'),
  1, 'the same token never yields a second row');

-- A second account signs in on the same install. Keyed on the token, so the row re-points
-- rather than being duplicated — otherwise the worker would end a card Bo is watching
-- because Ari's pipeline finished.
set local role authenticated;
set local request.jwt.claims = '{"sub":"f4444444-4444-4444-4444-444444444444","role":"authenticated"}';
select lives_ok(
  $$ select public.register_live_activity_token('80a1b2c3') $$,
  'a second account on the same install can claim the token');
reset role;
select is(
  (select user_id from public.live_activity_tokens where token = '80a1b2c3'),
  'f4444444-4444-4444-4444-444444444444'::uuid,
  'the token now belongs to whoever is signed in, with no row left behind');

-- Rows pile up because a token dies unannounced with its activity and the client has
-- nothing to delete. The age sweep is one of the two things that bounds the table.
insert into public.live_activity_tokens (token, user_id, created_at)
values ('ancient', 'f4444444-4444-4444-4444-444444444444', now() - interval '9 hours');
set local role authenticated;
set local request.jwt.claims = '{"sub":"f4444444-4444-4444-4444-444444444444","role":"authenticated"}';
select lives_ok(
  $$ select public.register_live_activity_token('fresh') $$,
  'registering also sweeps the caller''s expired tokens');
reset role;
select is(
  (select count(*)::int from public.live_activity_tokens where token = 'ancient'),
  0, 'a token older than ActivityKit''s eight-hour ceiling is definitively dead and removed');

-- The client must not be able to read the table it writes through the RPC. An activity
-- token is a capability to write on someone's Lock Screen.
set local role authenticated;
set local request.jwt.claims = '{"sub":"e3333333-3333-3333-3333-333333333333","role":"authenticated"}';
select throws_ok(
  $$ select count(*) from public.live_activity_tokens $$,
  '42501',
  'permission denied for table live_activity_tokens',
  'a client cannot read the token table directly');

-- anon must not even reach the function body.
--
-- Read what this does and does not cover. On the LOCAL stack anon never held EXECUTE, so
-- this passes with or without 20260807000001 — it cannot detect the hosted-only default
-- privilege that migration exists to undo, and it was checked against production directly
-- instead. What it does guard is the opposite regression: a future migration explicitly
-- granting anon, which would fail here.
reset role;
set local role anon;
select throws_ok(
  $$ select public.register_live_activity_token('anon-must-not-reach-this') $$,
  '42501',
  'permission denied for function register_live_activity_token',
  'anon cannot execute the RPC at all, not merely fail its auth check');
reset role;

select * from finish();
rollback;
