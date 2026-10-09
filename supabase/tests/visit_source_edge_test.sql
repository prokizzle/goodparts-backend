-- A Visit records the system edge it was opened from, and a both-sides note is a Visit of its own
-- kind (GOO-1045, decision 033).
--
-- Covers the column's shape (nullable, no default, no foreign key), create_visit's new optional
-- p_edge_id and the old calls that omit it, what is stored or refused for each kind, that no edge
-- lifecycle (a delete, a merge and its undo, delete_part) deletes a Visit or rewrites its edge id,
-- and the account paths: the withdrawal gate, claim, delete_app_data and export.
begin;
select plan(45);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1045000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'edge1045a@test.dev', now(), now(), false),
  ('b1045000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'edge1045b@test.dev', now(), now(), false),
  ('c1045000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'edge1045anon@test.dev', now(), now(), true);

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('a104500a-0000-0000-0000-00000000aa01', 'a1045000-0000-0000-0000-000000000001',
   'The Planner', 'the_planner', 'MANAGER', 3, now(), now()),
  ('a104500a-0000-0000-0000-00000000aa02', 'a1045000-0000-0000-0000-000000000001',
   'The Risk Taker', 'the_risk_taker', 'FIREFIGHTER', 3, now(), now()),
  ('a104500a-0000-0000-0000-00000000aa03', 'a1045000-0000-0000-0000-000000000001',
   'The Organiser', 'the_organiser', 'MANAGER', 1, now(), now()),
  ('a104500a-0000-0000-0000-00000000aa04', 'a1045000-0000-0000-0000-000000000001',
   'The Little One', 'the_little_one', 'EXILE', 1, now(), now()),
  ('b104500a-0000-0000-0000-00000000bb01', 'b1045000-0000-0000-0000-000000000002',
   'The Planner', 'the_planner', 'MANAGER', 1, now(), now()),
  ('b104500a-0000-0000-0000-00000000bb02', 'b1045000-0000-0000-0000-000000000002',
   'The Risk Taker', 'the_risk_taker', 'FIREFIGHTER', 1, now(), now()),
  ('c104500a-0000-0000-0000-00000000cc01', 'c1045000-0000-0000-0000-000000000003',
   'The Dreamer', 'the_dreamer', 'MANAGER', 1, now(), now()),
  ('c104500a-0000-0000-0000-00000000cc02', 'c1045000-0000-0000-0000-000000000003',
   'The Doubter', 'the_doubter', 'FIREFIGHTER', 1, now(), now());

insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
values
  -- Alice: Planner and Risk Taker are polarized; Organiser protects the Little One.
  ('a10450ed-0000-0000-0000-0000000000e1', 'a1045000-0000-0000-0000-000000000001',
   'a104500a-0000-0000-0000-00000000aa01', 'a104500a-0000-0000-0000-00000000aa02', 'polarized'),
  ('a10450ed-0000-0000-0000-0000000000e2', 'a1045000-0000-0000-0000-000000000001',
   'a104500a-0000-0000-0000-00000000aa03', 'a104500a-0000-0000-0000-00000000aa04', 'supportive'),
  ('a10450ed-0000-0000-0000-0000000000e3', 'a1045000-0000-0000-0000-000000000001',
   'a104500a-0000-0000-0000-00000000aa01', 'a104500a-0000-0000-0000-00000000aa03', 'polarized'),
  -- Bob's own polarized pair.
  ('b10450ed-0000-0000-0000-0000000000e1', 'b1045000-0000-0000-0000-000000000002',
   'b104500a-0000-0000-0000-00000000bb01', 'b104500a-0000-0000-0000-00000000bb02', 'polarized'),
  -- The anonymous journal's pair.
  ('c10450ed-0000-0000-0000-0000000000e1', 'c1045000-0000-0000-0000-000000000003',
   'c104500a-0000-0000-0000-00000000cc01', 'c104500a-0000-0000-0000-00000000cc02', 'polarized');

-- ---- The column and the function's shape ----
select col_type_is('public', 'part_visits', 'source_edge_id', 'uuid', 'part_visits.source_edge_id is a uuid');
select col_is_null('public', 'part_visits', 'source_edge_id', 'it is nullable');
select col_hasnt_default('public', 'part_visits', 'source_edge_id', 'and has no default');
select is(
  (select count(*)::int from pg_constraint c join pg_attribute a
     on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.part_visits'::regclass and c.contype = 'f' and a.attname = 'source_edge_id'),
  0, 'no foreign key: no edge lifecycle can delete or rewrite a Visit');
select is(
  (select array_agg(pg_get_function_identity_arguments(p.oid)) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = 'create_visit'),
  array['p_kind text, p_part_id uuid, p_prompt_id text, p_started_at timestamp with time zone, p_completed_at timestamp with time zone, p_stance text, p_label text, p_note text, p_client_key text, p_edge_id uuid'],
  'create_visit has one overload, ending in an optional p_edge_id');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';

-- ---- Old calls that omit the edge keep saving ----
select isnt(
  public.create_visit('part', 'a104500a-0000-0000-0000-00000000aa01', 'unblend-manager-feel',
    now() - interval '10 minutes', now() - interval '5 minutes', 'curious', null, 'An old bundle.', 'old-positional'),
  null, 'a positional call with the nine old arguments still saves');
select isnt(
  public.create_visit(p_kind => 'part', p_part_id => 'a104500a-0000-0000-0000-00000000aa01',
    p_prompt_id => 'unblend-manager-feel', p_started_at => now() - interval '4 minutes',
    p_completed_at => now() - interval '3 minutes', p_stance => null, p_note => null, p_client_key => 'old-named'),
  null, 'and so does a named call with the eight keys a part Visit sends');
reset role;
select is((select count(*)::int from public.part_visits
            where user_id = 'a1045000-0000-0000-0000-000000000001' and source_edge_id is not null), 0,
  'neither records an edge');

-- ---- A part Visit opened from an edge ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';
create temp table pv on commit drop as
  select public.create_visit('part', 'a104500a-0000-0000-0000-00000000aa03', 'unblend-manager-feel',
    now() - interval '2 minutes', now(), null, null, 'From the system view.', 'edge-part',
    'a10450ed-0000-0000-0000-0000000000e2') as id;
create temp table other_side on commit drop as
  select public.create_visit('part', 'a104500a-0000-0000-0000-00000000aa01', 'unblend-manager-feel',
    now() - interval '2 minutes', now(), null, null, null, 'not-touching',
    'a10450ed-0000-0000-0000-0000000000e2') as id;
create temp table foreign_edge on commit drop as
  select public.create_visit('part', 'a104500a-0000-0000-0000-00000000aa01', 'unblend-manager-feel',
    now() - interval '2 minutes', now(), null, null, null, 'foreign-edge',
    'b10450ed-0000-0000-0000-0000000000e1') as id;
create temp table gone_edge on commit drop as
  select public.create_visit('part', 'a104500a-0000-0000-0000-00000000aa01', 'unblend-manager-feel',
    now() - interval '2 minutes', now(), null, null, 'Still kept.', 'gone-edge',
    'a10450ed-0000-0000-0000-0000000000ff') as id;
create temp table sf_edge on commit drop as
  select public.create_visit('self_finding', null, 'who-notices', now() - interval '1 minute', now(),
    null, 'spacious', null, 'self-finding-edge', 'a10450ed-0000-0000-0000-0000000000e1') as id;
grant select on pv, other_side, foreign_edge, gone_edge, sf_edge to postgres;
select is(
  public.create_visit('part', 'a104500a-0000-0000-0000-00000000aa03', 'unblend-manager-feel',
    now() - interval '2 minutes', now(), null, null, 'A retry.', 'edge-part', 'a10450ed-0000-0000-0000-0000000000e1'),
  (select id from pv), 'a retry under the same client key answers with the stored Visit');
reset role;
select is((select source_edge_id from public.part_visits where id = (select id from pv)),
  'a10450ed-0000-0000-0000-0000000000e2'::uuid, 'the caller''s edge touching the part is recorded');
select is((select source_edge_id from public.part_visits where id = (select id from pv)),
  'a10450ed-0000-0000-0000-0000000000e2'::uuid, 'and the retry did not change it');
select is((select source_edge_id from public.part_visits where id = (select id from other_side)), null,
  'an edge that does not touch the Visit''s part is stored as null');
select is((select source_edge_id from public.part_visits where id = (select id from foreign_edge)), null,
  'another account''s edge is stored as null, not refused');
select is((select row(source_edge_id, note)::text from public.part_visits where id = (select id from gone_edge)),
  row(null::uuid, 'Still kept.')::text, 'an edge that is gone is stored as null, and the note is kept');
select is((select source_edge_id from public.part_visits where id = (select id from sf_edge)), null,
  'a self-finding practice never records an edge');

-- ---- A both-sides note ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';
create temp table bs on commit drop as
  select public.create_visit('both_sides', null, 'both-sides-note', now() - interval '3 minutes', now(),
    null, null, '  They both want me safe.  ', 'both-sides-1', 'a10450ed-0000-0000-0000-0000000000e1') as id;
create temp table bs_quiet on commit drop as
  select public.create_visit('both_sides', null, 'both-sides-note', now() - interval '3 minutes', now(),
    null, null, null, null, 'a10450ed-0000-0000-0000-0000000000e3') as id;
grant select on bs, bs_quiet to postgres;
select throws_ok(
  $$ select public.create_visit('both_sides', null, 'both-sides-note', now(), now(), null, null, 'x', null,
       'b10450ed-0000-0000-0000-0000000000e1') $$,
  'P0002', 'edge_not_found', 'a both-sides note on another account''s edge is refused');
select throws_ok(
  $$ select public.create_visit('both_sides', null, 'both-sides-note', now(), now(), null, null, 'x', null,
       'a10450ed-0000-0000-0000-0000000000ff') $$,
  'P0002', 'edge_not_found', 'and so is one on an edge that is gone');
select throws_ok(
  $$ select public.create_visit('both_sides', null, 'both-sides-note', now(), now(), null, null, 'x') $$,
  '22023', 'invalid_visit_shape', 'a both-sides note names an edge');
select throws_ok(
  $$ select public.create_visit('both_sides', 'a104500a-0000-0000-0000-00000000aa01', 'both-sides-note', now(), now(),
       'curious', null, 'x', null, 'a10450ed-0000-0000-0000-0000000000e1') $$,
  '22023', 'invalid_visit_shape', 'and no single part or stance');
select throws_ok(
  $$ select public.create_visit('both_sides', null, 'unblend-manager-feel', now(), now(), null, null, 'x', null,
       'a10450ed-0000-0000-0000-0000000000e1') $$,
  '22023', 'invalid_visit_prompt', 'and cites the both-sides prompt');
-- Copilot on #966: only a polarized pair has two sides; e2 is supportive.
select throws_ok(
  $$ select public.create_visit('both_sides', null, 'both-sides-note', now(), now(), null, null, 'x', null,
       'a10450ed-0000-0000-0000-0000000000e2') $$,
  'P0002', 'edge_not_found', 'a both-sides note on a supportive edge is refused: it is not a pair');
select is((select count(*)::int from public.list_visits('a104500a-0000-0000-0000-00000000aa01')
            where kind <> 'part'), 0, 'a part''s Visit list never carries a both-sides note');
reset role;
select is(
  (select row(kind, part_id, source_edge_id, note)::text from public.part_visits where id = (select id from bs)),
  row('both_sides', null::uuid, 'a10450ed-0000-0000-0000-0000000000e1'::uuid, 'They both want me safe.')::text,
  'a both-sides note is stored on its edge, with no part and a trimmed note');
select is((select note from public.part_visits where id = (select id from bs_quiet)), null,
  'the note is optional');
select throws_ok(
  $$ insert into public.part_visits (user_id, kind, prompt_id, started_at, completed_at)
     values ('a1045000-0000-0000-0000-000000000001', 'both_sides', 'both-sides-note', now(), now()) $$,
  '23514', null, 'the table refuses a both-sides row with no edge');

-- ---- No edge lifecycle deletes a Visit or rewrites its edge id ----
-- Organiser merges into Planner: the Planner–Organiser edge (e3) would be a self-loop, so the merge
-- deletes it; undo puts it back under the same id. A foreign key on delete set null would lose it.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_parts('a104500a-0000-0000-0000-00000000aa01', 'a104500a-0000-0000-0000-00000000aa03') $$,
  'The Organiser merges into The Planner');
reset role;
select is((select source_edge_id from public.part_visits where id = (select id from bs_quiet)),
  'a10450ed-0000-0000-0000-0000000000e3'::uuid, 'the merge deleted the edge, and the note keeps its id');
create temp table m on commit drop as
  select id from public.part_merge_history where secondary_part_id = 'a104500a-0000-0000-0000-00000000aa03';
grant select on m to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.undo_merge((select id from m)) $$, 'the merge is undone');
reset role;
select is(
  (select count(*)::int from public.part_visits v join public.part_relationships r
      on r.id = v.source_edge_id and r.user_id = v.user_id
    where v.id in ((select id from bs_quiet), (select id from pv))),
  2, 'after the undo both Visits join their edges again');
delete from public.part_relationships where id = 'a10450ed-0000-0000-0000-0000000000e1';
select is((select source_edge_id from public.part_visits where id = (select id from bs)),
  'a10450ed-0000-0000-0000-0000000000e1'::uuid, 'deleting an edge leaves the note and its edge id');

-- ---- A Visit follows its edge to the row that survives a dedupe ----
-- The worker stores each direction of a polarized pair as its own row. Deleting one direction
-- (GOO-1040 removes an edge no evidence supports) leaves the pair on the other, and the note
-- follows it. Deleting the last row on a pair leaves the id, which then reads as gone.
-- e2 is Organiser -> Little One (supportive); e4 is the same pair the other way round. A part Visit
-- follows the pair to e2; a both-sides note only follows to a polarized row, so it stays on e4.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
values ('a10450ed-0000-0000-0000-0000000000e4', 'a1045000-0000-0000-0000-000000000001',
        'a104500a-0000-0000-0000-00000000aa04', 'a104500a-0000-0000-0000-00000000aa03', 'supportive');
insert into public.part_visits (id, user_id, kind, part_id, prompt_id, started_at, completed_at, source_edge_id)
values ('a104500e-0000-0000-0000-0000000000f1', 'a1045000-0000-0000-0000-000000000001', 'both_sides', null,
        'both-sides-note', now() - interval '1 minute', now(), 'a10450ed-0000-0000-0000-0000000000e4'),
       ('a104500e-0000-0000-0000-0000000000f3', 'a1045000-0000-0000-0000-000000000001', 'part',
        'a104500a-0000-0000-0000-00000000aa03', 'unblend-manager-feel', now() - interval '1 minute', now(),
        'a10450ed-0000-0000-0000-0000000000e4');
delete from public.part_relationships where id = 'a10450ed-0000-0000-0000-0000000000e4';
select is((select source_edge_id from public.part_visits where id = 'a104500e-0000-0000-0000-0000000000f3'),
  'a10450ed-0000-0000-0000-0000000000e2'::uuid,
  'deleting one direction of a pair moves a part Visit to the other direction');
select is((select source_edge_id from public.part_visits where id = 'a104500e-0000-0000-0000-0000000000f1'),
  'a10450ed-0000-0000-0000-0000000000e4'::uuid,
  'but a both-sides note is never moved onto a row that is not polarized');

-- A polarized pair stored both ways (e1 was deleted above, so its direction is free again).
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
values ('a10450ed-0000-0000-0000-0000000000e7', 'a1045000-0000-0000-0000-000000000001',
        'a104500a-0000-0000-0000-00000000aa02', 'a104500a-0000-0000-0000-00000000aa01', 'polarized'),
       ('a10450ed-0000-0000-0000-0000000000e8', 'a1045000-0000-0000-0000-000000000001',
        'a104500a-0000-0000-0000-00000000aa01', 'a104500a-0000-0000-0000-00000000aa02', 'polarized');
insert into public.part_visits (id, user_id, kind, prompt_id, started_at, completed_at, source_edge_id)
values ('a104500e-0000-0000-0000-0000000000f4', 'a1045000-0000-0000-0000-000000000001', 'both_sides',
        'both-sides-note', now() - interval '1 minute', now(), 'a10450ed-0000-0000-0000-0000000000e8');
delete from public.part_relationships where id = 'a10450ed-0000-0000-0000-0000000000e8';
select is((select source_edge_id from public.part_visits where id = 'a104500e-0000-0000-0000-0000000000f4'),
  'a10450ed-0000-0000-0000-0000000000e7'::uuid,
  'deleting one direction of a polarized pair moves the note to the other direction');

-- merge_parts deletes the absorbed part's edge when the survivor already has one to the same part;
-- the Visit follows it to the survivor's edge, as evidence and verdicts do.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values ('a104500a-0000-0000-0000-00000000aa05', 'a1045000-0000-0000-0000-000000000001',
        'The Second Organiser', 'the_second_organiser', 'MANAGER', 1, now(), now());
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
values ('a10450ed-0000-0000-0000-0000000000e6', 'a1045000-0000-0000-0000-000000000001',
        'a104500a-0000-0000-0000-00000000aa05', 'a104500a-0000-0000-0000-00000000aa04', 'supportive');
insert into public.part_visits (id, user_id, kind, part_id, prompt_id, started_at, completed_at, source_edge_id)
values ('a104500e-0000-0000-0000-0000000000f2', 'a1045000-0000-0000-0000-000000000001', 'part',
        'a104500a-0000-0000-0000-00000000aa05', 'unblend-manager-feel', now() - interval '1 minute', now(),
        'a10450ed-0000-0000-0000-0000000000e6');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.merge_parts('a104500a-0000-0000-0000-00000000aa03', 'a104500a-0000-0000-0000-00000000aa05') $$,
  'The Second Organiser merges into The Organiser, whose edge to The Little One survives');
reset role;
select is((select row(part_id, source_edge_id)::text from public.part_visits where id = 'a104500e-0000-0000-0000-0000000000f2'),
  row('a104500a-0000-0000-0000-00000000aa03'::uuid, 'a10450ed-0000-0000-0000-0000000000e2'::uuid)::text,
  'the Visit follows its part and its edge to the survivor''s');
create temp table m2 on commit drop as
  select id from public.part_merge_history where secondary_part_id = 'a104500a-0000-0000-0000-00000000aa05';
grant select on m2 to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.undo_merge((select id from m2)) $$, 'that merge is undone');
reset role;
select is((select row(part_id, source_edge_id)::text from public.part_visits where id = 'a104500e-0000-0000-0000-0000000000f2'),
  row('a104500a-0000-0000-0000-00000000aa05'::uuid, 'a10450ed-0000-0000-0000-0000000000e6'::uuid)::text,
  'and the undo puts the Visit back on its own part and its own edge');

-- ---- The withdrawal gate covers a both-sides note ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b1045000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok($$ select public.withdraw_account_processing('collection') $$, 'Bob withdraws collection');
select throws_ok(
  $$ select public.create_visit('both_sides', null, 'both-sides-note', now(), now(), null, null, 'x', null,
       'b10450ed-0000-0000-0000-0000000000e1') $$,
  'P0001', 'processing_withdrawn', 'a withdrawn account records no both-sides note');
reset role;

-- ---- Claim, export, delete_app_data ----
insert into public.part_visits (id, user_id, kind, prompt_id, started_at, completed_at, note, source_edge_id)
values ('c104500e-0000-0000-0000-000000000001', 'c1045000-0000-0000-0000-000000000003', 'both_sides',
        'both-sides-note', now() - interval '1 hour', now() - interval '59 minutes', 'Anonymous pair.',
        'c10450ed-0000-0000-0000-0000000000e1');
-- The anonymous journal also has the claimer's pair, so the claim deletes its copy as a duplicate.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values ('c104500a-0000-0000-0000-00000000cc03', 'c1045000-0000-0000-0000-000000000003',
        'The Planner', 'the_planner', 'MANAGER', 1, now(), now()),
       ('c104500a-0000-0000-0000-00000000cc04', 'c1045000-0000-0000-0000-000000000003',
        'The Organiser', 'the_organiser', 'MANAGER', 1, now(), now());
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
values ('c10450ed-0000-0000-0000-0000000000e2', 'c1045000-0000-0000-0000-000000000003',
        'c104500a-0000-0000-0000-00000000cc03', 'c104500a-0000-0000-0000-00000000cc04', 'polarized');
insert into public.part_visits (id, user_id, kind, prompt_id, started_at, completed_at, note, source_edge_id)
values ('c104500e-0000-0000-0000-000000000002', 'c1045000-0000-0000-0000-000000000003', 'both_sides',
        'both-sides-note', now() - interval '1 hour', now() - interval '59 minutes', 'Same pair.',
        'c10450ed-0000-0000-0000-0000000000e2');
insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c1045000-0000-0000-0000-00000000c104', 'c1045000-0000-0000-0000-000000000003', now());
drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1045000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c1045000-0000-0000-0000-00000000c104') $$,
  'Alice claims the anonymous journal');
create temp table export on commit drop as select public.export_account_data() as doc;
reset role;
select is(
  (select row(user_id, source_edge_id)::text from public.part_visits where id = 'c104500e-0000-0000-0000-000000000001'),
  row('a1045000-0000-0000-0000-000000000001'::uuid, 'c10450ed-0000-0000-0000-0000000000e1'::uuid)::text,
  'the claimed both-sides note is Alice''s, still on its edge');
select is(
  (select source_edge_id from public.part_visits where id = 'c104500e-0000-0000-0000-000000000002'),
  'a10450ed-0000-0000-0000-0000000000e3'::uuid,
  'a note on an anonymous edge the claim deletes as a duplicate follows it to Alice''s edge on that pair');
select ok(
  (select bool_and(v ? 'source_edge_id') from export, jsonb_array_elements(doc -> 'part_visits') v)
    and (select count(*) from export, jsonb_array_elements(doc -> 'part_visits') v
          where v ->> 'source_edge_id' = 'c10450ed-0000-0000-0000-0000000000e1') = 1,
  'the export carries every Visit''s source_edge_id');
select lives_ok($$ select public.delete_app_data_goodparts('a1045000-0000-0000-0000-000000000001') $$,
  'Alice''s GoodParts data is deleted');
select is((select count(*)::int from public.part_visits where user_id = 'a1045000-0000-0000-0000-000000000001'), 0,
  'and every Visit goes with it, both-sides notes included');

select * from finish();
rollback;
