-- claim_anonymous_data, part_relationships: folding both ends of a relationship onto
-- the same target must not trip CHECK (source_part_id <> target_part_id), and must not
-- duplicate a relationship the target already has (GOO-354).
--
-- This is the sharp edge of the fold. part_relationships is the only table where ONE
-- row references parts twice, so it is the only place where re-pointing can make a row
-- reference itself — and the CHECK is not deferrable, so it aborts the whole merge
-- rather than leaving a bad row.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Anna is an ANONYMOUS session: create_merge_claim refuses any other kind.
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anna@test.dev', now(), now(), true),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ted@test.dev', now(), now(), false);

-- Both accounts have BOTH "the_critic" and "the_pleaser". Anna relates hers to each
-- other, so after the fold both endpoints land on Ted's rows.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('d0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
   'The Critic', 'the_critic', 'MANAGER', 1, now(), now()),
  ('d0000000-0000-0000-0000-0000000000a2', 'a1111111-1111-1111-1111-111111111111',
   'The Pleaser', 'the_pleaser', 'MANAGER', 1, now(), now()),
  ('d0000000-0000-0000-0000-0000000000b1', 'b2222222-2222-2222-2222-222222222222',
   'The Critic', 'the_critic', 'MANAGER', 5, now(), now()),
  ('d0000000-0000-0000-0000-0000000000b2', 'b2222222-2222-2222-2222-222222222222',
   'The Pleaser', 'the_pleaser', 'MANAGER', 5, now(), now());

-- Anna: critic -> pleaser. Both ends fold, so a naive re-point makes this row
-- reference Ted's critic on BOTH sides.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, user_verdict, user_verdict_type, user_verdict_at)
values ('c0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
        'd0000000-0000-0000-0000-0000000000a1', 'd0000000-0000-0000-0000-0000000000a2', 'protects', 'dismissed', 'protects', now());

-- Ted already has the same relationship between his own two parts, so the folded row
-- would also duplicate his under unique (user_id, source, target).
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, user_verdict, user_verdict_type, user_verdict_at)
values ('c0000000-0000-0000-0000-0000000000b1', 'b2222222-2222-2222-2222-222222222222',
        'd0000000-0000-0000-0000-0000000000b1', 'd0000000-0000-0000-0000-0000000000b2', 'protects', 'confirmed', 'protects', now());

insert into public.entries (id, user_id, transcript)
values ('e0000000-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111', 'source entry');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values ('c0000000-0000-0000-0000-0000000000a1', 'e0000000-0000-0000-0000-0000000000a1',
        'a1111111-1111-1111-1111-111111111111', 'lived_take', 'protective');

-- Anna merged two parts before signing in. part_merge_history keeps plain uuids so
-- the deleted secondary stays undoable, which means the fold must re-point the
-- primary or the undo breaks.
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
values ('11111111-0000-0000-0000-0000000000a1', 'a1111111-1111-1111-1111-111111111111',
        'd0000000-0000-0000-0000-0000000000a1', 'd0000000-0000-0000-0000-00000000dead',
        '{"name":"Old Part"}'::jsonb);

set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;

set local request.jwt.claims = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'a relationship whose both ends fold does not abort the merge');

reset role;

select is(
  (select count(*)::int from public.part_relationships where source_part_id = target_part_id),
  0, 'no relationship ended up pointing at itself');

select is(
  (select count(*)::int from public.part_relationships
    where user_id = 'b2222222-2222-2222-2222-222222222222'),
  1, 'the folded relationship collapsed into the one the target already had');

select is(
  (select count(*)::int from public.part_relationships
    where user_id = 'a1111111-1111-1111-1111-111111111111'),
  0, 'nothing is left owned by the anonymous account');

select is(
  (select primary_part_id from public.part_merge_history
    where id = '11111111-0000-0000-0000-0000000000a1'),
  'd0000000-0000-0000-0000-0000000000b1'::uuid,
  'merge history follows the fold instead of pointing at a deleted part');

select is(
  (select count(*)::int from public.part_merge_history
    where user_id = 'b2222222-2222-2222-2222-222222222222'),
  1, 'the merge history moved with the account, not deleted');

select is(
  (select count(*)::int from public.part_relationship_evidence e
    join public.part_relationships r on r.id = e.relationship_id
   where e.entry_id = 'e0000000-0000-0000-0000-0000000000a1'
     and e.user_id = 'b2222222-2222-2222-2222-222222222222'
     and r.user_id = 'b2222222-2222-2222-2222-222222222222'
     and e.type = 'protective'),
  1, 'evidence, its entry and its asserted type follow the relationship through the account claim');

select is(
  (select user_verdict from public.part_relationships
    where id = 'c0000000-0000-0000-0000-0000000000b1'),
  'dismissed', 'incoming dismissal overrides the destination edge confirmation');
select is(
  (select user_verdict_type from public.part_relationships
    where id = 'c0000000-0000-0000-0000-0000000000b1'),
  'protects', 'the destination survivor retains the dismissed edge type');

select * from finish();
rollback;
