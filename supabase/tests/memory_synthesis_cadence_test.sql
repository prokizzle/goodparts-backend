-- GOO-1006: memory.synthesized_at and memory.synthesized_take_count (pgTAP).
-- Run with: supabase test db
--
-- The synthesize stage (worker/src/stages/synthesize-memory.ts) runs on a cadence: it reads these
-- two columns before its model call and writes them in the same transaction as the insights. A
-- null synthesized_at means the account has never had a cadence-era run and is due at once, so
-- the migration adds both columns nullable with no default and no backfill.
--
-- Under test: (1) both columns exist with their types, nullable and without defaults; (2) a row
-- that existed before reads null in both; (3) the take count cannot go negative, and null and 0
-- are accepted; (4) clients gain nothing: authenticated still reads memory but cannot insert or
-- update either column, anon cannot read it, and an owner's read sees the new columns; (5) the
-- catalog comment states the stage's "new takes" definition (insight-gate.ts newTakesSince): the
-- larger of N minus the stored count and the enriched takes created after synthesized_at.

begin;
select plan(20);

-- Synthetic users only.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('c1000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'carol@test.dev', now(), now());

-- A memory row as the pre-cadence worker wrote it: no cadence columns named.
insert into public.memory (user_id, summary, key_insights)
values ('c1000000-0000-0000-0000-000000000001', 'synthetic summary', array['synthetic title']);

-- (1) Shape.
select has_column('public', 'memory', 'synthesized_at', 'memory carries synthesized_at');
select col_type_is('public', 'memory', 'synthesized_at', 'timestamp with time zone',
  'synthesized_at is timestamptz');
select col_is_null('public', 'memory', 'synthesized_at', 'synthesized_at is nullable');
select col_hasnt_default('public', 'memory', 'synthesized_at',
  'synthesized_at has no default: null means never synthesized on the cadence');
select has_column('public', 'memory', 'synthesized_take_count', 'memory carries synthesized_take_count');
select col_type_is('public', 'memory', 'synthesized_take_count', 'integer',
  'synthesized_take_count is integer');
select col_is_null('public', 'memory', 'synthesized_take_count', 'synthesized_take_count is nullable');
select col_hasnt_default('public', 'memory', 'synthesized_take_count',
  'synthesized_take_count has no default');

-- (2) An existing row reads null: the stage's first-run override, no backfill.
select is(
  (select row(synthesized_at, synthesized_take_count)::text from public.memory
    where user_id = 'c1000000-0000-0000-0000-000000000001'),
  row(null::timestamptz, null::integer)::text,
  'a row written before the columns existed reads null in both');

-- (3) The check.
select throws_ok(
  $$update public.memory set synthesized_take_count = -1
     where user_id = 'c1000000-0000-0000-0000-000000000001'$$,
  '23514', null,
  'a negative synthesized_take_count is rejected');
select lives_ok(
  $$update public.memory set synthesized_at = now(), synthesized_take_count = 0
     where user_id = 'c1000000-0000-0000-0000-000000000001'$$,
  'a take count of 0 is accepted');
select lives_ok(
  $$update public.memory set synthesized_at = null, synthesized_take_count = null
     where user_id = 'c1000000-0000-0000-0000-000000000001'$$,
  'both columns can return to null');

-- (4) Client roles gain nothing.
select ok(
  has_table_privilege('authenticated', 'public.memory', 'SELECT'),
  'authenticated still reads memory');
select ok(
  not has_column_privilege('authenticated', 'public.memory', 'synthesized_at', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.memory', 'synthesized_take_count', 'UPDATE'),
  'authenticated cannot update the cadence columns (a client cannot reset its own cadence)');
select ok(
  not has_column_privilege('authenticated', 'public.memory', 'synthesized_at', 'INSERT')
  and not has_column_privilege('authenticated', 'public.memory', 'synthesized_take_count', 'INSERT'),
  'authenticated cannot insert the cadence columns');
select ok(
  not has_table_privilege('anon', 'public.memory', 'SELECT'),
  'anon cannot read memory');

set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub":"c1000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
select is(
  (select count(*)::int from public.memory where synthesized_at is null),
  1,
  'the owner reads their own row, cadence columns included');
reset role;

-- (5) The catalog documents the code's definition, not the deletion-blind N - count alone.
select ok(
  col_description('public.memory'::regclass,
    (select attnum from pg_attribute where attrelid = 'public.memory'::regclass
       and attname = 'synthesized_take_count'))
    like '%enriched takes created after synthesized_at%',
  'synthesized_take_count comment names the created-after-synthesized_at bound');
select ok(
  col_description('public.memory'::regclass,
    (select attnum from pg_attribute where attrelid = 'public.memory'::regclass
       and attname = 'synthesized_take_count'))
    not like '%new takes = N - this.%',
  'synthesized_take_count comment drops the stale N - this definition');
select ok(
  col_description('public.memory'::regclass,
    (select attnum from pg_attribute where attrelid = 'public.memory'::regclass
       and attname = 'synthesized_at'))
    like '%read its stats, before the model call%',
  'synthesized_at comment names the run''s stats-read instant, not its write time');

select * from finish();
rollback;
