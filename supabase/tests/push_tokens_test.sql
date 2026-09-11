-- register_push_token: an install can change hands, and one user must never be able to
-- reach another's device (GOO-355).
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('c1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'cara@test.dev', now(), now(), true),
  ('d2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dev@test.dev', now(), now(), false);

set local role authenticated;
set local request.jwt.claims = '{"sub":"c1111111-1111-1111-1111-111111111111","role":"authenticated"}';

select lives_ok(
  $$ select public.register_push_token('ExponentPushToken[aaa]', 'ios') $$,
  'a signed-in caller can register a token');

reset role;
select is(
  (select user_id from public.push_tokens where token = 'ExponentPushToken[aaa]'),
  'c1111111-1111-1111-1111-111111111111'::uuid,
  'the token is owned by the caller, not by anything the caller passed');

-- Re-registering the same token is the every-launch case and must not accumulate rows.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.register_push_token('ExponentPushToken[aaa]', 'ios') $$,
  'registering the same token again is idempotent');
reset role;
select is(
  (select count(*)::int from public.push_tokens where token = 'ExponentPushToken[aaa]'),
  1, 'the same token never yields a second row');

-- The device changes hands. This is the case a composite key would get wrong: the old
-- row would survive and the worker would push Cara's completions to Dev's phone.
set local role authenticated;
set local request.jwt.claims = '{"sub":"d2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.register_push_token('ExponentPushToken[aaa]', 'ios') $$,
  'a second account on the same install can claim the token');
reset role;
select is(
  (select user_id from public.push_tokens where token = 'ExponentPushToken[aaa]'),
  'd2222222-2222-2222-2222-222222222222'::uuid,
  'the token now belongs to whoever holds the device, with no row left behind');

-- The client must not be able to read the table it writes through the RPC. A token is a
-- capability to notify a device; enumerating them is enumerating other people's phones.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$ select count(*) from public.push_tokens $$,
  '42501',
  'permission denied for table push_tokens',
  'a client cannot read the token table directly');

select throws_ok(
  $$ select public.register_push_token('ExponentPushToken[bbb]', 'web') $$,
  '22023',
  'invalid_platform',
  'an unrecognised platform is rejected rather than stored');

-- Null is not the same as "unrecognised": `null not in (...)` is null, which PL/pgSQL's
-- `if` treats as false, so without an explicit check this would skip validation and fail
-- later on the CHECK constraint with an error naming the column instead of the argument.
select throws_ok(
  $$ select public.register_push_token('ExponentPushToken[ccc]', null) $$,
  '22023',
  'invalid_platform',
  'a null platform is rejected by the validation, not by the constraint');

select throws_ok(
  $$ select public.register_push_token(null, 'ios') $$,
  '22023',
  'token_required',
  'a null token is rejected before it reaches the insert');

-- anon must not even reach the function body. Same caveat as live_activity_tokens_test:
-- the LOCAL stack never granted anon EXECUTE, so this passes with or without
-- 20260807000001 and cannot detect the hosted-only default privilege. It guards the
-- opposite regression — a later migration explicitly granting anon.
reset role;
set local role anon;
select throws_ok(
  $$ select public.register_push_token('ExponentPushToken[zzz]', 'ios') $$,
  '42501',
  'permission denied for function register_push_token',
  'anon cannot execute the RPC at all, not merely fail its auth check');
reset role;

select * from finish();
rollback;
