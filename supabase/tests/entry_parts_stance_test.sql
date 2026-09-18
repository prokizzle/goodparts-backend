-- GOO-377 — entry_parts.stance: the five labels or nothing, per appearance. Run with:
-- supabase test db
--
-- The CHECK is the BACKSTOP, not the enforcement. `coerceStance` in
-- worker/src/stages/types.ts is what every write actually passes through, and it maps
-- anything unrecognised to null before the database ever sees it. What this file pins is the
-- case coerceStance cannot cover: `authenticated` holds INSERT and UPDATE on entry_parts
-- directly (init_schema grants it, RLS scopes it to the owner's rows), so a client can write
-- this column without going near the worker. The constraint is the only thing standing there.
--
-- It also pins the two decisions that are easy to undo by accident:
--   * nullable, no default — an absent stance is data we do not have, and a default would
--     turn every un-shown moment into a claim about the user's inner life;
--   * no rollup — stance lives on the appearance and nowhere else. No column on public.parts,
--     no score, no streak, no average. That is asserted here rather than merely written down.
begin;
select plan(20);

-- ---------------------------------------------------------------------------
-- Shape
-- ---------------------------------------------------------------------------
select has_column('public', 'entry_parts', 'stance',
  'entry_parts records how the user was meeting this part in this entry');

select col_is_null('public', 'entry_parts', 'stance',
  'nullable — every row written before this column existed is null and stays null');

select col_hasnt_default('public', 'entry_parts', 'stance',
  'and no default: a default would back-fill a guess onto every silent appearance');

-- The hard constraint from the ticket, made checkable. A "current stance" or "stance score"
-- on the part is the obvious next edit and the one the decision rules out — stance is a fact
-- about one moment, and rolling it up is what turns a label back into a number.
select hasnt_column('public', 'parts', 'stance',
  'parts carries no stance — it is per-appearance only, with no rollup, score or average');

-- Named for the table and the column it closes, like entries_subject_kind_known
-- (20260808000002_entry_subject_reference.sql), which is the constraint this one copies.
select is(
  (select count(*)::int from pg_constraint
    where conrelid = 'public.entry_parts'::regclass and conname = 'entry_parts_stance_known'),
  1,
  'the closed-list constraint exists under the name the convention gives it'
);

-- ---------------------------------------------------------------------------
-- Seed
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now());

insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'The Critic', 'the critic', 'MANAGER');

insert into public.entries (id, user_id, status, transcript)
values ('dd000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'enriched', 'a hard evening');

-- ---------------------------------------------------------------------------
-- The five are accepted — one assertion each, so a failure names the label that broke
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.entry_parts (id, entry_id, part_id, user_id, name, stance)
     values ('ee000000-0000-0000-0000-000000000001', 'dd000000-0000-0000-0000-000000000001',
             'aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
             'The Critic', 'blended') $$,
  'blended — speaking AS the part, no separation');

select lives_ok(
  $$ insert into public.entry_parts (id, entry_id, part_id, user_id, name, stance)
     values ('ee000000-0000-0000-0000-000000000002', 'dd000000-0000-0000-0000-000000000001',
             'aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
             'The Critic', 'critical') $$,
  'critical — at war with it');

select lives_ok(
  $$ insert into public.entry_parts (id, entry_id, part_id, user_id, name, stance)
     values ('ee000000-0000-0000-0000-000000000003', 'dd000000-0000-0000-0000-000000000001',
             'aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
             'The Critic', 'observing') $$,
  'observing — aware of it as a part, neutral separation');

select lives_ok(
  $$ insert into public.entry_parts (id, entry_id, part_id, user_id, name, stance)
     values ('ee000000-0000-0000-0000-000000000004', 'dd000000-0000-0000-0000-000000000001',
             'aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
             'The Critic', 'curious') $$,
  'curious — asking what it wants');

select lives_ok(
  $$ insert into public.entry_parts (id, entry_id, part_id, user_id, name, stance)
     values ('ee000000-0000-0000-0000-000000000005', 'dd000000-0000-0000-0000-000000000001',
             'aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
             'The Critic', 'compassionate') $$,
  'compassionate — warm toward its protective intent');

-- The sixth accepted case, and the common one: the entry did not show a stance, so the
-- worker omitted it. This is the path every historical row is already on.
select lives_ok(
  $$ insert into public.entry_parts (id, entry_id, part_id, user_id, name)
     values ('ee000000-0000-0000-0000-000000000006', 'dd000000-0000-0000-0000-000000000001',
             'aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
             'The Critic') $$,
  'an appearance with no stance is admitted — absence is the honest default');

-- Spelled out character for character rather than counted, because the five strings are the
-- contract with the worker's VALID_STANCES and the client's rendering. A silent respelling
-- (title case, a plural, a synonym) is exactly the drift this asserts against.
select results_eq(
  $$ select stance from public.entry_parts
      where stance is not null and entry_id = 'dd000000-0000-0000-0000-000000000001'
      order by stance $$,
  $$ values ('blended'), ('compassionate'), ('critical'), ('curious'), ('observing') $$,
  'all five store verbatim — lower case, exactly as the worker spells them');

select is(
  (select stance from public.entry_parts where id = 'ee000000-0000-0000-0000-000000000006'),
  null,
  'and the omitted one reads back as null, not as a stance nobody claimed'
);

-- ---------------------------------------------------------------------------
-- Everything else is refused
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.entry_parts (entry_id, part_id, user_id, name, stance)
     values ('dd000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000001',
             '11111111-1111-1111-1111-111111111111', 'The Critic', 'detached') $$,
  '23514', null,
  'a plausible sixth stance is still refused — the list is closed, not a suggestion');

select throws_ok(
  $$ insert into public.entry_parts (entry_id, part_id, user_id, name, stance)
     values ('dd000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000001',
             '11111111-1111-1111-1111-111111111111', 'The Critic', 'Curious') $$,
  '23514', null,
  'the constraint is case-SENSITIVE — coerceStance lower-cases before writing, and this is '
  'what fires if it ever stops');

select throws_ok(
  $$ insert into public.entry_parts (entry_id, part_id, user_id, name, stance)
     values ('dd000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000001',
             '11111111-1111-1111-1111-111111111111', 'The Critic', '') $$,
  '23514', null,
  'the empty string is not a stance — an absent one must be null, which reads as absent');

-- ---------------------------------------------------------------------------
-- The comment carries the reason, so psql and a schema browser reach it
-- ---------------------------------------------------------------------------
select ok(
  col_description('public.entry_parts'::regclass,
    (select attnum from pg_attribute
      where attrelid = 'public.entry_parts'::regclass and attname = 'stance')) is not null,
  'the column carries a comment rather than only a constraint'
);

-- Stated separately because this is the one that carries the mitigation. The vocabulary
-- lives at four sites across a process and a network boundary; the comment is how a reader
-- who finds one of them finds the one that decides.
select matches(
  col_description('public.entry_parts'::regclass,
    (select attnum from pg_attribute
      where attrelid = 'public.entry_parts'::regclass and attname = 'stance')),
  'coerceStance',
  'and it names the worker function that actually enforces the vocabulary'
);

-- ---------------------------------------------------------------------------
-- The client no longer writes this table at all (GOO-656). This section used to assert
-- that the CHECK held against a direct client INSERT, on the premise that the client held
-- INSERT here. It did -- by Supabase's default grant, not by design: no client has
-- written entry_parts in any commit, and the worker writes it as postgres. With the grant
-- gone the constraint still backstops the worker (asserted above); the client is stopped
-- one layer earlier, at the privilege, before any constraint is consulted.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select throws_ok(
  $$ insert into public.entry_parts (entry_id, part_id, user_id, name, stance)
     values ('dd000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000001',
             '11111111-1111-1111-1111-111111111111', 'The Critic', 'thriving') $$,
  '42501', null,
  'a client cannot write entry_parts directly, invalid stance or not');

select throws_ok(
  $$ insert into public.entry_parts (entry_id, part_id, user_id, name, stance)
     values ('dd000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000001',
             '11111111-1111-1111-1111-111111111111', 'The Critic', 'observing') $$,
  '42501', null,
  'and not with a valid one either -- the privilege refuses before the constraint is asked');

select * from finish();
rollback;
