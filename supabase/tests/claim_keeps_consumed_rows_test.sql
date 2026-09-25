-- GOO-545 + GOO-546 (20260924000001).
--
-- GOO-545: a redeemed merge claim survives with consumed_at set, instead of cascading away
-- with the anonymous user, so "never minted" and "always succeeded" can finally be told
-- apart. A claim whose anonymous account is gone for any other reason survives too, and
-- must still answer claim_not_found. Claims live 24 hours, not one.
--
-- GOO-546: the device tokens move with the account instead of cascading away, and
-- entries.subject_id follows the part and person folds like entry_parts and entry_persons do.
begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a5450000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon545a@test.dev', now(), now(), true),
  ('a5450000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon545b@test.dev', now(), now(), true),
  ('a5450000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon545c@test.dev', now(), now(), true),
  ('a5450000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon545d@test.dev', now(), now(), true),
  ('d5450000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest545@test.dev', now(), now(), false);

select is(public.merge_claim_ttl(), interval '24 hours', 'a merge claim lives for a day');

-- ---------------------------------------------------------------------------
-- The anonymous journal: a part and a person that both fold onto the destination's
-- namesakes, one part that does not, reflections on each, and the device tokens.
-- ---------------------------------------------------------------------------
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('a545000a-0000-0000-0000-00000000aa01', 'a5450000-0000-0000-0000-000000000001',
   'The Critic', 'the_critic', 'MANAGER', 1, now(), now()),
  ('a545000a-0000-0000-0000-00000000aa02', 'a5450000-0000-0000-0000-000000000001',
   'The Dreamer', 'the_dreamer', 'EXILE', 1, now(), now()),
  ('d545000a-0000-0000-0000-00000000dd01', 'd5450000-0000-0000-0000-000000000009',
   'The Critic', 'the_critic', 'MANAGER', 4, now(), now());

insert into public.persons (id, user_id, name, canonical_name, kind, frequency, name_aliases)
values
  ('a545000b-0000-0000-0000-00000000aa01', 'a5450000-0000-0000-0000-000000000001',
   'Charlie', 'charlie', 'person', 1, '{}'),
  ('d545000b-0000-0000-0000-00000000dd01', 'd5450000-0000-0000-0000-000000000009',
   'Charlie', 'charlie', 'person', 3, '{}');

insert into public.entries (id, user_id, status, transcript, subject_kind, subject_id)
values
  ('a545000e-0000-0000-0000-000000000001', 'a5450000-0000-0000-0000-000000000001',
   'enriched', 'A reflection on the critic.', 'part', 'a545000a-0000-0000-0000-00000000aa01'),
  ('a545000e-0000-0000-0000-000000000002', 'a5450000-0000-0000-0000-000000000001',
   'enriched', 'A reflection on the dreamer.', 'part', 'a545000a-0000-0000-0000-00000000aa02'),
  ('a545000e-0000-0000-0000-000000000003', 'a5450000-0000-0000-0000-000000000001',
   'enriched', 'A reflection on Charlie.', 'mention', 'a545000b-0000-0000-0000-00000000aa01');

insert into public.push_tokens (token, user_id, platform)
values ('ExponentPushToken[anon545]', 'a5450000-0000-0000-0000-000000000001', 'ios');
insert into public.live_activity_tokens (token, user_id)
values ('live-activity-anon545', 'a5450000-0000-0000-0000-000000000001');

insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c5450000-0000-0000-0000-00000000c001', 'a5450000-0000-0000-0000-000000000001', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d5450000-0000-0000-0000-000000000009","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('c5450000-0000-0000-0000-00000000c001') $$,
  'the destination redeems the claim');
set local role postgres;

-- ---- GOO-545: the redeemed claim is kept as a record ----
select is(
  (select consumed_at is not null from public.account_merge_claims
    where token = 'c5450000-0000-0000-0000-00000000c001'),
  true,
  'the redeemed claim survives with consumed_at set, instead of cascading away');
select is(
  (select anon_user_id from public.account_merge_claims
    where token = 'c5450000-0000-0000-0000-00000000c001'),
  null::uuid,
  'and the deleted anonymous account is released from it, not kept alive by it');
select ok(
  not exists (select 1 from auth.users where id = 'a5450000-0000-0000-0000-000000000001'),
  'the anonymous account is still deleted');

drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d5450000-0000-0000-0000-000000000009","role":"authenticated"}';
select throws_ok(
  $$ select public.claim_anonymous_data('c5450000-0000-0000-0000-00000000c001') $$,
  'P0002', 'claim_not_found',
  'a kept claim still cannot be redeemed twice');
set local role postgres;

-- ---- GOO-546: the device tokens move with the account ----
select is(
  (select user_id from public.push_tokens where token = 'ExponentPushToken[anon545]'),
  'd5450000-0000-0000-0000-000000000009'::uuid,
  'the push token is re-owned instead of cascading away');
select is(
  (select user_id from public.live_activity_tokens where token = 'live-activity-anon545'),
  'd5450000-0000-0000-0000-000000000009'::uuid,
  'the Live Activity token is re-owned, so an activity already running keeps updating');

-- ---- GOO-546: entries.subject_id follows the folds ----
select is(
  (select subject_id from public.entries where id = 'a545000e-0000-0000-0000-000000000001'),
  'd545000a-0000-0000-0000-00000000dd01'::uuid,
  'a reflection on a folded part now names the surviving part');
select ok(
  exists (select 1 from public.parts where id = (
    select subject_id from public.entries where id = 'a545000e-0000-0000-0000-000000000001')),
  'and that part exists');
select is(
  (select subject_id from public.entries where id = 'a545000e-0000-0000-0000-000000000002'),
  'a545000a-0000-0000-0000-00000000aa02'::uuid,
  'a reflection on a part that did not fold keeps its id, because the part moved with it');
select is(
  (select subject_id from public.entries where id = 'a545000e-0000-0000-0000-000000000003'),
  'd545000b-0000-0000-0000-00000000dd01'::uuid,
  'a reflection on a folded mention now names the surviving person');

-- ---------------------------------------------------------------------------
-- A claim whose anonymous account was deleted some other way (an erase, or delete_account
-- while still anonymous) also survives now, with no source. It must keep answering
-- claim_not_found, not fall through to not_anonymous, which the client reads differently.
-- ---------------------------------------------------------------------------
insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c5450000-0000-0000-0000-00000000c002', 'a5450000-0000-0000-0000-000000000002', now());
delete from auth.users where id = 'a5450000-0000-0000-0000-000000000002';

select is(
  (select anon_user_id is null and consumed_at is null from public.account_merge_claims
    where token = 'c5450000-0000-0000-0000-00000000c002'),
  true,
  'a claim whose source was deleted survives, unconsumed and with no source');

drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d5450000-0000-0000-0000-000000000009","role":"authenticated"}';
select throws_ok(
  $$ select public.claim_anonymous_data('c5450000-0000-0000-0000-00000000c002') $$,
  'P0002', 'claim_not_found',
  'and it answers claim_not_found, as it did when the row cascaded away');
set local role postgres;

-- ---------------------------------------------------------------------------
-- The 24-hour window, from both sides.
-- ---------------------------------------------------------------------------
insert into public.account_merge_claims (token, anon_user_id, created_at)
values
  ('c5450000-0000-0000-0000-00000000c003', 'a5450000-0000-0000-0000-000000000003', now() - interval '23 hours'),
  ('c5450000-0000-0000-0000-00000000c004', 'a5450000-0000-0000-0000-000000000004', now() - interval '25 hours');

drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d5450000-0000-0000-0000-000000000009","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('c5450000-0000-0000-0000-00000000c003') $$,
  'a claim minted 23 hours ago can still be redeemed, where one hour used to be the limit');
set local role postgres;

drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d5450000-0000-0000-0000-000000000009","role":"authenticated"}';
select throws_ok(
  $$ select public.claim_anonymous_data('c5450000-0000-0000-0000-00000000c004') $$,
  'P0002', 'claim_not_found',
  'a claim minted 25 hours ago has expired');
set local role postgres;

select ok(
  exists (select 1 from auth.users where id = 'a5450000-0000-0000-0000-000000000004'),
  'and the expired claim left its anonymous account alone');

select * from finish();
rollback;
