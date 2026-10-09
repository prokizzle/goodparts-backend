-- GOO-1040: a claim carries the anonymous account's queued resynthesis to the signed-in account.
--
-- delete_entry clears the summaries of the parts and persons an entry mentioned and queues a
-- resynthesis message to rebuild them. claim_anonymous_data moves those parts and persons to the
-- destination, so the message must follow them, re-sent under the destination's uid and content
-- epoch; left behind, it would name a deleted user and the cleared text would never be rebuilt.
-- All names are synthetic.
begin;
select plan(4);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1040000-0000-0000-0000-00000000a104', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon1040@test.dev', now(), now(), true),
  ('d1040000-0000-0000-0000-00000000d104', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest1040@test.dev', now(), now(), false);
insert into public.profiles (user_id, content_epoch)
values ('a1040000-0000-0000-0000-00000000a104', 2),
       ('d1040000-0000-0000-0000-00000000d104', 7);

select pgmq.send('resynthesis', jsonb_build_object(
  'user_id', 'a1040000-0000-0000-0000-00000000a104',
  'part_ids', jsonb_build_array('a1040000-0000-0000-0000-0000000000a5'),
  'person_ids', '[]'::jsonb,
  'epoch', 2));
-- A worker has leased it: taken all the same, as seed_prompts' are (no re-own handoff).
select count(*) from pgmq.read('resynthesis', 30, 1);

insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c1040000-0000-0000-0000-00000000c104', 'a1040000-0000-0000-0000-00000000a104', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d1040000-0000-0000-0000-00000000d104","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('c1040000-0000-0000-0000-00000000c104') $$,
  'the destination redeems the claim');
reset role;

select is((select count(*)::int from pgmq.q_resynthesis
            where message ->> 'user_id' = 'a1040000-0000-0000-0000-00000000a104'), 0,
  'no resynthesis message is left naming the anonymous account');
select is((select (message - 'part_ids' - 'person_ids') from pgmq.q_resynthesis),
  jsonb_build_object('user_id', 'd1040000-0000-0000-0000-00000000d104', 'epoch', 7),
  'it is re-sent for the destination, at the destination''s content epoch');
select is((select message -> 'part_ids' from pgmq.q_resynthesis),
  jsonb_build_array('a1040000-0000-0000-0000-0000000000a5'),
  'it still names the parts to rebuild');

select * from finish();
rollback;
