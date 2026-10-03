-- Part suggestions from a journal export (GOO-785, 20260930000002, decision 020).
--
-- What this file guarantees:
--   * the three tables are the owner's to read and nobody's to write from a client: owner SELECT
--     through RLS, every client INSERT, UPDATE and DELETE refused;
--   * part_suggestion_run_status derives pending, ready, unparseable and empty, per owner;
--   * confirm_part_suggestion is the only door to a parts row: it links every evidence entry
--     through reconcile_part, so first_seen/last_seen/frequency come from the journal's dates; it
--     folds into an existing part by canonical name or alias; it unions and caps triggers and
--     beliefs onto the part; it takes a rename; it refuses a closed, foreign or evidence-less
--     suggestion; it never links another account's entry named in the evidence; it keeps an
--     existing part's role when the suggestion's is UNKNOWN; and it carries import_entries'
--     prologue, withdrawal included;
--   * a 'failed' ledger row (the text was never read) settles the entry and reads as unparseable,
--     told apart by failed_count;
--   * the dismiss RPCs close open rows only, never another account's, and stay open after a
--     withdrawal of collection;
--   * union_capped_text keeps order, drops blanks and case-insensitive duplicates, and caps.
--
-- Users: 01 alice (journal export, the happy path), 02 bob (another account; his run is all
-- unparseable), 03 carol (withdraws; her run is empty), ff (no account: claimed away).
-- The worker's writes are made here as the table owner, the way the service role makes them.
begin;
select plan(48);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a7850000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice785@test.dev', now(), now()),
  ('a7850000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob785@test.dev', now(), now()),
  ('a7850000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'carol785@test.dev', now(), now());

-- Three journal exports, admitted by the real import_entries.
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000001","role":"authenticated"}';
select public.import_entries('journal_export',
  '[{"text":"the critic would not let me rest in the new year","occurred_at":"2023-01-10T08:00:00Z"},
    {"text":"deadlines again and the critic kept me up all night","occurred_at":"2023-02-20T08:00:00Z"},
    {"text":"a quiet walk with nothing much on my mind at all","occurred_at":"2023-03-05T08:00:00Z"}]'::jsonb,
  'k-alice');
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000002","role":"authenticated"}';
select public.import_entries('journal_export',
  '[{"text":"bob wrote one page in his journal that year","occurred_at":"2022-05-01T08:00:00Z"}]'::jsonb, 'k-bob');
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000003","role":"authenticated"}';
select public.import_entries('journal_export',
  '[{"text":"carol wrote one page in her journal that year","occurred_at":"2022-06-01T08:00:00Z"}]'::jsonb, 'k-carol');
set local "request.jwt.claims" = '';

create temporary table _e on commit drop as
  select e.id, e.user_id, e.occurred_at, i.id as import_id,
         row_number() over (partition by e.user_id order by e.occurred_at) as n
    from public.entries e join public.entry_imports i on i.id = e.import_id
   where e.user_id::text like 'a7850000-%';
grant select on _e to authenticated;

-- Alice already has a part whose alias is "The Organizer".
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen, name_aliases)
values ('c7850000-0000-0000-0000-00000000a001', 'a7850000-0000-0000-0000-000000000001', 'The Planner', 'the_planner',
        'MANAGER', 3, '2026-09-01 08:00:00+00', '2026-09-20 08:00:00+00', array['The Organizer']);

-- The worker's writes: one run per import.
insert into public.part_suggestion_runs (id, user_id, source_kind, import_id, entry_count, extractor_version)
select case e.user_id::text
         when 'a7850000-0000-0000-0000-000000000001' then 'b7850000-0000-0000-0000-0000000000a1'
         when 'a7850000-0000-0000-0000-000000000002' then 'b7850000-0000-0000-0000-0000000000b1'
         else 'b7850000-0000-0000-0000-0000000000c1' end::uuid,
       e.user_id, 'journal_export', e.import_id,
       (select entry_count from public.entry_imports where id = e.import_id), 'test-1'
  from (select distinct user_id, import_id from _e) e;

insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, role_category, description, triggers, beliefs, evidence, confidence, existing_part_id)
values
  -- Named in both of alice's first two entries.
  ('d7850000-0000-0000-0000-00000000a001', 'a7850000-0000-0000-0000-000000000001', 'b7850000-0000-0000-0000-0000000000a1',
   'journal_export', 'The Critic', 'the_critic', 'MANAGER', 'keeps you working',
   array['deadlines', 'Deadlines ', ' praise'], array['rest is lazy'],
   jsonb_build_array(
     jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 2), 'quote', 'kept me up'),
     jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 1), 'quote', 'would not let me rest')),
   0.8, null),
  ('d7850000-0000-0000-0000-00000000a002', 'a7850000-0000-0000-0000-000000000001', 'b7850000-0000-0000-0000-0000000000a1',
   'journal_export', 'The Dreamer', 'the_dreamer', 'EXILE', null, '{}', '{}',
   jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 1), 'quote', null)),
   0.7, null),
  ('d7850000-0000-0000-0000-00000000a003', 'a7850000-0000-0000-0000-000000000001', 'b7850000-0000-0000-0000-0000000000a1',
   'journal_export', 'Worrier', 'worrier', 'UNKNOWN', null, '{}', '{}',
   jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 2), 'quote', null)),
   0.65, null),
  -- "The Organizer" is an alias of alice's existing Planner.
  ('d7850000-0000-0000-0000-00000000a004', 'a7850000-0000-0000-0000-000000000001', 'b7850000-0000-0000-0000-0000000000a1',
   'journal_export', 'The Organizer', 'the_organizer', 'MANAGER', null, array['a messy desk'], '{}',
   jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 2), 'quote', null)),
   0.9, 'c7850000-0000-0000-0000-00000000a001'),
  -- Its only evidence entry does not exist.
  ('d7850000-0000-0000-0000-00000000a005', 'a7850000-0000-0000-0000-000000000001', 'b7850000-0000-0000-0000-0000000000a1',
   'journal_export', 'Ghost', 'ghost', 'UNKNOWN', null, '{}', '{}',
   jsonb_build_array(jsonb_build_object('entry_id', '00000000-0000-0000-0000-000000000785', 'quote', null)),
   0.9, null),
  ('d7850000-0000-0000-0000-00000000a006', 'a7850000-0000-0000-0000-000000000001', 'b7850000-0000-0000-0000-0000000000a1',
   'journal_export', 'Sleeper', 'sleeper', 'UNKNOWN', null, '{}', '{}',
   jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 3), 'quote', null)),
   0.6, null),
  -- Carol's, for the withdrawal gates. Bob's run has none.
  ('d7850000-0000-0000-0000-00000000c001', 'a7850000-0000-0000-0000-000000000003', 'b7850000-0000-0000-0000-0000000000c1',
   'journal_export', 'Carol''s Guard', 'carol_s_guard', 'PROTECTOR', null, '{}', '{}',
   jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000003'), 'quote', null)),
   0.9, null);

-- Alice: two entries settled, one still to come. Bob: unparseable. Carol: the model read it and
-- found nothing (her one suggestion above is inserted by hand only to exercise the gates; her
-- state is asserted before it matters, with the suggestion excluded).
insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
select 'b7850000-0000-0000-0000-0000000000a1', id, user_id, 'suggested'
  from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n in (1, 2);
insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
select 'b7850000-0000-0000-0000-0000000000b1', id, user_id, 'unparseable'
  from _e where user_id = 'a7850000-0000-0000-0000-000000000002';

-- ---------------------------------------------------------------------------------------------
-- Reads and writes as a client.
-- ---------------------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000001","role":"authenticated"}';
select is((select count(*)::int from public.part_suggestions), 6, 'alice reads her own suggestions, and only hers');
select is((select count(*)::int from public.part_suggestion_runs), 1, 'alice reads her own run, and only hers');
select is((select count(*)::int from public.part_suggestion_run_entries), 2, 'alice reads her own ledger, and only hers');
select throws_ok(
  $$ insert into public.part_suggestions (user_id, run_id, source_kind, name, canonical_name, evidence, confidence)
     values ('a7850000-0000-0000-0000-000000000001', 'b7850000-0000-0000-0000-0000000000a1', 'journal_export',
             'Made Up', 'made_up', '[{"entry_id":null}]', 1) $$,
  '42501', null, 'a client cannot write its own suggestion');
select throws_ok(
  $$ update public.part_suggestions set status = 'confirmed' where user_id = 'a7850000-0000-0000-0000-000000000001' $$,
  '42501', null, 'a client cannot confirm by updating the row');
select throws_ok(
  $$ delete from public.part_suggestions $$,
  '42501', null, 'a client cannot delete suggestions');
select throws_ok(
  $$ insert into public.part_suggestion_runs (user_id, source_kind, entry_count, extractor_version)
     values ('a7850000-0000-0000-0000-000000000001', 'journal_export', 1, 'x') $$,
  '42501', null, 'a client cannot start a run');
select throws_ok(
  $$ delete from public.part_suggestion_run_entries $$,
  '42501', null, 'a client cannot rewrite the ledger');

-- ---------------------------------------------------------------------------------------------
-- The derived state.
-- ---------------------------------------------------------------------------------------------
select results_eq(
  $$ select state, done_count, pending_count, suggestion_count, open_count from public.part_suggestion_run_status $$,
  $$ values ('pending'::text, 2, 1, 6, 6) $$,
  'alice''s batch is pending while one entry is unsettled, and she sees only her own run');
reset role;
insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
select 'b7850000-0000-0000-0000-0000000000a1', id, user_id, 'empty'
  from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 3;
set local role authenticated;
select is((select state from public.part_suggestion_run_status), 'ready', 'once every entry settled, a batch with suggestions is ready');
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000002","role":"authenticated"}';
select results_eq(
  $$ select state, unparseable_count, suggestion_count from public.part_suggestion_run_status $$,
  $$ values ('unparseable'::text, 1, 0) $$,
  'a batch the model never answered readably is unparseable: the visible no-op, zero suggestions');
reset role;
update public.part_suggestion_run_entries set outcome = 'failed' where run_id = 'b7850000-0000-0000-0000-0000000000b1';
set local role authenticated;
select results_eq(
  $$ select state, pending_count, unparseable_count, failed_count from public.part_suggestion_run_status $$,
  $$ values ('unparseable'::text, 0, 0, 1) $$,
  'a failed entry is settled, not pending, and reads as the same no-op with failed_count saying why');
reset role;
update public.part_suggestion_run_entries set outcome = 'unparseable' where run_id = 'b7850000-0000-0000-0000-0000000000b1';
-- Carol's run as the worker would leave it for an empty answer: her hand-made suggestion is moved
-- aside for this one assertion.
update public.part_suggestions set run_id = 'b7850000-0000-0000-0000-0000000000a1' where id = 'd7850000-0000-0000-0000-00000000c001';
insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
select 'b7850000-0000-0000-0000-0000000000c1', id, user_id, 'empty'
  from _e where user_id = 'a7850000-0000-0000-0000-000000000003';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000003","role":"authenticated"}';
select is((select state from public.part_suggestion_run_status), 'empty', 'a batch read with no part found is empty');
reset role;
update public.part_suggestions set run_id = 'b7850000-0000-0000-0000-0000000000c1' where id = 'd7850000-0000-0000-0000-00000000c001';

-- ---------------------------------------------------------------------------------------------
-- confirm_part_suggestion.
-- ---------------------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000001","role":"authenticated"}';
select is((select count(*)::int from public.parts where canonical_name = 'the_critic'), 0, 'no part exists before the user confirms');
select isnt(public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a001'), null, 'alice confirms The Critic');
reset role;
select results_eq(
  $$ select name, role_category::text, frequency, first_seen, last_seen, triggers, beliefs
       from public.parts where user_id = 'a7850000-0000-0000-0000-000000000001' and canonical_name = 'the_critic' $$,
  $$ values ('The Critic'::text, 'MANAGER'::text, 2, '2023-01-10 08:00:00+00'::timestamptz,
             '2023-02-20 08:00:00+00'::timestamptz, array['deadlines', 'praise'], array['rest is lazy']) $$,
  'the part is dated by the journal, counted once per evidence entry, and carries the unioned triggers and beliefs');
select set_eq(
  $$ select ep.entry_id, ep.quote from public.entry_parts ep join public.parts p on p.id = ep.part_id
      where p.canonical_name = 'the_critic' and p.user_id = 'a7850000-0000-0000-0000-000000000001' $$,
  $$ select id, case n when 1 then 'would not let me rest' else 'kept me up' end from _e
      where user_id = 'a7850000-0000-0000-0000-000000000001' and n in (1, 2) $$,
  'every evidence entry is linked to the part, with its quote');
select results_eq(
  $$ select s.status, s.resolved_part_id = p.id, s.resolved_at is not null
       from public.part_suggestions s, public.parts p
      where s.id = 'd7850000-0000-0000-0000-00000000a001' and p.canonical_name = 'the_critic'
        and p.user_id = 'a7850000-0000-0000-0000-000000000001' $$,
  $$ values ('confirmed'::text, true, true) $$,
  'the suggestion is confirmed and names its part');

set local role authenticated;
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a001') $$,
  'P0001', 'suggestion_not_open', 'a suggestion cannot be confirmed twice');
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000c001') $$,
  'P0002', 'suggestion_not_found', 'another account''s suggestion reads as not found');
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a002', '   ') $$,
  '22023', 'empty_part_name', 'a blank rename is refused');
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a002', '!!!') $$,
  '22023', 'invalid_part_name', 'a rename with nothing canonical is refused');
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a005') $$,
  'P0002', 'suggestion_evidence_missing', 'a suggestion whose entries are all gone cannot become a part');

select is(public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a004'),
  'c7850000-0000-0000-0000-00000000a001'::uuid, 'a name that is an existing part''s alias folds into that part');
reset role;
select results_eq(
  $$ select (select count(*)::int from public.parts where user_id = 'a7850000-0000-0000-0000-000000000001'),
            frequency, triggers
       from public.parts where id = 'c7850000-0000-0000-0000-00000000a001' $$,
  $$ values (2, 4, array['a messy desk']) $$,
  'no second part: the existing one gains the appearance and the trigger');

set local role authenticated;
select lives_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a002', '  Big Dreamer ') $$,
  'alice confirms The Dreamer under her own name for it');
reset role;
select results_eq(
  $$ select name, canonical_name, role_category::text from public.parts
      where user_id = 'a7850000-0000-0000-0000-000000000001' and canonical_name = 'big_dreamer' $$,
  $$ values ('Big Dreamer'::text, 'big_dreamer'::text, 'EXILE'::text) $$,
  'the part takes the user''s name, trimmed, and the suggested role');

-- A confirm into a part that already has the entry linked does not link it twice.
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence)
values ('d7850000-0000-0000-0000-00000000a007', 'a7850000-0000-0000-0000-000000000001',
        'b7850000-0000-0000-0000-0000000000a1', 'journal_export', 'Critic', 'critic',
        jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 1))),
        0.7);
set local role authenticated;
select lives_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a007', 'The Critic') $$,
  'a second suggestion renamed onto The Critic confirms');
reset role;
select results_eq(
  $$ select frequency, (select count(*)::int from public.entry_parts ep where ep.part_id = p.id)
       from public.parts p where p.user_id = 'a7850000-0000-0000-0000-000000000001' and p.canonical_name = 'the_critic' $$,
  $$ values (2, 2) $$,
  'an entry already linked to the part is not linked or counted again');

-- ---------------------------------------------------------------------------------------------
-- Dismissing.
-- ---------------------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000001","role":"authenticated"}';
select is(public.dismiss_part_suggestion('d7850000-0000-0000-0000-00000000a003'), 1, 'alice dismisses Worrier');
select is(public.dismiss_part_suggestion('d7850000-0000-0000-0000-00000000a003'), 0, 'a second dismiss changes nothing');
select is(public.dismiss_part_suggestion('d7850000-0000-0000-0000-00000000c001'), 0, 'alice cannot dismiss carol''s suggestion');
select is(public.dismiss_part_suggestion_run('b7850000-0000-0000-0000-0000000000a1'), 2,
  'dismissing the batch closes the two still open (Ghost and Sleeper), and only those');
reset role;
select results_eq(
  $$ select (select dismissed_at is not null from public.part_suggestion_runs where id = 'b7850000-0000-0000-0000-0000000000a1'),
            (select count(*)::int from public.part_suggestions where run_id = 'b7850000-0000-0000-0000-0000000000a1' and status = 'open'),
            (select count(*)::int from public.part_suggestions where run_id = 'b7850000-0000-0000-0000-0000000000a1' and status = 'confirmed'),
            (select status from public.part_suggestions where id = 'd7850000-0000-0000-0000-00000000c001') $$,
  $$ values (true, 0, 4, 'open'::text) $$,
  'the run is stamped, confirmed rows keep their state, and carol''s is untouched');

-- ---------------------------------------------------------------------------------------------
-- Tenancy of the evidence, and the role of an existing part.
-- ---------------------------------------------------------------------------------------------
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence)
values
  -- Alice's suggestion whose evidence names bob's entry as well as her own.
  ('d7850000-0000-0000-0000-00000000a008', 'a7850000-0000-0000-0000-000000000001',
   'b7850000-0000-0000-0000-0000000000a1', 'journal_export', 'Stowaway', 'stowaway',
   jsonb_build_array(
     jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000002')),
     jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 3))),
   0.8),
  -- Evidence that names only bob's entry.
  ('d7850000-0000-0000-0000-00000000a009', 'a7850000-0000-0000-0000-000000000001',
   'b7850000-0000-0000-0000-0000000000a1', 'journal_export', 'Trespasser', 'trespasser',
   jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000002'))),
   0.8);
-- An UNKNOWN-role suggestion that folds into alice's Planner, a MANAGER.
insert into public.part_suggestions
  (id, user_id, run_id, source_kind, name, canonical_name, role_category, evidence, confidence)
values ('d7850000-0000-0000-0000-00000000a010', 'a7850000-0000-0000-0000-000000000001',
        'b7850000-0000-0000-0000-0000000000a1', 'journal_export', 'The Planner', 'the_planner', 'UNKNOWN',
        jsonb_build_array(jsonb_build_object('entry_id', (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000001' and n = 3))),
        0.8);
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a008') $$,
  'alice confirms a suggestion whose evidence also names another account''s entry');
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a009') $$,
  'P0002', 'suggestion_evidence_missing', 'evidence that names only another account''s entry links nothing');
select lives_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000a010') $$,
  'alice confirms an UNKNOWN-role suggestion into her Planner');
reset role;
select results_eq(
  $$ select (select count(*)::int from public.entry_parts ep
              where ep.entry_id = (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000002')),
            (select count(*)::int from public.parts where user_id = 'a7850000-0000-0000-0000-000000000002'),
            (select count(*)::int from public.entry_parts ep join public.parts p on p.id = ep.part_id
              where p.canonical_name = 'stowaway' and p.user_id = 'a7850000-0000-0000-0000-000000000001') $$,
  $$ values (0, 0, 1) $$,
  'only alice''s own evidence entry is linked; bob''s entry and bob''s parts are untouched');
select results_eq(
  $$ select role_category::text, frequency from public.parts where id = 'c7850000-0000-0000-0000-00000000a001' $$,
  $$ values ('MANAGER'::text, 5) $$,
  'confirming an UNKNOWN role into an existing part keeps its role, and still counts the entry');

-- ---------------------------------------------------------------------------------------------
-- The house gates.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '';
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000c001') $$,
  '28000', 'not_authenticated', 'no session is refused');
-- GOO-937: the connector token needs a live OAuth session; with none, refuse_dead_connector()
-- refuses it first, before the connector refusal this assertion is about.
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
values ('0a937c00-0000-0000-0000-000000000004', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect', 'authorization_code,refresh_token', 'ChatGPT', 'public', 'none') on conflict (id) do nothing;
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a937500-0000-0000-0000-000000000004', 'a7850000-0000-0000-0000-000000000003', now(), now(), '0a937c00-0000-0000-0000-000000000004', null) on conflict (id) do nothing;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000003","role":"authenticated","client_id":"0a937c00-0000-0000-0000-000000000004","session_id":"0a937500-0000-0000-0000-000000000004"}';
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000c001') $$,
  '42501', 'part_suggestion_refused_for_connector', 'a connector token cannot confirm a part');
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000003","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"a7850000-0000-0000-0000-000000000001"}';
select throws_ok($$ select public.dismiss_part_suggestion('d7850000-0000-0000-0000-00000000c001') $$,
  '28000', 'session_mismatch', 'a call under a different account than the client expects is refused');
set local request.headers = '{}';
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-0000000000ff","role":"authenticated"}';
select throws_ok($$ select public.dismiss_part_suggestion_run('b7850000-0000-0000-0000-0000000000c1') $$,
  '28000', 'account_claimed', 'a session whose account was claimed away is refused');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7850000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok($$ select public.withdraw_account_processing('collection') $$, 'carol withdraws consent to collection');
select throws_ok($$ select public.confirm_part_suggestion('d7850000-0000-0000-0000-00000000c001') $$,
  'P0001', 'processing_withdrawn', 'a withdrawn account cannot turn a suggestion into a part');
select is(public.dismiss_part_suggestion('d7850000-0000-0000-0000-00000000c001'), 1,
  'but it can still decline one: dismissing is not collection');
reset role;

-- ---------------------------------------------------------------------------------------------
-- The shared list helper, and the cascade from an entry.
-- ---------------------------------------------------------------------------------------------
select is(public.union_capped_text(array['a', 'B', ''], array['b', ' c ', null, 'A', 'd'], 3), array['a', 'B', 'c'],
  'union_capped_text keeps first spellings in order, drops blanks and case-insensitive repeats, and caps');
delete from public.entries where id = (select id from _e where user_id = 'a7850000-0000-0000-0000-000000000002');
select is((select count(*)::int from public.part_suggestion_run_entries where run_id = 'b7850000-0000-0000-0000-0000000000b1'), 0,
  'deleting an entry removes its ledger row');

select * from finish();
rollback;
