-- Visits (GOO-607, 20260925000003): a check-in with one named part, or a self-finding practice.
--
-- Covers what the RPCs accept and refuse, ownership, the two kinds' shapes (Self is not a part,
-- decision 017), idempotent retries, the withdrawal gate, and every path that moves or removes a
-- Visit: merge_parts and undo_merge, claim_anonymous_data, delete_part, and account deletion.
begin;
select plan(36);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a6070000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'visits607a@test.dev', now(), now(), false),
  ('b6070000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'visits607b@test.dev', now(), now(), false),
  ('c6070000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'visits607anon@test.dev', now(), now(), true);

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('a607000a-0000-0000-0000-00000000aa01', 'a6070000-0000-0000-0000-000000000001',
   'The Critic', 'the_critic', 'MANAGER', 3, now(), now()),
  ('a607000a-0000-0000-0000-00000000aa02', 'a6070000-0000-0000-0000-000000000001',
   'The Judge', 'the_judge', 'MANAGER', 1, now(), now()),
  ('a607000a-0000-0000-0000-00000000aa03', 'a6070000-0000-0000-0000-000000000001',
   'The Worrier', 'the_worrier', 'PROTECTOR', 1, now(), now()),
  ('b607000a-0000-0000-0000-00000000bb01', 'b6070000-0000-0000-0000-000000000002',
   'The Critic', 'the_critic', 'MANAGER', 1, now(), now()),
  ('c607000a-0000-0000-0000-00000000cc01', 'c6070000-0000-0000-0000-000000000003',
   'The Critic', 'the_critic', 'MANAGER', 1, now(), now()),
  ('c607000a-0000-0000-0000-00000000cc02', 'c6070000-0000-0000-0000-000000000003',
   'The Sleeper', 'the_sleeper', 'FIREFIGHTER', 1, now(), now());

-- Alice.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6070000-0000-0000-0000-000000000001","role":"authenticated"}';

-- ---- A part Visit ----
create temp table v1 on commit drop as
  select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-manager-feel',
    now() - interval '10 minutes', now() - interval '5 minutes', 'curious', null,
    '  It let me feel tired.  ', 'visit-1') as id;
select isnt((select id from v1), null, 'a part Visit is created');
select is(
  (select row(kind, prompt_id, stance, label, note)::text from public.list_visits('a607000a-0000-0000-0000-00000000aa01')),
  row('part', 'unblend-manager-feel', 'curious', null::text, 'It let me feel tired.')::text,
  'it lists back with its prompt, stance label, and trimmed note');
select is(
  public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-manager-feel',
    now() - interval '10 minutes', now() - interval '5 minutes', 'curious', null, 'different', 'visit-1'),
  (select id from v1),
  'a retry with the same client key answers with the Visit already stored');
select is((select count(*)::int from public.list_visits()), 1, 'and stores nothing twice');

-- ---- A self-finding practice ----
select isnt(
  public.create_visit('self_finding', null, 'who-notices', now() - interval '3 minutes', now(),
    null, 'spacious', null, null),
  null, 'a self-finding practice is created with no part');
select is(
  (select row(part_id, label, stance)::text from public.list_visits() where kind = 'self_finding'),
  row(null::uuid, 'spacious', null::text)::text,
  'it carries a label and no part or stance');
select is((select count(*)::int from public.list_visits()), 2, 'with no part filter, every Visit lists');

-- ---- Refusals ----
select throws_ok(
  $$ select public.create_visit('self', null, 'who-notices', now(), now()) $$,
  '22023', 'invalid_visit_kind', 'an unknown kind is refused');
select throws_ok(
  $$ select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-self-notice', now(), now()) $$,
  '22023', 'invalid_visit_prompt', 'a prompt outside the library is refused, including the dropped Self prompt');
select throws_ok(
  $$ select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'who-notices', now(), now()) $$,
  '22023', 'invalid_visit_prompt', 'a part Visit cannot cite a self-finding prompt');
select throws_ok(
  $$ select public.create_visit('self_finding', 'a607000a-0000-0000-0000-00000000aa01', 'who-notices', now(), now()) $$,
  '22023', 'invalid_visit_shape', 'a self-finding practice cannot name a part: Self is not a part');
select throws_ok(
  $$ select public.create_visit('self_finding', null, 'who-notices', now(), now(), 'curious') $$,
  '22023', 'invalid_visit_shape', 'nor take a stance');
select throws_ok(
  $$ select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-manager-feel', now(), now(), null, 'a label') $$,
  '22023', 'invalid_visit_shape', 'a part Visit takes a stance, not a free label');
select throws_ok(
  $$ select public.create_visit('part', 'b607000a-0000-0000-0000-00000000bb01', 'unblend-manager-feel', now(), now()) $$,
  'P0002', 'part_not_found', 'another account''s part is refused as not found');
select throws_ok(
  $$ select public.create_visit('part', null, 'unblend-manager-feel', now(), now()) $$,
  'P0002', 'part_not_found', 'a part Visit needs a part');
select throws_ok(
  $$ select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-manager-feel', now(), now() - interval '1 minute') $$,
  '22023', 'invalid_visit_times', 'a Visit cannot complete before it started');
select throws_ok(
  $$ select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-manager-feel', now(), now() + interval '1 hour') $$,
  '22023', 'invalid_visit_times', 'nor complete in the future');
select throws_ok(
  $$ select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-manager-feel', now(), now(), 'fine') $$,
  '22023', 'invalid_visit_stance', 'a stance outside entry_parts'' vocabulary is refused');
select throws_ok(
  $$ select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa01', 'unblend-manager-feel', now(), now(), null, null, repeat('x', 2001)) $$,
  '22001', 'visit_field_too_long', 'a note over 2000 characters is refused');

-- ---- Ownership: Bob sees none of Alice's Visits ----
set local "request.jwt.claims" = '{"sub":"b6070000-0000-0000-0000-000000000002","role":"authenticated"}';
select is((select count(*)::int from public.list_visits()), 0, 'another account lists none of them');
select is((select count(*)::int from public.list_visits('a607000a-0000-0000-0000-00000000aa01')), 0,
  'even when it names the part');

-- ---- No direct table access ----
select throws_ok($$ select count(*) from public.part_visits $$, '42501', null,
  'the table is not readable directly; reads go through list_visits');
reset role;

-- ---- merge_parts moves Visits; undo_merge moves them back ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6070000-0000-0000-0000-000000000001","role":"authenticated"}';
create temp table judge_visit on commit drop as
  select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa02', 'unblend-manager-feel',
    now() - interval '2 minutes', now(), 'blended', null, 'The judge visit.', null) as id;
select lives_ok(
  $$ select public.merge_parts('a607000a-0000-0000-0000-00000000aa01', 'a607000a-0000-0000-0000-00000000aa02') $$,
  'The Judge merges into The Critic');
select is(
  (select part_id from public.list_visits() where id = (select id from judge_visit)),
  'a607000a-0000-0000-0000-00000000aa01'::uuid,
  'the absorbed part''s Visit, note and all, survives on the merged part');
reset role;
create temp table judge_merge on commit drop as
  select id from public.part_merge_history where secondary_part_id = 'a607000a-0000-0000-0000-00000000aa02';
grant select on judge_merge to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6070000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.undo_merge((select id from judge_merge)) $$, 'the merge is undone');
select is(
  (select part_id from public.list_visits() where id = (select id from judge_visit)),
  'a607000a-0000-0000-0000-00000000aa02'::uuid,
  'and the Visit is back on The Judge');
select is(
  (select part_id from public.list_visits() where id = (select id from v1)),
  'a607000a-0000-0000-0000-00000000aa01'::uuid,
  'while The Critic''s own Visit stays where it was');

-- ---- delete_part takes a part's Visits with it ----
create temp table worrier_visit on commit drop as
  select public.create_visit('part', 'a607000a-0000-0000-0000-00000000aa03', 'unblend-protector-space',
    now() - interval '2 minutes', now()) as id;
select lives_ok($$ select public.delete_part('a607000a-0000-0000-0000-00000000aa03') $$, 'a part is deleted');
select is((select count(*)::int from public.list_visits() where id = (select id from worrier_visit)), 0,
  'and its Visits go with it');
reset role;

-- ---- claim_anonymous_data folds and re-owns Visits ----
insert into public.part_visits (id, user_id, kind, part_id, prompt_id, started_at, completed_at, note)
values
  ('c607000e-0000-0000-0000-000000000001', 'c6070000-0000-0000-0000-000000000003', 'part',
   'c607000a-0000-0000-0000-00000000cc01', 'unblend-manager-feel', now() - interval '1 hour', now() - interval '59 minutes', 'Anonymous critic visit.'),
  ('c607000e-0000-0000-0000-000000000002', 'c6070000-0000-0000-0000-000000000003', 'part',
   'c607000a-0000-0000-0000-00000000cc02', 'unblend-firefighter-douse', now() - interval '1 hour', now() - interval '59 minutes', null);
insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c6070000-0000-0000-0000-00000000c607', 'c6070000-0000-0000-0000-000000000003', now());

drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b6070000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c6070000-0000-0000-0000-00000000c607') $$,
  'Bob claims the anonymous journal');
select is(
  (select row(part_id, note)::text from public.list_visits() where id = 'c607000e-0000-0000-0000-000000000001'),
  row('b607000a-0000-0000-0000-00000000bb01'::uuid, 'Anonymous critic visit.')::text,
  'a Visit on a folded part follows it to Bob''s namesake part');
select is(
  (select part_id from public.list_visits() where id = 'c607000e-0000-0000-0000-000000000002'),
  'c607000a-0000-0000-0000-00000000cc02'::uuid,
  'a Visit on a part that moved whole keeps its part');
select is((select count(*)::int from public.list_visits()), 2, 'both are now Bob''s');
reset role;

-- ---- Withdrawal: no new Visits, reads still open ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6070000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.withdraw_account_processing('collection') $$, 'the account withdraws collection');
select throws_ok(
  $$ select public.create_visit('self_finding', null, 'kindness', now(), now()) $$,
  'P0001', 'processing_withdrawn', 'a withdrawn account records no new Visit');
select cmp_ok((select count(*)::int from public.list_visits()), '>', 0,
  'but its existing Visits still list');
reset role;

select * from finish();
rollback;
