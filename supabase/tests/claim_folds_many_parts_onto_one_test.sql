-- claim_anonymous_data: SEVERAL anonymous parts folding onto ONE target (GOO-661, review
-- catch on #482).
--
-- Alias matching made the part fold N:1. The canonical-only join it replaced could not be,
-- because `parts` is unique (user_id, canonical_name), and two shapes in the function
-- quietly depended on that 1:1-ness:
--
--   * the correction carry was an `UPDATE ... FROM` joined to the anonymous row, and with
--     several matching source rows Postgres applies exactly one of them, chosen
--     arbitrarily -- so the other parts' aliases and field ownership disappeared;
--   * two anonymous relationships pointing at the same place collapse onto one pair after
--     the repoint and trip UNIQUE (user_id, source_part_id, target_part_id), which aborts
--     the entire claim rather than losing one edge.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon2@test.dev', now(), now(), true),
  ('b4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'target2@test.dev', now(), now(), false);

-- Two anonymous parts, each carrying 'Critic' as an alias, so BOTH fold onto the target's
-- 'Critic'. Each owns a different field, so an arbitrary pick loses one of them either way.
insert into public.parts
  (id, user_id, name, canonical_name, role_category, description, frequency,
   name_aliases, role_category_set_by, description_set_by, created_at)
values
  ('c1000000-0000-0000-0000-00000000000a', 'a3333333-3333-3333-3333-333333333333',
   'Alpha', 'alpha', 'EXILE', null, 1, array['Critic'], 'user', 'model', now() - interval '2 min'),
  ('c1000000-0000-0000-0000-00000000000b', 'a3333333-3333-3333-3333-333333333333',
   'Beta', 'beta', 'MANAGER', 'From beta', 1, array['Critic'], 'model', 'user', now() - interval '1 min'),
  -- A third anonymous part that folds onto nothing; both edges below point at it.
  ('c1000000-0000-0000-0000-00000000000c', 'a3333333-3333-3333-3333-333333333333',
   'Quiet One', 'quiet one', 'PROTECTOR', null, 1, '{}', 'model', 'model', now()),
  ('c1000000-0000-0000-0000-0000000000b1', 'b4444444-4444-4444-4444-444444444444',
   'Critic', 'critic', 'MANAGER', null, 4, '{}', 'model', 'model', now());

-- Alpha -> Quiet One and Beta -> Quiet One. After the fold both become Critic -> Quiet One.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength,
                                      user_verdict, user_verdict_type, user_verdict_at)
values
  ('e1000000-0000-0000-0000-00000000000a', 'a3333333-3333-3333-3333-333333333333',
   'c1000000-0000-0000-0000-00000000000a', 'c1000000-0000-0000-0000-00000000000c',
   'protects', 0.5, 'confirmed', 'protects', now() - interval '2 minutes'),
  ('e1000000-0000-0000-0000-00000000000b', 'a3333333-3333-3333-3333-333333333333',
   'c1000000-0000-0000-0000-00000000000b', 'c1000000-0000-0000-0000-00000000000c',
   'protects', 0.9, 'dismissed', 'protects', now());

set local role authenticated;
set local request.jwt.claims = '{"sub":"a3333333-3333-3333-3333-333333333333","role":"authenticated"}';
create temporary table _claim2 on commit drop as select public.create_merge_claim() as token;

set local request.jwt.claims = '{"sub":"b4444444-4444-4444-4444-444444444444","role":"authenticated"}';
-- Before the dedupe this raised 23505 and took the whole claim with it: the user signs in
-- and their entire anonymous journal fails to transfer.
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim2)) $$,
  'colliding relationships do not abort the claim');

reset role;

select is(
  (select count(*)::int from public.parts where user_id = 'b4444444-4444-4444-4444-444444444444'),
  2, 'both aliased parts folded; only Critic and the unfolded part remain');

-- Every folded name is recorded, not just whichever row Postgres happened to pick.
select is(
  (select name_aliases from public.parts where id = 'c1000000-0000-0000-0000-0000000000b1'),
  array['Alpha', 'Beta'],
  'aliases from ALL folded rows survive');

select is(
  (select role_category::text || '/' || role_category_set_by from public.parts
    where id = 'c1000000-0000-0000-0000-0000000000b1'),
  'EXILE/user', 'the user-owned role carries from the row that owned it');

select is(
  (select description || '/' || description_set_by from public.parts
    where id = 'c1000000-0000-0000-0000-0000000000b1'),
  'From beta/user', 'the user-owned description carries from the OTHER row');

select is(
  (select count(*)::int from public.part_relationships
    where user_id = 'b4444444-4444-4444-4444-444444444444'
      and source_part_id = 'c1000000-0000-0000-0000-0000000000b1'),
  1, 'the two collapsed edges became one');

select is(
  (select user_verdict from public.part_relationships
    where user_id = 'b4444444-4444-4444-4444-444444444444'
      and source_part_id = 'c1000000-0000-0000-0000-0000000000b1'),
  'dismissed', 'the anonymous claim preserves dismissal when multiple incoming edges fold together');

select is(
  (select id from public.part_relationships
    where user_id = 'b4444444-4444-4444-4444-444444444444'
      and source_part_id = 'c1000000-0000-0000-0000-0000000000b1'),
  'e1000000-0000-0000-0000-00000000000a'::uuid,
  'the oldest incoming edge survives the fold');
select is(
  (select user_verdict_type || '/' || (user_verdict_at = now())::text
     from public.part_relationships
    where user_id = 'b4444444-4444-4444-4444-444444444444'
      and source_part_id = 'c1000000-0000-0000-0000-0000000000b1'),
  'protects/true', 'the incoming survivor carries the dismissal type and timestamp');

select * from finish();
rollback;
