-- Reading a part's go-deeper consent (GOO-745, 20260925000004).
--
-- set_part_depth_consent (GOO-710) could write consent, but no client could read it back, so the
-- part screen could not show the current state. get_part_depth_consent answers for the caller's
-- own part only, and reads 'not_yet' where nothing was ever recorded.
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a7450000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'depth745a@test.dev', now(), now()),
  ('b7450000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'depth745b@test.dev', now(), now());
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('a745000a-0000-0000-0000-00000000aa01', 'a7450000-0000-0000-0000-000000000001',
   'The Worrier', 'the_worrier', 'PROTECTOR', 1, now(), now()),
  ('b745000a-0000-0000-0000-00000000bb01', 'b7450000-0000-0000-0000-000000000002',
   'The Critic', 'the_critic', 'MANAGER', 1, now(), now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7450000-0000-0000-0000-000000000001","role":"authenticated"}';

select is(public.get_part_depth_consent('a745000a-0000-0000-0000-00000000aa01'), 'not_yet',
  'a part with no recorded consent reads not_yet');
select lives_ok($$ select public.set_part_depth_consent('a745000a-0000-0000-0000-00000000aa01', 'granted') $$,
  'the user grants go-deeper consent');
select is(public.get_part_depth_consent('a745000a-0000-0000-0000-00000000aa01'), 'granted',
  'and reads it back');
select lives_ok($$ select public.set_part_depth_consent('a745000a-0000-0000-0000-00000000aa01', 'revoked') $$,
  'then revokes it');
select is(public.get_part_depth_consent('a745000a-0000-0000-0000-00000000aa01'), 'revoked',
  'and the revocation reads back');
select throws_ok($$ select public.get_part_depth_consent('b745000a-0000-0000-0000-00000000bb01') $$,
  'P0002', 'part_not_found', 'another account''s part is not found');
reset role;

set local role anon;
select throws_ok($$ select public.get_part_depth_consent('a745000a-0000-0000-0000-00000000aa01') $$,
  '42501', null, 'anon cannot call it');
reset role;

select * from finish();
rollback;
