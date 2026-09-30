-- The account claim carries part suggestions across (GOO-785, 20260930000003).
--
-- The main flow for a journal export is: import during anonymous onboarding, then sign in. The
-- worker's suggestions for that import belong to the anonymous account, and all three tables
-- cascade from auth.users, so a claim that did not re-own them would delete them with the
-- anonymous account. This file guarantees that:
--   * runs, the ledger and suggestions all move to the destination, and the batch state reads the
--     same there;
--   * a suggestion that names a FOLDED part (existing_part_id, resolved_part_id) is repointed to
--     the destination's namesake rather than nulled by the fold's delete, and one naming a part
--     that moved whole keeps it;
--   * the fold unions parts.triggers and parts.beliefs onto the namesake;
--   * an open "new part" suggestion whose name matches a destination part, by canonical name or
--     by alias, reads "adds to" that part after the claim; a closed one is left alone;
--   * delete_account afterwards removes all three through the cascade.
begin;
select plan(10);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a7850000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon785c@test.dev', now(), now(), true),
  ('a7850000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest785c@test.dev', now(), now(), false);

set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select public.import_entries('journal_export',
  '[{"text":"the critic kept me working through the whole of that spring","occurred_at":"2023-04-01T08:00:00Z"}]'::jsonb,
  'k-anon');
set local "request.jwt.claims" = '';

create temporary table _ae on commit drop as
  select e.id, e.import_id from public.entries e where e.user_id = 'a7850000-0000-0000-0000-0000000000a1';

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen, triggers, beliefs)
values
  -- Folds into the destination's Critic.
  ('c7850000-0000-0000-0000-0000000aa001', 'a7850000-0000-0000-0000-0000000000a1', 'The Critic', 'the_critic',
   'MANAGER', 1, '2023-04-01 08:00:00+00', '2023-04-01 08:00:00+00', array['deadlines', 'Praise'], array['rest is lazy']),
  -- Moves whole.
  ('c7850000-0000-0000-0000-0000000aa002', 'a7850000-0000-0000-0000-0000000000a1', 'The Dreamer', 'the_dreamer',
   'EXILE', 1, '2023-04-01 08:00:00+00', '2023-04-01 08:00:00+00', '{}', '{}'),
  ('c7850000-0000-0000-0000-0000000dd001', 'a7850000-0000-0000-0000-0000000000d1', 'The Critic', 'the_critic',
   'MANAGER', 4, '2026-09-01 08:00:00+00', '2026-09-20 08:00:00+00', array['praise', 'mornings'], '{}'),
  -- The destination's own parts the anonymous account never had: one by name, one by alias.
  ('c7850000-0000-0000-0000-0000000dd002', 'a7850000-0000-0000-0000-0000000000d1', 'Worrier', 'worrier',
   'MANAGER', 2, '2026-09-01 08:00:00+00', '2026-09-20 08:00:00+00', '{}', '{}');
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen, name_aliases)
values ('c7850000-0000-0000-0000-0000000dd003', 'a7850000-0000-0000-0000-0000000000d1', 'Planner', 'planner',
        'MANAGER', 2, '2026-09-01 08:00:00+00', '2026-09-20 08:00:00+00', array['Busy Bee']);

insert into public.part_suggestion_runs (id, user_id, source_kind, import_id, entry_count, extractor_version)
select 'b7850000-0000-0000-0000-0000000aa0a1', 'a7850000-0000-0000-0000-0000000000a1', 'journal_export', import_id, 1, 'test-1'
  from _ae;
insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
select 'b7850000-0000-0000-0000-0000000aa0a1', id, 'a7850000-0000-0000-0000-0000000000a1', 'suggested' from _ae;
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence, existing_part_id, status, resolved_part_id, resolved_at)
select v.id::uuid, 'a7850000-0000-0000-0000-0000000000a1', 'b7850000-0000-0000-0000-0000000aa0a1', 'journal_export',
       v.name, v.cn, jsonb_build_array(jsonb_build_object('entry_id', (select id from _ae))), 0.8,
       v.existing::uuid, v.status, v.resolved::uuid, case when v.status = 'open' then null else now() end
  from (values
    -- Confirmed while anonymous onto the part that will fold.
    ('d7850000-0000-0000-0000-0000000aa001', 'The Critic',  'the_critic',  null, 'confirmed', 'c7850000-0000-0000-0000-0000000aa001'),
    -- "Adds to" the part that will fold.
    ('d7850000-0000-0000-0000-0000000aa002', 'Inner Critic', 'inner_critic', 'c7850000-0000-0000-0000-0000000aa001', 'open', null),
    -- Confirmed onto the part that moves whole.
    ('d7850000-0000-0000-0000-0000000aa003', 'The Dreamer', 'the_dreamer', null, 'confirmed', 'c7850000-0000-0000-0000-0000000aa002'),
    ('d7850000-0000-0000-0000-0000000aa004', 'Worrier',     'worrier',     null, 'open', null),
    ('d7850000-0000-0000-0000-0000000aa005', 'Busy Bee',    'busy_bee',    null, 'open', null)
  ) as v(id, name, cn, existing, status, resolved);

insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c7850000-0000-0000-0000-00000000c785', 'a7850000-0000-0000-0000-0000000000a1', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c7850000-0000-0000-0000-00000000c785') $$,
  'the destination claims an anonymous account holding part suggestions');
reset role;

select results_eq(
  $$ select (select count(*)::int from public.part_suggestion_runs where user_id = 'a7850000-0000-0000-0000-0000000000d1'),
            (select count(*)::int from public.part_suggestion_run_entries where user_id = 'a7850000-0000-0000-0000-0000000000d1'),
            (select count(*)::int from public.part_suggestions where user_id = 'a7850000-0000-0000-0000-0000000000d1') $$,
  $$ values (1, 1, 5) $$,
  'the run, its ledger and every suggestion now belong to the destination');
select results_eq(
  $$ select (select count(*)::int from public.part_suggestion_runs where user_id = 'a7850000-0000-0000-0000-0000000000a1'),
            (select count(*)::int from public.part_suggestion_run_entries where user_id = 'a7850000-0000-0000-0000-0000000000a1'),
            (select count(*)::int from public.part_suggestions where user_id = 'a7850000-0000-0000-0000-0000000000a1') $$,
  $$ values (0, 0, 0) $$,
  'and nothing is left under the anonymous uid');
select results_eq(
  $$ select id, existing_part_id, resolved_part_id from public.part_suggestions
      where id in ('d7850000-0000-0000-0000-0000000aa001', 'd7850000-0000-0000-0000-0000000aa002') order by id $$,
  $$ values ('d7850000-0000-0000-0000-0000000aa001'::uuid, null::uuid, 'c7850000-0000-0000-0000-0000000dd001'::uuid),
            ('d7850000-0000-0000-0000-0000000aa002'::uuid, 'c7850000-0000-0000-0000-0000000dd001'::uuid, null::uuid) $$,
  'suggestions naming the folded part now name the destination''s namesake, not null');
select is(
  (select resolved_part_id from public.part_suggestions where id = 'd7850000-0000-0000-0000-0000000aa003'),
  'c7850000-0000-0000-0000-0000000aa002'::uuid,
  'a suggestion naming a part that moved whole keeps it');
select results_eq(
  $$ select id, existing_part_id from public.part_suggestions
      where id in ('d7850000-0000-0000-0000-0000000aa004', 'd7850000-0000-0000-0000-0000000aa005') order by id $$,
  $$ values ('d7850000-0000-0000-0000-0000000aa004'::uuid, 'c7850000-0000-0000-0000-0000000dd002'::uuid),
            ('d7850000-0000-0000-0000-0000000aa005'::uuid, 'c7850000-0000-0000-0000-0000000dd003'::uuid) $$,
  'an open "new part" suggestion now adds to the destination''s part of that name, or of that alias');
select results_eq(
  $$ select triggers, beliefs from public.parts where id = 'c7850000-0000-0000-0000-0000000dd001' $$,
  $$ values (array['praise', 'mornings', 'deadlines'], array['rest is lazy']) $$,
  'the fold unions the folded part''s triggers and beliefs onto the namesake, first spelling kept');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select results_eq(
  $$ select state, suggestion_count, open_count from public.part_suggestion_run_status $$,
  $$ values ('ready'::text, 5, 3) $$,
  'the destination reads the batch''s state exactly as the anonymous account did');
select lives_ok($$ select public.delete_account() $$, 'delete_account removes an account holding suggestions');
reset role;
select results_eq(
  $$ select (select count(*)::int from public.part_suggestion_runs where user_id = 'a7850000-0000-0000-0000-0000000000d1'),
            (select count(*)::int from public.part_suggestion_run_entries where user_id = 'a7850000-0000-0000-0000-0000000000d1'),
            (select count(*)::int from public.part_suggestions where user_id = 'a7850000-0000-0000-0000-0000000000d1') $$,
  $$ values (0, 0, 0) $$,
  'and the cascade leaves no run, ledger row or suggestion behind');

select * from finish();
rollback;
