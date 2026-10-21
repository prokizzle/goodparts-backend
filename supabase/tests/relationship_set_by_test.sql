-- GOO-457: a user-corrected relationship survives re-detection; clearing
-- returns the field to model control. Run with: supabase test db
--
-- The bug this pins: since GOO-329, reconcile_person overwrites a DIFFERENT
-- stored relationship whenever a detection reports confidence >= 0.7. Without
-- the ownership flag, the next entry saying "my colleague Cora" would stomp
-- the user's "friend".
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
        'saw cora today', 'received');

-- Detection creates Cora as a confident coworker.
select lives_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'Cora', 'person', 'coworker',
      0.5, 0.9, 0.9, 'e0000000-0000-0000-0000-000000000001', 'work chat', '{}', null, null)$$,
  'detection creates the person');

select is(
  (select relationship from public.persons
    where user_id = 'a1111111-1111-1111-1111-111111111111' and canonical_name = 'cora'),
  'coworker', 'detected relationship stored');

select is(
  (select relationship_set_by from public.persons
    where user_id = 'a1111111-1111-1111-1111-111111111111' and canonical_name = 'cora'),
  'model', 'detection-written relationship is model-owned');

-- The user corrects it to friend.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select r.relationship from public.update_person_relationship(
     (select id from public.persons where user_id = 'a1111111-1111-1111-1111-111111111111'
        and canonical_name = 'cora'), 'friend') r),
  'friend', 'user correction applies');
set local role postgres;

-- A later CONFIDENT detection says coworker again — it must lose.
select lives_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'Cora', 'person', 'coworker',
      0.5, 0.9, 0.95, 'e0000000-0000-0000-0000-000000000001', 'work again', '{}', null, null)$$,
  're-detection runs');

select is(
  (select relationship from public.persons
    where user_id = 'a1111111-1111-1111-1111-111111111111' and canonical_name = 'cora'),
  'friend', 'user-set relationship survives a 0.95-confidence re-detection');

select is(
  (select relationship_set_by from public.persons
    where user_id = 'a1111111-1111-1111-1111-111111111111' and canonical_name = 'cora'),
  'user', 'ownership stays with the user');

-- Clearing returns control to the model...
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select r.relationship_set_by from public.update_person_relationship(
     (select id from public.persons where user_id = 'a1111111-1111-1111-1111-111111111111'
        and canonical_name = 'cora'), null) r),
  'model', 'clearing returns ownership to the model');
set local role postgres;

-- ...so the next confident detection fills it again.
select lives_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'Cora', 'person', 'coworker',
      0.5, 0.9, 0.9, 'e0000000-0000-0000-0000-000000000001', 'work', '{}', null, null)$$,
  'post-clear re-detection runs');

select is(
  (select relationship from public.persons
    where user_id = 'a1111111-1111-1111-1111-111111111111' and canonical_name = 'cora'),
  'coworker', 'after clearing, detection may fill again');

-- Auth failures mirror the sibling RPCs.
set local role authenticated;
set local "request.jwt.claims" = '{}';
select throws_ok(
  $$select * from public.update_person_relationship('c0000000-0000-0000-0000-0000000000ff', 'friend')$$,
  '28000', 'not_authenticated', 'unauthenticated call rejected');
set local role postgres;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  format($$select * from public.update_person_relationship(%L, 'friend')$$,
         (select id from public.persons where user_id = 'a1111111-1111-1111-1111-111111111111'
            and canonical_name = 'cora')),
  'P0002', 'person_not_found', 'cross-user correction rejected without leaking existence');
set local role postgres;

select * from finish();
rollback;
