-- claim_anonymous_data: merge history survives the part fold (GOO-661, review catches on #482).
--
-- A merge performed BEFORE signing in leaves a part_merge_history row whose snapshot is a
-- whole-row capture: the two parts, plus every entry_parts and part_relationships row that
-- touched them. The claim folds the surviving part onto the destination's and deletes the
-- anonymous row, which breaks the snapshot in two ways:
--
--   * its nested entry_parts/relationships still name the deleted anonymous part, so
--     undo_merge re-inserts rows pointing at an id that no longer exists. Repointing the
--     history row's top-level primary_part_id does not reach inside the jsonb.
--   * the ownership rewrite used to be a text-wide uuid substitution, which cannot tell an
--     ownership field from a user's own description or quote.
begin;
select plan(6);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a5555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon3@test.dev', now(), now(), true),
  ('b6666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'target3@test.dev', now(), now(), false);

insert into public.entries (id, user_id, transcript, status)
values ('e5000000-0000-0000-0000-000000000001', 'a5555555-5555-5555-5555-555555555555',
        'anonymous entry', 'enriched');

-- The anonymous account's two parts. The surviving one's description deliberately contains
-- the account's OWN uuid as ordinary prose -- the exact content a text-wide substitution
-- would silently rewrite.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency)
values
  ('c5000000-0000-0000-0000-00000000000a', 'a5555555-5555-5555-5555-555555555555',
   'Critic', 'critic', 'MANAGER',
   'I wrote a5555555-5555-5555-5555-555555555555 in my notes once.', 2),
  ('c5000000-0000-0000-0000-00000000000b', 'a5555555-5555-5555-5555-555555555555',
   'Judge', 'judge', 'MANAGER', 'the other one', 1),
  ('c5000000-0000-0000-0000-0000000000b1', 'b6666666-6666-6666-6666-666666666666',
   'Critic', 'critic', 'MANAGER', null, 7);

-- One appearance of EACH part. The primary's is the one that matters: it is captured in
-- the snapshot pointing at a part the claim is about to fold away and delete, so an undo
-- re-inserts it against an id that no longer exists. An appearance of the secondary alone
-- would not catch that -- the secondary is deleted by the MERGE, not by the fold, and its
-- snapshot id is meant to be stale.
insert into public.entry_parts (id, user_id, entry_id, part_id, name, role_category)
values
  ('f5000000-0000-0000-0000-00000000000b', 'a5555555-5555-5555-5555-555555555555',
   'e5000000-0000-0000-0000-000000000001', 'c5000000-0000-0000-0000-00000000000b',
   'Judge', 'MANAGER'),
  ('f5000000-0000-0000-0000-00000000000a', 'a5555555-5555-5555-5555-555555555555',
   'e5000000-0000-0000-0000-000000000001', 'c5000000-0000-0000-0000-00000000000a',
   'Critic', 'MANAGER');

-- Merge Judge into Critic while still anonymous. The snapshot now names both parts.
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5555555-5555-5555-5555-555555555555","role":"authenticated"}';
select public.merge_parts('c5000000-0000-0000-0000-00000000000a', 'c5000000-0000-0000-0000-00000000000b');

create temporary table _claim3 on commit drop as select public.create_merge_claim() as token;

set local request.jwt.claims = '{"sub":"b6666666-6666-6666-6666-666666666666","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim3)) $$,
  'the claim folds a part that carries merge history');

-- The surviving anonymous part folded onto the destination's Critic and was deleted, so
-- every reference to it inside the snapshot has to have moved with it.
set local role postgres;
select is(
  (select count(*)::int from public.part_merge_history h,
        jsonb_array_elements(h.snapshot->'entry_parts') e
    where h.user_id = 'b6666666-6666-6666-6666-666666666666'
      and (e->>'part_id')::uuid = 'c5000000-0000-0000-0000-00000000000a'),
  0, 'no snapshot row still names the deleted anonymous part');

select is(
  (select count(*)::int from public.part_merge_history h,
        jsonb_array_elements(h.snapshot->'entry_parts') e
    where h.user_id = 'b6666666-6666-6666-6666-666666666666'
      and (e->>'part_id')::uuid = 'c5000000-0000-0000-0000-0000000000b1'),
  1, 'the folded appearance now names the surviving destination part');

-- The description is prose, not ownership. A text substitution would have rewritten the
-- uuid inside it; only the structured fields may change.
select is(
  (select description from public.parts where id = 'c5000000-0000-0000-0000-0000000000b1'),
  'I wrote a5555555-5555-5555-5555-555555555555 in my notes once.',
  'a uuid appearing in the user''s own prose is left alone');

select is(
  (select h.snapshot->'primary'->>'description' from public.part_merge_history h
    where h.user_id = 'b6666666-6666-6666-6666-666666666666'),
  'I wrote a5555555-5555-5555-5555-555555555555 in my notes once.',
  'and is still intact inside the snapshot');

-- The whole point of keeping the history: the merge is still undoable after signing in.
set local role authenticated;
select lives_ok(
  $$ select public.undo_merge((select merge_id from public.get_undoable_merge('c5000000-0000-0000-0000-0000000000b1'))) $$,
  'the pre-sign-in merge can still be undone');

select * from finish();
rollback;
