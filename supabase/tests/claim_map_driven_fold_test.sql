-- claim_anonymous_data folds through an explicit map (GOO-1132, decision 031 step 14b, PR1).
--
-- The part fold, the person fold and the suggestion refill moved out of the claim into private
-- functions that take the map they apply. The claim still builds each map in SQL by today's rules
-- (parts: canonical name or an alias in either direction; persons: canonical name plus kind), so
-- nothing a user sees changes. After step 15 the worker builds the same maps from opened names and
-- reuses the same functions.
--
-- This file holds:
--   * the six functions exist and no API role can call them;
--   * the claim no longer folds inline;
--   * each builder returns today's matches;
--   * an apply function refuses a map that does not describe the two accounts;
--   * a claim with colliding parts (one by canonical name, one by alias) and colliding persons
--     (one same-kind, one cross-kind), then an undo of a merge made before sign-in.
-- Synthetic names throughout.
begin;
select plan(21);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1132000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon1132@test.dev', now(), now(), true),
  ('b1132000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'owner1132@test.dev', now(), now(), false);

-- The anonymous account: a Critic (folds by canonical name), a Judge (merged into the Critic
-- before sign-in), a Guard (folds by the account's alias) and a Loner (moves whole).
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
values
  ('c1132000-0000-0000-0000-0000000000a1', 'a1132000-0000-0000-0000-000000000001',
   'Critic', 'critic', 'MANAGER', 2),
  ('c1132000-0000-0000-0000-0000000000a2', 'a1132000-0000-0000-0000-000000000001',
   'Judge', 'judge', 'MANAGER', 1),
  ('c1132000-0000-0000-0000-0000000000a3', 'a1132000-0000-0000-0000-000000000001',
   'Guard', 'guard', 'PROTECTOR', 1),
  ('c1132000-0000-0000-0000-0000000000a4', 'a1132000-0000-0000-0000-000000000001',
   'Loner', 'loner', 'EXILE', 1);
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, name_aliases)
values
  ('c1132000-0000-0000-0000-0000000000d1', 'b1132000-0000-0000-0000-000000000002',
   'Critic', 'critic', 'MANAGER', 5, '{}'),
  ('c1132000-0000-0000-0000-0000000000d2', 'b1132000-0000-0000-0000-000000000002',
   'Protector', 'protector', 'PROTECTOR', 3, array['Guard']);

-- Sam the person folds into the account's Sam; Sam the pet has no namesake of its kind and moves.
insert into public.persons (id, user_id, name, canonical_name, kind, frequency, name_aliases)
values
  ('d1132000-0000-0000-0000-0000000000a1', 'a1132000-0000-0000-0000-000000000001',
   'Sam', 'sam', 'person', 1, '{}'),
  ('d1132000-0000-0000-0000-0000000000a2', 'a1132000-0000-0000-0000-000000000001',
   'Sam', 'sam', 'pet', 1, '{}'),
  ('d1132000-0000-0000-0000-0000000000d1', 'b1132000-0000-0000-0000-000000000002',
   'Sam', 'sam', 'person', 4, '{}');

insert into public.entries (id, user_id, transcript, status)
values ('e1132000-0000-0000-0000-0000000000a1', 'a1132000-0000-0000-0000-000000000001',
        'a synthetic entry about a long week', 'enriched');
insert into public.entry_parts (id, user_id, entry_id, part_id, name)
values
  ('f1132000-0000-0000-0000-0000000000a2', 'a1132000-0000-0000-0000-000000000001',
   'e1132000-0000-0000-0000-0000000000a1', 'c1132000-0000-0000-0000-0000000000a2', 'Judge'),
  ('f1132000-0000-0000-0000-0000000000a3', 'a1132000-0000-0000-0000-000000000001',
   'e1132000-0000-0000-0000-0000000000a1', 'c1132000-0000-0000-0000-0000000000a3', 'Guard');
insert into public.entry_persons (id, user_id, entry_id, person_id, name)
values ('f1132000-0000-0000-0000-0000000000b1', 'a1132000-0000-0000-0000-000000000001',
        'e1132000-0000-0000-0000-0000000000a1', 'd1132000-0000-0000-0000-0000000000a1', 'Sam');

-- An open "new part" suggestion the account's Protector answers.
insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('b1132000-0000-0000-0000-0000000000f1', 'a1132000-0000-0000-0000-000000000001',
        'journal_export', 1, 'test-1');
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence, status)
values ('b1132000-0000-0000-0000-0000000000f2', 'a1132000-0000-0000-0000-000000000001',
        'b1132000-0000-0000-0000-0000000000f1', 'journal_export', 'Protector', 'protector',
        jsonb_build_array(jsonb_build_object('entry_id', 'e1132000-0000-0000-0000-0000000000a1')),
        0.8, 'open');

-- 1-2. The functions exist, and no API role can reach them.
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'private'
      and p.proname in ('claim_part_fold_map', 'claim_fold_parts', 'claim_person_fold_map',
                        'claim_fold_persons', 'claim_suggestion_refill_map',
                        'claim_refill_suggestions')),
  6, 'the three folds and their map builders are private functions');

select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'private' and p.proname like 'claim\_%'
      and (has_function_privilege('anon', p.oid, 'execute')
           or has_function_privilege('authenticated', p.oid, 'execute'))),
  0, 'no API role can execute a claim fold function');

-- 3. The claim delegates rather than folding inline.
select ok(
  (select position('create temporary table _part_fold' in p.prosrc) = 0
          and position('create temporary table _person_fold' in p.prosrc) = 0
          and position('private.claim_fold_parts(' in p.prosrc) > 0
          and position('private.claim_fold_persons(' in p.prosrc) > 0
          and position('private.claim_refill_suggestions(' in p.prosrc) > 0
     from pg_proc p where p.oid = 'public.claim_anonymous_data(uuid)'::regprocedure),
  'claim_anonymous_data folds through the map-driven functions');

-- 4. The merge made before sign-in.
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1132000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_parts('c1132000-0000-0000-0000-0000000000a1',
                               'c1132000-0000-0000-0000-0000000000a2') $$,
  'the anonymous session merges the Judge into the Critic');
create temporary table _claim on commit drop as select public.create_merge_claim() as token;
reset role;

-- 5-7. Each builder returns today's matches.
select is(
  private.claim_part_fold_map('a1132000-0000-0000-0000-000000000001',
                              'b1132000-0000-0000-0000-000000000002'),
  jsonb_build_array(
    jsonb_build_object('source_id', 'c1132000-0000-0000-0000-0000000000a1',
                       'target_id', 'c1132000-0000-0000-0000-0000000000d1'),
    jsonb_build_object('source_id', 'c1132000-0000-0000-0000-0000000000a3',
                       'target_id', 'c1132000-0000-0000-0000-0000000000d2')),
  'the part map folds the Critic by canonical name and the Guard by the account''s alias');

select is(
  private.claim_person_fold_map('a1132000-0000-0000-0000-000000000001',
                                'b1132000-0000-0000-0000-000000000002'),
  jsonb_build_array(
    jsonb_build_object('source_id', 'd1132000-0000-0000-0000-0000000000a1',
                       'target_id', 'd1132000-0000-0000-0000-0000000000d1')),
  'the person map folds same-kind Sam only');

select is(
  private.claim_suggestion_refill_map('a1132000-0000-0000-0000-000000000001'),
  '[]'::jsonb,
  'the anonymous account has no part its own open suggestion names');

-- 8-12. A map that does not describe the two accounts is refused.
select throws_ok(
  $$ select private.claim_fold_parts('a1132000-0000-0000-0000-000000000001',
       'b1132000-0000-0000-0000-000000000002',
       '[{"source_id":"c1132000-0000-0000-0000-0000000000d1",
          "target_id":"c1132000-0000-0000-0000-0000000000a1"}]') $$,
  'P0001', 'claim_fold_map_invalid',
  'a part map whose source is not the source account''s part is refused');

select throws_ok(
  $$ select private.claim_fold_parts('a1132000-0000-0000-0000-000000000001',
       'b1132000-0000-0000-0000-000000000002',
       '[{"source_id":"c1132000-0000-0000-0000-0000000000a1",
          "target_id":"c1132000-0000-0000-0000-0000000000d1"},
         {"source_id":"c1132000-0000-0000-0000-0000000000a1",
          "target_id":"c1132000-0000-0000-0000-0000000000d2"}]') $$,
  'P0001', 'claim_fold_map_invalid',
  'a part map that folds one part twice is refused');

select throws_ok(
  $$ select private.claim_fold_parts('b1132000-0000-0000-0000-000000000002',
       'b1132000-0000-0000-0000-000000000002',
       '[{"source_id":"c1132000-0000-0000-0000-0000000000d1",
          "target_id":"c1132000-0000-0000-0000-0000000000d2"},
         {"source_id":"c1132000-0000-0000-0000-0000000000d2",
          "target_id":"c1132000-0000-0000-0000-0000000000d1"}]') $$,
  'P0001', 'claim_fold_map_invalid',
  'a part map that folds into a part it also deletes is refused');

select throws_ok(
  $$ select private.claim_fold_persons('a1132000-0000-0000-0000-000000000001',
       'b1132000-0000-0000-0000-000000000002',
       '[{"source_id":"d1132000-0000-0000-0000-0000000000a1",
          "target_id":"d1132000-0000-0000-0000-0000000000d1"},
         {"source_id":"d1132000-0000-0000-0000-0000000000a2",
          "target_id":"d1132000-0000-0000-0000-0000000000d1"}]') $$,
  'P0001', 'claim_fold_map_invalid',
  'a person map that folds two persons onto one is refused: the person fold is 1:1');

select throws_ok(
  $$ select private.claim_refill_suggestions('b1132000-0000-0000-0000-000000000002',
       '[{"suggestion_id":"b1132000-0000-0000-0000-0000000000f2",
          "part_id":"c1132000-0000-0000-0000-0000000000d2"}]') $$,
  'P0001', 'claim_fold_map_invalid',
  'a refill map naming another account''s suggestion is refused');

-- 13. The claim.
set local role authenticated;
set local request.jwt.claims = '{"sub":"b1132000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data((select token from _claim)) $$,
  'the account claims the anonymous data');
reset role;

-- 14-19. What the folds did.
select set_eq(
  $$ select id from public.parts where user_id = 'b1132000-0000-0000-0000-000000000002' $$,
  $$ values ('c1132000-0000-0000-0000-0000000000d1'::uuid), ('c1132000-0000-0000-0000-0000000000d2'::uuid),
            ('c1132000-0000-0000-0000-0000000000a4'::uuid) $$,
  'the Critic and the Guard fold, the Loner moves whole');

select ok(
  (select 'Guard' = any(name_aliases) from public.parts
    where id = 'c1132000-0000-0000-0000-0000000000d2'),
  'the Protector keeps the folded Guard as an alias');

select set_eq(
  $$ select part_id from public.entry_parts where entry_id = 'e1132000-0000-0000-0000-0000000000a1' $$,
  $$ values ('c1132000-0000-0000-0000-0000000000d1'::uuid), ('c1132000-0000-0000-0000-0000000000d2'::uuid) $$,
  'the entry''s links follow the merge and the fold');

select set_eq(
  $$ select id from public.persons where user_id = 'b1132000-0000-0000-0000-000000000002' $$,
  $$ values ('d1132000-0000-0000-0000-0000000000d1'::uuid), ('d1132000-0000-0000-0000-0000000000a2'::uuid) $$,
  'same-kind Sam folds and the pet Sam moves whole');

select is(
  (select person_id from public.entry_persons where id = 'f1132000-0000-0000-0000-0000000000b1'),
  'd1132000-0000-0000-0000-0000000000d1'::uuid,
  'the entry''s mention follows the person fold');

select is(
  (select existing_part_id from public.part_suggestions where id = 'b1132000-0000-0000-0000-0000000000f2'),
  'c1132000-0000-0000-0000-0000000000d2'::uuid,
  'the open suggestion now adds to the account''s Protector');

-- 20-21. The merge made before sign-in is undone after.
create temporary table _merge on commit drop as
  select id from public.part_merge_history
   where user_id = 'b1132000-0000-0000-0000-000000000002' limit 1;
grant select on _merge to authenticated;

set local role authenticated;
set local request.jwt.claims = '{"sub":"b1132000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.undo_merge((select id from _merge)) $$,
  'the merge made before signing in is undone after the folds');
reset role;

select set_eq(
  $$ select part_id from public.entry_parts where entry_id = 'e1132000-0000-0000-0000-0000000000a1' $$,
  $$ values ('c1132000-0000-0000-0000-0000000000a2'::uuid), ('c1132000-0000-0000-0000-0000000000d2'::uuid) $$,
  'the recreated Judge gets its link back and the folded Guard''s stays on the Protector');

select * from finish();
rollback;
