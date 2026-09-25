-- The account claim carries go-deeper consent across (GOO-745, 20260925000005).
--
-- claim_anonymous_data re-owned parts but not part_depth_consents, then deleted the anonymous user,
-- whose cascade took the consent with it. A grant made before signing in read 'not_yet' after.
-- Now a consent follows its part: to the destination's namesake when the part folds (where the
-- account's own decision on that part, if any, wins), or with the part when it moves whole.
begin;
select plan(6);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a7451000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon7451@test.dev', now(), now(), true),
  ('d7451000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest7451@test.dev', now(), now(), false);

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  -- Folds into the destination's Critic, which has no consent of its own.
  ('a745100a-0000-0000-0000-00000000aa01', 'a7451000-0000-0000-0000-000000000001', 'The Critic', 'the_critic', 'MANAGER', 1, now(), now()),
  -- Folds into the destination's Worrier, which already revoked.
  ('a745100a-0000-0000-0000-00000000aa02', 'a7451000-0000-0000-0000-000000000001', 'The Worrier', 'the_worrier', 'PROTECTOR', 1, now(), now()),
  -- Moves whole: the destination has no namesake.
  ('a745100a-0000-0000-0000-00000000aa03', 'a7451000-0000-0000-0000-000000000001', 'The Sleeper', 'the_sleeper', 'FIREFIGHTER', 1, now(), now()),
  ('d745100a-0000-0000-0000-00000000dd01', 'd7451000-0000-0000-0000-000000000009', 'The Critic', 'the_critic', 'MANAGER', 1, now(), now()),
  ('d745100a-0000-0000-0000-00000000dd02', 'd7451000-0000-0000-0000-000000000009', 'The Worrier', 'the_worrier', 'PROTECTOR', 1, now(), now());

insert into public.part_depth_consents (user_id, part_id, status, granted_at, revoked_at)
values
  ('a7451000-0000-0000-0000-000000000001', 'a745100a-0000-0000-0000-00000000aa01', 'granted', now(), null),
  ('a7451000-0000-0000-0000-000000000001', 'a745100a-0000-0000-0000-00000000aa02', 'granted', now(), null),
  ('a7451000-0000-0000-0000-000000000001', 'a745100a-0000-0000-0000-00000000aa03', 'granted', now(), null),
  ('d7451000-0000-0000-0000-000000000009', 'd745100a-0000-0000-0000-00000000dd02', 'revoked', now() - interval '1 day', now());

insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c7451000-0000-0000-0000-00000000c745', 'a7451000-0000-0000-0000-000000000001', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d7451000-0000-0000-0000-000000000009","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7451000-0000-0000-0000-00000000c745') $$,
  'the destination claims the anonymous journal');

select is(public.get_part_depth_consent('d745100a-0000-0000-0000-00000000dd01'), 'granted',
  'a grant on a part that folds carries to the namesake that had no consent of its own');
select is(public.get_part_depth_consent('d745100a-0000-0000-0000-00000000dd02'), 'revoked',
  'but never overrides the account''s own decision on its namesake');
select is(public.get_part_depth_consent('a745100a-0000-0000-0000-00000000aa03'), 'granted',
  'a grant on a part that moves whole moves with it');
reset role;

select is(
  (select count(*)::int from public.part_depth_consents where user_id = 'a7451000-0000-0000-0000-000000000001'),
  0, 'nothing is left under the anonymous account');
select is(
  (select count(*)::int from public.part_depth_consents where user_id = 'd7451000-0000-0000-0000-000000000009'),
  3, 'and the destination holds exactly its three consents');

select * from finish();
rollback;
