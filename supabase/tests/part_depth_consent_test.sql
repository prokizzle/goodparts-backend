begin;
select plan(12);

insert into auth.users(id) values
  ('71000000-0000-0000-0000-000000000001'),
  ('71000000-0000-0000-0000-000000000002');
insert into public.parts(id, user_id, name, canonical_name, role_category) values
  ('71000000-0000-0000-0000-000000000011', '71000000-0000-0000-0000-000000000001', 'Critic', 'critic', 'MANAGER');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"71000000-0000-0000-0000-000000000002","role":"authenticated"}';
select throws_ok($$select public.set_part_depth_consent('71000000-0000-0000-0000-000000000011','granted')$$,
  'P0002', 'part_not_found', 'cross-user consent refused');

set local "request.jwt.claims" = '{"sub":"71000000-0000-0000-0000-000000000001","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"71000000-0000-0000-0000-000000000002"}';
select throws_ok($$select public.set_part_depth_consent('71000000-0000-0000-0000-000000000011','granted')$$,
  '28000', 'session_mismatch', 'stale-session consent refused');

set local request.headers = '{}';
select lives_ok($$select public.set_part_depth_consent('71000000-0000-0000-0000-000000000011','granted')$$,
  'grant accepted');
set local role postgres;
select is((select status from public.part_depth_consents where part_id = '71000000-0000-0000-0000-000000000011'), 'granted', 'grant stored');
select is((select granted_at is not null and revoked_at is null from public.part_depth_consents where part_id = '71000000-0000-0000-0000-000000000011'), true, 'grant timestamp stored');

set local role authenticated;
select lives_ok($$select public.set_part_depth_consent('71000000-0000-0000-0000-000000000011','revoked')$$,
  'revoke accepted');
set local role postgres;
select is((select status from public.part_depth_consents where part_id = '71000000-0000-0000-0000-000000000011'), 'revoked', 'revoke stored');
select is((select granted_at is not null and revoked_at is not null from public.part_depth_consents where part_id = '71000000-0000-0000-0000-000000000011'), true, 'grant and revoke timestamps retained');

set local role authenticated;
select lives_ok($$select public.set_part_depth_consent('71000000-0000-0000-0000-000000000011','not_yet')$$,
  'not-yet accepted');
set local role postgres;
select is((select status from public.part_depth_consents where part_id = '71000000-0000-0000-0000-000000000011'), 'not_yet', 'not-yet stored');
select is((select granted_at is null and revoked_at is null from public.part_depth_consents where part_id = '71000000-0000-0000-0000-000000000011'), true, 'not-yet clears timestamps');

set local role authenticated;
select throws_ok($$select public.set_part_depth_consent('71000000-0000-0000-0000-000000000011','maybe')$$,
  '22023', 'invalid_depth_consent', 'invalid consent refused');

select * from finish();
rollback;
