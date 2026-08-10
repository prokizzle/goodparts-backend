-- Expanded insights: long-form detail plus the parts explicitly cited by the model.
-- Run with: supabase test db
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@test.dev', now(), now());

insert into public.parts (id, user_id, name, canonical_name)
values
  ('aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'The Critic', 'the critic'),
  ('aaaaaaaa-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'The Planner', 'the planner'),
  ('bbbbbbbb-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'The Guard', 'the guard');

insert into public.insights (id, user_id, type, title, body, detail_body)
values
  ('cccccccc-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'pattern', 'Alice claim', 'Short.', 'Longer reflection.'),
  ('dddddddd-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'pattern', 'Bob claim', 'Short.', 'Bob detail.'),
  ('eeeeeeee-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'pattern', 'Disposable claim', 'Short.', null);

insert into public.insight_parts (insight_id, part_id)
values
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001'),
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000002'),
  ('dddddddd-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000001'),
  ('eeeeeeee-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000001');

select is(
  (select detail_body from public.insights where id = 'cccccccc-0000-0000-0000-000000000001'),
  'Longer reflection.',
  'an insight stores distinct long-form detail'
);

select throws_ok(
  $$ insert into public.insight_parts (insight_id, part_id)
     values ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001') $$,
  '23505', null, 'the same part cannot be linked to one insight twice'
);

delete from public.insights where id = 'eeeeeeee-0000-0000-0000-000000000001';
select is(
  (select count(*)::int from public.insight_parts where insight_id = 'eeeeeeee-0000-0000-0000-000000000001'),
  0, 'deleting an insight cascades its part references away'
);

delete from public.parts where id = 'aaaaaaaa-0000-0000-0000-000000000002';
select is(
  (select count(*)::int from public.insight_parts where part_id = 'aaaaaaaa-0000-0000-0000-000000000002'),
  0, 'deleting a part cascades its insight references away'
);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is((select count(*)::int from public.insight_parts), 1, 'alice sees only her own part reference');
select is(
  (select count(*)::int from public.insight_parts where insight_id = 'dddddddd-0000-0000-0000-000000000001'),
  0, 'alice cannot see bob''s part references'
);
select throws_ok(
  $$ insert into public.insight_parts (insight_id, part_id)
     values ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000001') $$,
  '42501', null, 'alice CANNOT write model-derived part references'
);

select * from finish();
rollback;
