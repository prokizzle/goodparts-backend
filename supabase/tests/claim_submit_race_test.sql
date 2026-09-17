-- A submit that lands while a claim is being redeemed must not be cascade-deleted (GOO-594).
--
-- THE RACE. entries.user_id references auth.users ON DELETE CASCADE
-- (20260621000001_init_schema.sql:62). claim_anonymous_data re-owns every row from the
-- anonymous uid to the destination uid and then deletes the anonymous auth.users row. A
-- submit_entry sent with the anonymous JWT that COMMITS between those two steps inserts a row
-- still owned by the anonymous uid, which the cascade then removes. The client saw success and
-- deleted its WAV, so the take is gone with no error anywhere.
--
-- The claim already takes `for update` on its own account_merge_claims row, but the submit RPCs
-- never touch that row, so nothing serialises the two. Both sides now take the same
-- transaction-scoped advisory lock on the account being written, which is what closes the window.
--
-- AFTER the claim commits, a submit under the dead anonymous JWT can no longer silently lose the
-- take, but it used to fail as a raw foreign-key violation on profiles_user_id_fkey (23503) —
-- unclassified, and indistinguishable to the client from a transient write error. It now raises
-- `account_claimed`, which is in the admit-rejection manifest and proves no entries row was
-- written, so the caller knows to re-sign-in and resubmit rather than discard the recording.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a5940000-0000-0000-0000-00000000594a', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon594@test.dev', now(), now()),
  ('b5940000-0000-0000-0000-00000000594b', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest594@test.dev', now(), now());

-- ---------------------------------------------------------------------------
-- The lock key: one helper both sides call, so they provably agree
-- ---------------------------------------------------------------------------
select has_function('public', 'lock_account_for_write', array['uuid'],
  'there is a single helper both the claim and the submits use for the lock');

select is(
  (select prosecdef from pg_proc where proname = 'lock_account_for_write' and pronamespace = 'public'::regnamespace),
  true, 'lock_account_for_write is SECURITY DEFINER, so an unprivileged caller can take it');

-- ---------------------------------------------------------------------------
-- The submits take it, which is the half that was missing
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a5940000-0000-0000-0000-00000000594a","role":"authenticated"}';
select lives_ok($$ select public.submit_entry('a take under the anonymous session') $$,
  'a normal submit still succeeds');

set local role postgres;
select isnt(
  (select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()),
  0, 'submit_entry leaves an advisory lock held for the transaction');

-- ---------------------------------------------------------------------------
-- Once the account is gone, the submit is a classified rejection, not a raw FK error
-- ---------------------------------------------------------------------------
delete from auth.users where id = 'a5940000-0000-0000-0000-00000000594a';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a5940000-0000-0000-0000-00000000594a","role":"authenticated"}';

select throws_ok(
  $$ select public.submit_entry('a take that arrives after the claim committed') $$,
  '28000', 'account_claimed',
  'submit_entry rejects a caller whose account has been claimed away');

select throws_ok(
  $$ select public.submit_audio_entry('a5940000-0000-0000-0000-00000000594a/take.wav', 12.5) $$,
  '28000', 'account_claimed',
  'submit_audio_entry rejects it too');

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = 'a5940000-0000-0000-0000-00000000594a'),
  0, 'and wrote no entry row, which is what the manifest promises for this code');

-- ---------------------------------------------------------------------------
-- The claim takes the same lock on the account it is about to delete
-- ---------------------------------------------------------------------------
select ok(
  pg_get_functiondef((select oid from pg_proc where proname = 'claim_anonymous_data'
    and pronamespace = 'public'::regnamespace)) like '%lock_account_for_write%',
  'claim_anonymous_data takes the account lock before re-owning');

-- The ordering is what matters: the lock must be taken BEFORE the re-own, or a submit could
-- still slip in between the lock and the first update.
select ok(
  position('lock_account_for_write' in pg_get_functiondef((select oid from pg_proc
    where proname = 'claim_anonymous_data' and pronamespace = 'public'::regnamespace)))
  < position('update public.entries              set user_id' in pg_get_functiondef((select oid from pg_proc
    where proname = 'claim_anonymous_data' and pronamespace = 'public'::regnamespace))),
  'and takes it before the first re-own, not after');

select * from finish();
rollback;
