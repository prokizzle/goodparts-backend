-- claim_anonymous_data + undo_merge: a merge performed BEFORE signing in must still be
-- undoable afterwards (GOO-354).
--
-- part_merge_history.snapshot is a whole-row capture, so it carries user_id inside the
-- jsonb and undo_merge re-inserts those rows verbatim. If the claim leaves the old uid
-- in there, the undo tries to insert rows owned by an account that no longer exists and
-- dies on the auth.users FK — long after the merge appeared to succeed.
--
-- The snapshot here is produced by calling the real merge_parts, not hand-written, so
-- the test breaks if that capture ever grows a new field carrying the uid.
begin;
select plan(4);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anna@test.dev', now(), now(), true),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ted@test.dev', now(), now(), false);

-- Anna's two parts. Neither canonical_name exists in Ted's account, so nothing folds
-- and the history's primary part still exists after the claim — this isolates the
-- stale-uid-in-snapshot bug from the fold behaviour tested elsewhere.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('d0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
   'Night Owl', 'night_owl', 'FIREFIGHTER', 2, now(), now()),
  ('d0000000-0000-0000-0000-0000000000a2', 'a1111111-1111-1111-1111-111111111111',
   'Late Owl', 'late_owl', 'FIREFIGHTER', 1, now(), now());

set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- A real merge, so the snapshot is whatever merge_parts actually captures.
select lives_ok(
  $$ select public.merge_parts('d0000000-0000-0000-0000-0000000000a1',
                               'd0000000-0000-0000-0000-0000000000a2') $$,
  'the anonymous session merges two of its own parts');

create temporary table _claim on commit drop as select public.create_merge_claim() as token;

set local request.jwt.claims = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'the account is claimed, taking the merge history with it');

reset role;
select is(
  (select count(*)::int from public.part_merge_history
    where snapshot::text like '%a1111111-1111-1111-1111-111111111111%'),
  0, 'no snapshot still names the account that was merged away');

-- Capture the merge id with privileges. undo_merge is security definer, but a
-- subquery looking it up is not, and `authenticated` has no SELECT on this table.
create temporary table _merge on commit drop as
  select id from public.part_merge_history
   where user_id = 'b2222222-2222-2222-2222-222222222222' limit 1;
-- Created as the database owner, so the role that reads it back needs saying.
grant select on _merge to authenticated;

-- The real proof: undo as the new owner. This is what would have failed with an FK
-- violation against the deleted anonymous user.
set local role authenticated;
set local request.jwt.claims = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.undo_merge((select id from _merge)) $$,
  'a merge made before signing in can still be undone after');

rollback;
