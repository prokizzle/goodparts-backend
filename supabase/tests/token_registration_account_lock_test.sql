-- Token registration serialises against an account claim (GOO-749, 20260925000001).
--
-- claim_anonymous_data re-owns push_tokens and live_activity_tokens, then deletes the anonymous
-- account. A registration that committed between those two steps was cascaded away with it.
-- Both registration RPCs now take lock_account_for_write, the same key the claim takes, and a
-- registration that arrives after the claim committed is refused as account_claimed.
begin;
select plan(8);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('a7490000-0000-0000-0000-000000007490', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'anon749@test.dev', now(), now(), true);

-- ---- Each registration holds the account lock for its transaction ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7490000-0000-0000-0000-000000007490","role":"authenticated"}';
select lives_ok($$ select public.register_push_token('ExponentPushToken[749]', 'ios') $$,
  'a push token still registers normally');
set local role postgres;
select isnt(
  (select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()),
  0, 'register_push_token leaves an advisory lock held for the transaction');

select ok(
  pg_get_functiondef('public.register_push_token(text, text)'::regprocedure) like '%lock_account_for_write(v_uid)%'
  and pg_get_functiondef('public.register_live_activity_token(text)'::regprocedure) like '%lock_account_for_write(v_uid)%',
  'both registration RPCs take the same account lock the claim takes');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7490000-0000-0000-0000-000000007490","role":"authenticated"}';
select lives_ok($$ select public.register_live_activity_token('live-749') $$,
  'a Live Activity token still registers normally');
set local role postgres;

-- ---- Once the account has been claimed away, registration is refused, not cascaded ----
delete from auth.users where id = 'a7490000-0000-0000-0000-000000007490';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7490000-0000-0000-0000-000000007490","role":"authenticated"}';
select throws_ok(
  $$ select public.register_push_token('ExponentPushToken[749-late]', 'ios') $$,
  '28000', 'account_claimed',
  'a push registration under a claimed-away account is refused as account_claimed');
select throws_ok(
  $$ select public.register_live_activity_token('live-749-late') $$,
  '28000', 'account_claimed',
  'and so is a Live Activity registration');
set local role postgres;

select is(
  (select count(*)::int from public.push_tokens where token = 'ExponentPushToken[749-late]'),
  0, 'the refused push token was not written');
select is(
  (select count(*)::int from public.live_activity_tokens where token = 'live-749-late'),
  0, 'nor the refused Live Activity token');

select * from finish();
rollback;
