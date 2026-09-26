-- The account claim carries a live subscription from the anonymous account (GOO-765).
--
-- THE BUG. Someone buys while still anonymous (account A), then signs in to an existing account
-- (P). RevenueCat keeps the store subscription on the customer that bought it, which is A, so
-- the webhook (worker/src/db.ts upsertSubscription) wrote the purchase to A's profiles row.
-- claim_anonymous_data then carried trial_entries_used across and deleted A's row with the
-- subscription still on it, because "the target's row still wins". P kept NULL, and since the
-- trial gate reads NULL as never subscribed (GOO-764, 20260926000005) and counts takes in flight
-- (GOO-767, 20260926000013), P was refused at the trial cap while paying. This is the App Review
-- path: an anonymous reviewer buys, then signs in to the demo account.
--
-- THE RULE. The claim copies A's (status, expiry) to P when A is 'active' or 'inGracePeriod'
-- with an expiry in the future, and P is not live by the gate's own test (status 'active' or
-- 'inGracePeriod', expiry null or in the future). Nothing else is carried. The ordering key
-- becomes greatest(P's, A's) so it never moves backwards.
--
--   A \ P                          | none / NULL | expired | active, lapsed | live (any expiry)
--   -------------------------------+-------------+---------+----------------+------------------
--   none / NULL / expired          | -           | -       | -              | -
--   active or grace, lapsed        | -           | -       | -              | -
--   active or grace, no expiry     | -           | -       | -              | -
--   active or grace, future expiry | carried     | carried | carried        | -
--
-- Three cells differ from a literal "newer wins", on purpose:
--   * P expired and NEWER than a live A (case 5): carried. The two event streams belong to
--     different RevenueCat customers, so their times do not rank the two entitlements. P's
--     later time is kept as the key.
--   * P live and A live and newer (cases 3, 14, 15): not carried. The gate's answer is the same
--     either way, P's own stream keeps writing the row, and A's time as the key would make the
--     webhook refuse P's own events dated between the two.
--   * A active with no expiry (cases 12, 13): not carried. A TRANSFER without
--     expiration_at_ms writes that state, so it usually means "expiry unknown", not "never
--     expires". On A, A's own EXPIRATION would end it; carried to P, nothing could, because
--     A's events fail on the deleted uid. P would keep access for good, and every Restore on a
--     new anonymous account followed by a sign-in would hand another account the same.
--
-- The webhook section replays upsertSubscription's SQL after the claims, to show a later event
-- for P still applies (a TRANSFER included) and a stale one still does not.
begin;
select plan(52);

-- a7650000-...-NN anonymous, d7650000-...-NN destination, c7650000-...-NN claim token.
create function pg_temp.a(n integer) returns uuid language sql immutable as
  $$ select ('a7650000-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.d(n integer) returns uuid language sql immutable as
  $$ select ('d7650000-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
select u.id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       u.id::text || '@test.dev', now(), now(), u.anon
  from generate_series(1, 15) n
 cross join lateral (values (pg_temp.a(n), true), (pg_temp.d(n), false)) u(id, anon);

insert into public.account_merge_claims (token, anon_user_id, created_at)
select ('c7650000-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid, pg_temp.a(n), now()
  from generate_series(1, 15) n;

-- The fixtures. now() is fixed for the whole transaction, so every timestamp below is exact.
insert into public.profiles
  (user_id, subscription_status, subscription_expires_at, subscription_updated_at, trial_entries_used)
values
  -- 1  A active, bought an hour ago. P has no profiles row at all.
  (pg_temp.a(1),  'active',        now() + interval '30 days',  now() - interval '1 hour',     3),
  -- 2  A expired, newer. P active and live.
  (pg_temp.a(2),  'expired',       null,                        now() - interval '1 hour',     0),
  (pg_temp.d(2),  'active',        now() + interval '10 days',  now() - interval '2 days',     0),
  -- 3  A active for a year, newer. P in its grace period, live.
  (pg_temp.a(3),  'active',        now() + interval '365 days', now() - interval '1 hour',     0),
  (pg_temp.d(3),  'inGracePeriod', now() + interval '2 days',   now() - interval '2 days',     0),
  -- 4  A active, newer. P expired, older.
  (pg_temp.a(4),  'active',        now() + interval '30 days',  now() - interval '1 hour',     0),
  (pg_temp.d(4),  'expired',       null,                        now() - interval '2 days',     0),
  -- 5  A active an hour ago. P expired ten minutes ago, so P's event is the later one.
  (pg_temp.a(5),  'active',        now() + interval '30 days',  now() - interval '1 hour',     0),
  (pg_temp.d(5),  'expired',       null,                        now() - interval '10 minutes', 0),
  -- 6  A in its grace period. P has a row but has never bought (NULL).
  (pg_temp.a(6),  'inGracePeriod', now() + interval '3 days',   now() - interval '1 hour',     0),
  (pg_temp.d(6),  null,            null,                        null,                          2),
  -- 7  A refunded: a CUSTOMER_SUPPORT cancellation writes 'expired' and keeps the period's end,
  --    which is still in the future. P NULL.
  (pg_temp.a(7),  'expired',       now() + interval '20 days',  now() - interval '1 hour',     5),
  (pg_temp.d(7),  null,            null,                        null,                          0),
  -- 8  A still says 'active' but expired yesterday (no EXPIRATION event arrived). P NULL.
  (pg_temp.a(8),  'active',        now() - interval '1 day',    now() - interval '31 days',    5),
  (pg_temp.d(8),  null,            null,                        null,                          0),
  -- 9  A active and live. P says 'active' but lapsed yesterday.
  (pg_temp.a(9),  'active',        now() + interval '30 days',  now() - interval '1 hour',     0),
  (pg_temp.d(9),  'active',        now() - interval '1 day',    now() - interval '40 days',    0),
  -- 10 A has no profiles row. P expired.
  (pg_temp.d(10), 'expired',       null,                        now() - interval '2 days',     1),
  -- 11 App Review: the anonymous reviewer used all five free entries, bought, then signed in
  --    to the demo account, which has never bought.
  (pg_temp.a(11), 'active',        now() + interval '7 days',   now() - interval '5 minutes',  5),
  (pg_temp.d(11), null,            null,                        null,                          0),
  -- 12 Reinstall and Restore: an hour ago a Restore on the fresh anonymous account made
  --    RevenueCat TRANSFER P's subscription to A. mapEventToUpdates wrote A active with no
  --    expiry (TRANSFER carries no expiration_at_ms) and P expired, both at the event's time.
  (pg_temp.a(12), 'active',        null,                        now() - interval '1 hour',     0),
  (pg_temp.d(12), 'expired',       null,                        now() - interval '1 hour',     0),
  -- 13 A active with no expiry (a TRANSFER recipient, or a non-renewing purchase). P has no
  --    profiles row at all. Case 1 with the expiry missing.
  (pg_temp.a(13), 'active',        null,                        now() - interval '1 hour',     0),
  -- 14 P active with no expiry (its own TRANSFER, three days ago). A active for 7 days, newer.
  (pg_temp.a(14), 'active',        now() + interval '7 days',   now() - interval '1 hour',     0),
  (pg_temp.d(14), 'active',        null,                        now() - interval '3 days',     0),
  -- 15 P active for a year. A active for 7 days, newer: carrying it would shorten P's access.
  (pg_temp.a(15), 'active',        now() + interval '7 days',   now() - interval '1 hour',     0),
  (pg_temp.d(15), 'active',        now() + interval '365 days', now() - interval '2 days',     0);

-- The reviewer's five free entries, charged, so none of them is in flight.
insert into public.entries (user_id, status, transcript, trial_counted_at)
select pg_temp.a(11), 'enriched', 'A free entry written before buying, number ' || n, now()
  from generate_series(1, 5) n;

create temp table sub_before on commit drop as
  select user_id, subscription_status as s, subscription_expires_at as e, subscription_updated_at as u
    from public.profiles
   where user_id in (select pg_temp.a(n) from generate_series(1, 15) n
                     union all select pg_temp.d(n) from generate_series(1, 15) n);

create function pg_temp.triple(s public.subscription_status, e timestamptz, u timestamptz)
returns text language sql immutable as
  $$ select concat_ws(' | ', coalesce(s::text, 'NULL'), coalesce(e::text, 'NULL'), coalesce(u::text, 'NULL')) $$;
-- The subscription triple a profiles row holds now.
create function pg_temp.now_sub(p uuid) returns text language sql stable as
  $$ select pg_temp.triple(subscription_status, subscription_expires_at, subscription_updated_at)
       from public.profiles where user_id = p $$;
-- The triple it held before the claims.
create function pg_temp.was(p uuid) returns text language sql stable as
  $$ select pg_temp.triple(s, e, u) from sub_before where user_id = p $$;
-- A's status and expiry with the given ordering key: what a carry writes.
create function pg_temp.carried(p_anon uuid, p_key timestamptz) returns text language sql stable as
  $$ select pg_temp.triple(s, e, p_key) from sub_before where user_id = p_anon $$;
create function pg_temp.key_of(p uuid) returns timestamptz language sql stable as
  $$ select u from sub_before where user_id = p $$;

-- worker/src/db.ts upsertSubscription, verbatim apart from the bind parameters, returning the
-- number of rows written as that function does. If the worker's statement changes, change this.
create function pg_temp.rc(p_uid uuid, p_status public.subscription_status, p_exp timestamptz, p_at timestamptz)
returns integer language sql as $$
  with w as (
    insert into public.profiles (user_id, subscription_status, subscription_expires_at, subscription_updated_at)
    values (p_uid, p_status, p_exp, p_at)
    on conflict (user_id) do update
      set subscription_status     = excluded.subscription_status,
          subscription_expires_at = excluded.subscription_expires_at,
          subscription_updated_at = excluded.subscription_updated_at
      where public.profiles.subscription_updated_at is null
         or public.profiles.subscription_updated_at < excluded.subscription_updated_at
    returning user_id)
  select count(*)::integer from w
$$;

-- ---------------------------------------------------------------------------
-- The claims, each redeemed by its destination's own session. The claim leaves its fold tables
-- behind until the transaction ends, so each one is dropped before the next claim.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000001') $$, 'claim 1 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000002') $$, 'claim 2 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000003') $$, 'claim 3 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000004') $$, 'claim 4 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000005","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000005') $$, 'claim 5 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000006","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000006') $$, 'claim 6 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000007","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000007') $$, 'claim 7 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000008","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000008') $$, 'claim 8 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000009","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000009') $$, 'claim 9 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000010","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000010') $$, 'claim 10 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000011","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000011') $$, 'claim 11 (App Review) redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000012","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000012') $$, 'claim 12 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000013","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000013') $$, 'claim 13 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000014","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000014') $$, 'claim 14 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000015","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7650000-0000-0000-0000-000000000015') $$, 'claim 15 redeemed');
set local role postgres;
drop table if exists _part_fold, _person_fold;

-- ---------------------------------------------------------------------------
-- What each destination holds after its claim.
-- ---------------------------------------------------------------------------
select is(pg_temp.now_sub(pg_temp.d(1)), pg_temp.carried(pg_temp.a(1), pg_temp.key_of(pg_temp.a(1))),
  '1: a live anonymous subscription is carried into a destination with no profiles row, key and all');
select is((select trial_entries_used from public.profiles where user_id = pg_temp.d(1)), 3,
  '1: and the trial count is still carried beside it');
select is(pg_temp.now_sub(pg_temp.d(2)), pg_temp.was(pg_temp.d(2)),
  '2: a live destination is not touched by a newer expired anonymous subscription');
select is(pg_temp.now_sub(pg_temp.d(3)), pg_temp.was(pg_temp.d(3)),
  '3: a live destination (grace) is not touched even by a newer, longer live anonymous one');
select is(pg_temp.now_sub(pg_temp.d(4)), pg_temp.carried(pg_temp.a(4), pg_temp.key_of(pg_temp.a(4))),
  '4: an expired destination takes a newer live anonymous subscription, with its event time');
select is(pg_temp.now_sub(pg_temp.d(5)), pg_temp.carried(pg_temp.a(5), pg_temp.key_of(pg_temp.d(5))),
  '5: an expired destination whose event is later still takes the live subscription, and keeps its own later time as the key');
select is(pg_temp.now_sub(pg_temp.d(6)), pg_temp.carried(pg_temp.a(6), pg_temp.key_of(pg_temp.a(6))),
  '6: a grace period is carried into a never-subscribed row with its grace expiry');
select is(pg_temp.now_sub(pg_temp.d(7)), 'NULL | NULL | NULL',
  '7: an expired (refunded) anonymous subscription is not carried, though its period end is in the future: status, expiry and key all stay NULL');
select is((select trial_entries_used from public.profiles where user_id = pg_temp.d(7)), 5,
  '7: while the trial count still is');
select is(pg_temp.now_sub(pg_temp.d(8)), 'NULL | NULL | NULL',
  '8: an anonymous row still saying active past its expiry is not carried');
select is(pg_temp.now_sub(pg_temp.d(9)), pg_temp.carried(pg_temp.a(9), pg_temp.key_of(pg_temp.a(9))),
  '9: a destination saying active but lapsed takes a live anonymous subscription');
select is(pg_temp.now_sub(pg_temp.d(10)), pg_temp.was(pg_temp.d(10)),
  '10: an anonymous account with no profiles row changes nothing');
select is(pg_temp.now_sub(pg_temp.d(11)), pg_temp.carried(pg_temp.a(11), pg_temp.key_of(pg_temp.a(11))),
  '11: the reviewer''s purchase is carried into the demo account');
select is((select trial_entries_used from public.profiles where user_id = pg_temp.d(11)), 5,
  '11: together with the five free entries they used');
select is(pg_temp.now_sub(pg_temp.d(12)), pg_temp.was(pg_temp.d(12)),
  '12: an anonymous subscription with no expiry is not carried into the expired TRANSFER donor');
select is(pg_temp.now_sub(pg_temp.d(13)), 'NULL | NULL | NULL',
  '13: nor into a destination with no profiles row');
select is(pg_temp.now_sub(pg_temp.d(14)), pg_temp.was(pg_temp.d(14)),
  '14: a destination active with no expiry is live and is not touched by a newer live anonymous one');
select is(pg_temp.now_sub(pg_temp.d(15)), pg_temp.was(pg_temp.d(15)),
  '15: a destination active for a year is not shortened to a newer anonymous week');
select is((select count(*)::integer from public.profiles where user_id::text like 'a765%'), 0,
  'every anonymous profiles row is gone');

-- ---------------------------------------------------------------------------
-- The webhook after the claim (upsertSubscription's statement, as the worker runs it).
-- ---------------------------------------------------------------------------
-- 1: the carried key is A's purchase time, an hour ago.
select is(pg_temp.rc(pg_temp.d(1), 'expired', null, now() - interval '2 hours'), 0,
  '1: an event for P older than the carried key is refused');
select is(pg_temp.now_sub(pg_temp.d(1)), pg_temp.carried(pg_temp.a(1), pg_temp.key_of(pg_temp.a(1))),
  '1: and P keeps the carried subscription');
-- A TRANSFER from A to P, after a Restore on P: mapEventToUpdates gives [A expired, P active].
select throws_ok($$ select pg_temp.rc(pg_temp.a(1), 'expired', null, now()) $$, '23503', null,
  '1: the TRANSFER donor A no longer exists, so its revocation fails on the foreign key (the worker skips it, GOO-764)');
select is(pg_temp.rc(pg_temp.d(1), 'active', null, now()), 1,
  '1: the TRANSFER recipient P applies, being newer than the carried key');
select is(pg_temp.now_sub(pg_temp.d(1)), pg_temp.triple('active', null, now()),
  '1: P now holds exactly what the TRANSFER wrote');
select is(pg_temp.rc(pg_temp.d(1), 'active', now() + interval '30 days', now() - interval '30 minutes'), 0,
  '1: an event from before the TRANSFER, redelivered, is refused');
-- 5: the key stayed at P's own time, ten minutes ago.
select is(pg_temp.rc(pg_temp.d(5), 'expired', null, now() - interval '30 minutes'), 0,
  '5: an event for P between A''s purchase and P''s own expiry is refused, as it was before the claim');
select is(pg_temp.rc(pg_temp.d(5), 'expired', null, now() - interval '5 minutes'), 1,
  '5: an event for P newer than both applies');
-- 7: nothing was carried, so nothing dated from A's stream blocks P's own events.
select is(pg_temp.rc(pg_temp.d(7), 'active', now() + interval '30 days', now() - interval '2 hours'), 1,
  '7: P''s own grant, dated before A''s refund event, still applies');
-- 12: the recovery is the one main already had. A Restore on P makes RevenueCat TRANSFER the
-- purchase back from A; A's revocation fails on the deleted uid and is skipped, P's grant applies.
select is(pg_temp.rc(pg_temp.d(12), 'active', null, now()), 1,
  '12: a Restore on P afterwards (TRANSFER from A to P) applies to P');

-- ---------------------------------------------------------------------------
-- What the user sees: the gate admits the carried account past the trial cap.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000011","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('the reviewer records a sixth entry after signing in', null, null, null) $$,
  '11: the demo account is admitted past the trial cap on the carried subscription');
select lives_ok(
  $$ select public.submit_audio_entry('d7650000-0000-0000-0000-000000000011/seventh.wav', 60) $$,
  '11: on the audio path too');
set local role postgres;
select is((select count(*)::integer from public.entries where user_id = pg_temp.d(11)), 7,
  '11: the demo account holds the five carried entries and both new ones');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7650000-0000-0000-0000-000000000008","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('a sixth entry on nothing but a lapsed anonymous subscription', null, null, null) $$,
  'P0001', 'trial_exhausted',
  '8: a destination that received nothing is still refused at the cap');
select throws_ok(
  $$ select public.submit_audio_entry('d7650000-0000-0000-0000-000000000008/sixth.wav', 60) $$,
  'P0001', 'trial_exhausted',
  '8: on the audio path too');
set local role postgres;
select is((select count(*)::integer from public.entries where user_id = pg_temp.d(8)), 0,
  '8: and neither refusal left an entry');

-- ---------------------------------------------------------------------------
-- The anonymous account is locked before anything reads its profiles row. The RevenueCat
-- webhook writes profiles without the account lock, so an event for A could otherwise commit
-- after the carry read the row and before the claim deleted it, and vanish with it.
--   * A's profiles row FOR UPDATE holds a webhook that UPDATES an existing row.
--   * A's auth.users row FOR UPDATE holds a webhook that INSERTS A's first row: the insert's
--     foreign-key check takes FOR KEY SHARE on that auth.users row, which conflicts only with
--     FOR UPDATE. Taken first, so a first row that is mid-insert commits before the profiles
--     lock looks for it.
-- Either held event waits, then finds A gone and fails with 23503. One session cannot
-- interleave that, so the source is pinned: both locks are there, in that order, before the
-- trial upsert and the carry, which are the first statements that read A's row.
-- ---------------------------------------------------------------------------
select ok(
  (with f as (select pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure) as def)
   select strpos(def, 'perform 1 from public.profiles where user_id = v_anon for update;') > 0
      and strpos(def, 'perform 1 from public.profiles where user_id = v_anon for update;')
        < strpos(def, 'insert into public.profiles (user_id, trial_entries_used)')
      and strpos(def, 'insert into public.profiles (user_id, trial_entries_used)')
        < strpos(def, 'update public.profiles t')
      and strpos(def, 'update public.profiles t')
        < strpos(def, 'delete from public.profiles    where user_id = v_anon')
     from f),
  'the claim locks the anonymous profiles row before the trial upsert and the carry read it');
select ok(
  (with f as (select pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure) as def)
   select strpos(def, 'perform 1 from auth.users where id = v_anon for update;') > 0
      and strpos(def, 'perform 1 from auth.users where id = v_anon for update;')
        < strpos(def, 'perform 1 from public.profiles where user_id = v_anon for update;')
     from f),
  'the claim locks the anonymous auth.users row first, so a first profiles row cannot be inserted past the carry');

select * from finish();
rollback;
