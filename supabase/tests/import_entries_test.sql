-- Day-Zero import (GOO-620 PR 1, decision 017; migrations 20260926000002 and 20260926000004):
-- the provenance columns and their defaults, entry_imports' closed surface, and import_entries --
-- trial exemption, its own cap, replay, all-or-nothing validation, chat-export stripping and the
-- house gates.
--
-- It is called here as postgres, its owner, with request.jwt.claims set: auth.uid() and
-- auth.jwt() read that setting whatever the role, so these checks do not depend on the grant.
-- PR 3 (20260926000012) granted it to authenticated; the client-role path, the staggered enqueue
-- and seed_prompts' take-only check are in import_entries_open_to_clients_test.sql. The one call
-- made as `anon` proves that role still holds no grant.
--
-- Users: 01 alice (anonymous, the happy path), 02 bob (trial exhausted), 03 carol (withdraws),
-- 04 dave (validation target, never admits), 05 erin (daily quota spent, 50-entry import),
-- 06 gina (chat export), 07 hank (gates), 08 ivy (the per-entry and per-import character caps,
-- exactly at the boundary), 09 jude (the five-minute clock-skew allowance, from both sides).
begin;
select plan(92);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a6200000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon620@test.dev', now(), now(), true),
  ('a6200000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'carol620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dave620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'erin620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'gina620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'hank620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ivy620@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'jude620@test.dev', now(), now(), false);

-- bob has spent the five-entry trial on an expired subscription; erin has spent today's 50 takes.
insert into public.profiles (user_id, trial_entries_used, subscription_status)
values ('a6200000-0000-0000-0000-000000000002', 5, 'expired');
insert into public.rate_limits (user_id, bucket, count, day_key)
values ('a6200000-0000-0000-0000-000000000005', 'entries', 50, current_date);

-- The worker's chargeTrialOnce (worker/src/db.ts), statement for statement: stamp the entry if it
-- was never counted, and only then spend one trial entry on its owner. An import entry must come
-- back false, because import_entries stamped it at admission.
create function pg_temp.charge_trial_once(p_entry_id uuid) returns boolean
language plpgsql as $fn$
declare
  v_owner uuid;
begin
  update public.entries
     set trial_counted_at = now()
   where id = p_entry_id and trial_counted_at is null
  returning user_id into v_owner;
  if v_owner is null then
    return false;
  end if;
  update public.profiles
     set trial_entries_used = trial_entries_used + 1, updated_at = now()
   where user_id = v_owner;
  if not found then
    raise exception 'trial charge found no profile row for the entry owner';
  end if;
  return true;
end;
$fn$;

-- ---------------------------------------------------------------------------------------------
-- Schema: the provenance columns, and entry_imports' closed surface.
-- ---------------------------------------------------------------------------------------------
select has_column('public', 'entries', 'occurred_at', 'entries carries occurred_at');
select col_type_is('public', 'entries', 'occurred_at', 'timestamp with time zone',
  'occurred_at is a timestamptz');
select col_is_null('public', 'entries', 'occurred_at',
  'occurred_at is nullable: a take and an undated import have none');
select col_not_null('public', 'entries', 'source', 'entries.source is not null');
select col_default_is('public', 'entries', 'source', 'take',
  'entries.source defaults to take, so submit_entry and submit_audio_entry need no change');
select has_column('public', 'entries', 'import_id', 'entries carries import_id');
select fk_ok('public', 'entries', 'import_id', 'public', 'entry_imports', 'id',
  'entries.import_id references entry_imports');

select ok(
  (select relrowsecurity from pg_class where oid = 'public.entry_imports'::regclass),
  'entry_imports has row level security on');
select is_empty(
  $$ select r.role || ' ' || v.verb
       from (values ('anon'), ('authenticated')) r(role)
      cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'),
                         ('REFERENCES'), ('TRIGGER'), ('MAINTAIN')) v(verb)
      where has_table_privilege(r.role, 'public.entry_imports', v.verb) $$,
  'no client role holds any privilege on entry_imports: it is reachable only through the RPC');
select is_empty(
  $$ select policyname::text from pg_policies
      where schemaname = 'public' and tablename = 'entry_imports' $$,
  'and it carries no policy a client could match');

-- PR 3 (20260926000012) granted import_entries to authenticated once PR 2's worker revision (the
-- import lane) was serving. An anonymous session runs as authenticated; the anon role is a
-- request with no user session.
select ok(
  has_function_privilege('authenticated', 'public.import_entries(text,jsonb,text)', 'execute')
  and not has_function_privilege('anon', 'public.import_entries(text,jsonb,text)', 'execute'),
  'authenticated can execute import_entries and anon cannot');
select ok(
  not has_function_privilege('authenticated', 'public.parse_import_entry(text,jsonb,integer)', 'execute')
  and not has_function_privilege('anon', 'public.parse_import_entry(text,jsonb,integer)', 'execute'),
  'no client role can execute the parse_import_entry helper');

set local role anon;
set local "request.jwt.claims" = '{"role":"anon"}';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'k-denied') $$,
  '42501', null,
  'a request with no session (the anon role) is refused by the missing grant');
reset role;

-- ---------------------------------------------------------------------------------------------
-- The source default and the three constraints (NOT VALID, but enforced on every new row).
-- ---------------------------------------------------------------------------------------------
insert into public.entries (id, user_id, transcript, status)
values ('e6200000-0000-0000-0000-000000000070', 'a6200000-0000-0000-0000-000000000007',
        'a row that names no provenance at all', 'enriched');
select is(
  (select source || '|' || coalesce(import_id::text, 'null') || '|' || coalesce(occurred_at::text, 'null')
     from public.entries where id = 'e6200000-0000-0000-0000-000000000070'),
  'take|null|null',
  'an insert that names no source reads back as a take with no batch and no occurred_at');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000007","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('hank takes an ordinary entry through submit_entry') $$,
  'submit_entry still admits a take');
reset role;
select is(
  (select source from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000007'
      and transcript = 'hank takes an ordinary entry through submit_entry'),
  'take', 'and that take reads source = take');

select throws_ok(
  $$ insert into public.entries (user_id, transcript, source)
     values ('a6200000-0000-0000-0000-000000000007', 'x', 'other') $$,
  '23514', null, 'source outside take/import is refused');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, source)
     values ('a6200000-0000-0000-0000-000000000007', 'x', 'import') $$,
  '23514', null, 'an import without a batch is refused');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, source, import_id)
     values ('a6200000-0000-0000-0000-000000000007', 'x', 'take', gen_random_uuid()) $$,
  '23514', null, 'a take that names a batch is refused');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, source, import_id)
     values ('a6200000-0000-0000-0000-000000000007', 'x', 'import', gen_random_uuid()) $$,
  '23503', null, 'an import naming a batch that does not exist is refused by the foreign key');
select throws_ok(
  $$ insert into public.entries (user_id, transcript, occurred_at, created_at)
     values ('a6200000-0000-0000-0000-000000000007', 'x', now() + interval '1 day', now()) $$,
  '23514', null, 'occurred_at later than created_at is refused');

-- ---------------------------------------------------------------------------------------------
-- Happy path: alice (anonymous) imports three pasted entries, one undated.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('text',
       '[{"text":"January, the first week at the new job, and I felt small","occurred_at":"2024-01-05T10:00:00Z"},
         {"text":"An undated page from an old notebook I kept for years"},
         {"text":"March two years back and I worried about everything at once","occurred_at":"2023-03-01T08:00:00Z"}]'::jsonb,
       'k1') $$,
  'alice imports three entries');

select results_eq(
  $$ select source_kind, entry_count, client_key from public.entry_imports
      where user_id = 'a6200000-0000-0000-0000-000000000001' $$,
  $$ values ('text'::text, 3, 'k1'::text) $$,
  'one batch row records the kind, the count and the client key');
select is(
  (select count(*)::int from public.entries e
     join public.entry_imports i on i.id = e.import_id
    where e.user_id = 'a6200000-0000-0000-0000-000000000001'
      and i.user_id = e.user_id and e.source = 'import' and e.status = 'received'),
  3, 'three entries are admitted as source import, on that batch, status received');
select is(
  (select count(*)::int from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000001' and source = 'import'
      and trial_counted_at is not null),
  3, 'every import entry is stamped trial_counted_at at admission');
select set_eq(
  $$ select occurred_at from public.entries
      where user_id = 'a6200000-0000-0000-0000-000000000001' and source = 'import' $$,
  $$ values ('2024-01-05 10:00:00+00'::timestamptz), ('2023-03-01 08:00:00+00'::timestamptz),
            (null::timestamptz) $$,
  'occurred_at keeps each stated date and leaves the undated entry null (LEAST would have dated it)');
select ok(
  (select count(distinct created_at) = 3 and bool_and(created_at <= now())
     from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000001' and source = 'import'),
  'each import entry gets its own created_at, none later than the admission');
select results_eq(
  $$ select left(transcript, 12) from public.entries
      where user_id = 'a6200000-0000-0000-0000-000000000001' and source = 'import'
      order by created_at $$,
  $$ values ('March two ye'), ('January, the'), ('An undated p') $$,
  'created_at ranks them by occurred_at, oldest first, undated last');
select results_eq(
  $$ select j.status, j.attempt from public.pipeline_jobs j
       join public.entries e on e.id = j.entry_id
      where e.user_id = 'a6200000-0000-0000-0000-000000000001' and e.source = 'import' $$,
  $$ values ('pending'::text, 0), ('pending'::text, 0), ('pending'::text, 0) $$,
  'each import entry has a pending pipeline job at generation 0');
select set_eq(
  $$ select (message->>'entry_id')::uuid, (message->>'generation')::int
       from pgmq.q_entry_pipeline
      where message->>'user_id' = 'a6200000-0000-0000-0000-000000000001' $$,
  $$ select id, 0 from public.entries
      where user_id = 'a6200000-0000-0000-0000-000000000001' and source = 'import' $$,
  'each import entry is on entry_pipeline in submit_entry''s shape, generation 0');
select is_empty(
  $$ select 1 from public.rate_limits
      where user_id = 'a6200000-0000-0000-0000-000000000001' and bucket = 'entries' $$,
  'an import never touches the entries rate-limit bucket');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a6200000-0000-0000-0000-000000000001'),
  0, 'the profiles row exists (chargeTrialOnce''s invariant) and no trial entry is spent');

-- ---------------------------------------------------------------------------------------------
-- The trial exemption, through the worker's own charge.
-- ---------------------------------------------------------------------------------------------
-- Materialized first, so the charge runs on exactly these three rows and nothing else.
select is(
  (with ids as materialized (
     select id from public.entries
      where user_id = 'a6200000-0000-0000-0000-000000000001' and source = 'import')
   select count(*) filter (where pg_temp.charge_trial_once(id))::int from ids),
  0, 'chargeTrialOnce charges none of the import entries');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a6200000-0000-0000-0000-000000000001'),
  0, 'so trial_entries_used is still 0 after the import lane completes');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('the first real take after importing my notebook') $$,
  'alice''s first take after the import is admitted');
reset role;
select is(
  (select source || '|' || coalesce(trial_counted_at::text, 'null') from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000001'
      and transcript = 'the first real take after importing my notebook'),
  'take|null', 'that take is a take, not yet counted against the trial');
select is(
  (select pg_temp.charge_trial_once(id) from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000001'
      and transcript = 'the first real take after importing my notebook'),
  true, 'and chargeTrialOnce does charge it');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a6200000-0000-0000-0000-000000000001'),
  1, 'so the first real take is trial entry 1');

-- ---------------------------------------------------------------------------------------------
-- Replay and the one-import cap.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000001","role":"authenticated"}';
select is(
  public.import_entries('file', '[{"text":"a different payload sent under the same key"}]'::jsonb, 'k1'),
  (select id from public.entry_imports where user_id = 'a6200000-0000-0000-0000-000000000001'),
  'a retry with the same client key returns the same batch');
select results_eq(
  $$ select (select count(*)::int from public.entry_imports
               where user_id = 'a6200000-0000-0000-0000-000000000001'),
            (select count(*)::int from public.entries
               where user_id = 'a6200000-0000-0000-0000-000000000001' and source = 'import'),
            (select count(*)::int from pgmq.q_entry_pipeline q
               join public.entries e on e.id = (q.message->>'entry_id')::uuid
              where e.user_id = 'a6200000-0000-0000-0000-000000000001' and e.source = 'import') $$,
  $$ values (1, 3, 3) $$,
  'and admits nothing: still one batch, three import entries, three messages');
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"a second import is not allowed here"}]'::jsonb, 'k2') $$,
  'P0001', 'import_limit_reached',
  'a second import under a new key is refused: one import per account');

-- ---------------------------------------------------------------------------------------------
-- Independent of the trial and of the daily quota.
-- ---------------------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000002","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('bob tries one more take after his trial') $$,
  'P0001', 'trial_exhausted', 'bob''s trial really is spent: a take is refused');
reset role;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('file',
       '[{"text":"a dated page written in the evening on the west coast","occurred_at":"2024-06-01T09:30:00-07:00"}]'::jsonb,
       'kb') $$,
  'a trial-exhausted account may still import once');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a6200000-0000-0000-0000-000000000002'),
  5, 'and the import leaves the trial count where it was');
select is(
  (select occurred_at from public.entries where user_id = 'a6200000-0000-0000-0000-000000000002' and source = 'import'),
  '2024-06-01 16:30:00+00'::timestamptz, 'an explicit offset is honoured, not read as UTC');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000005","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('erin tries one more take today') $$,
  'P0001', 'daily_quota_exceeded', 'erin''s daily quota really is spent: a take is refused');
reset role;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000005","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('text',
       (select jsonb_agg(jsonb_build_object('text', 'imported entry number ' || g || ' from my old journal'))
          from generate_series(1, 50) g),
       'ke') $$,
  'an import of exactly 50 entries is admitted, on a spent daily quota');
select results_eq(
  $$ select (select count(*)::int from public.entries
               where user_id = 'a6200000-0000-0000-0000-000000000005' and source = 'import'),
            (select count from public.rate_limits
               where user_id = 'a6200000-0000-0000-0000-000000000005' and bucket = 'entries') $$,
  $$ values (50, 50) $$,
  'all 50 are admitted and the daily counter is untouched');
select is(
  (select count(distinct date_trunc('milliseconds', created_at))::int from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000005'),
  50, 'the 50 created_at values stay distinct at millisecond precision, as JavaScript reads them');
select is(
  (select count(*)::int from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000005'
      and created_at < (select created_at from public.entries
                         where user_id = 'a6200000-0000-0000-0000-000000000005'
                         order by created_at desc offset 19 limit 1)),
  30, 'an old bundle''s strict .lt(created_at) cursor after page one still finds the other 30');

-- ---------------------------------------------------------------------------------------------
-- The character caps, exactly at the boundary: 20,000 per entry and 200,000 per import.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000008","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('text',
       (select jsonb_agg(jsonb_build_object('text', repeat('word ', 3999) || 'words'))
          from generate_series(1, 10)),
       'ki') $$,
  'ten entries of exactly 20,000 characters, 200,000 in all, are admitted');
select results_eq(
  $$ select count(*)::int, sum(char_length(transcript))::int, max(char_length(transcript))
       from public.entries where user_id = 'a6200000-0000-0000-0000-000000000008' $$,
  $$ values (10, 200000, 20000) $$,
  'and stored whole');

-- ---------------------------------------------------------------------------------------------
-- The clock-skew allowance, from both sides: jude. A device clock up to five minutes fast is
-- tolerated, and the stored date is clamped to the entry's admission, because entries refuses an
-- occurred_at later than created_at. Explicit-UTC strings, so the offset is not in question.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000009","role":"authenticated"}';
select throws_ok(
  $$ select public.import_entries('text',
       jsonb_build_array(jsonb_build_object('text', 'one two three four five six'),
                         jsonb_build_object('text', 'one two three four five six',
                           'occurred_at', to_char((now() + interval '6 minutes') at time zone 'UTC',
                                                  'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), 'kj') $$,
  '22023', 'invalid_import_occurred_at',
  'an occurred_at six minutes ahead is past the five-minute skew allowance and refused');
select lives_ok(
  $$ select public.import_entries('text',
       jsonb_build_array(jsonb_build_object('text', 'written just now on a phone whose clock runs fast',
                           'occurred_at', to_char((now() + interval '2 minutes') at time zone 'UTC',
                                                  'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), 'kj') $$,
  'an occurred_at two minutes ahead (a fast device clock) is admitted');
select is(
  (select count(*)::int from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000009' and source = 'import'
      and occurred_at = created_at),
  1, 'and its occurred_at is clamped to its created_at, never stored ahead of the admission');

-- ---------------------------------------------------------------------------------------------
-- Validation: dave. Every bad payload leads with a valid entry, and nothing is ever written.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000004","role":"authenticated"}';
select throws_ok(
  $$ select public.import_entries('text',
       (select jsonb_agg(jsonb_build_object('text', 'entry number ' || g || ' has enough words'))
          from generate_series(1, 51) g),
       'kd') $$,
  '22023', 'import_too_many_entries', 'more than 50 entries is refused');
select throws_ok(
  $$ select public.import_entries('text', '[]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_entries', 'an empty array is refused');
select throws_ok(
  $$ select public.import_entries('text', '{}'::jsonb, 'kd') $$,
  '22023', 'invalid_import_entries', 'an object instead of an array is refused');
select throws_ok(
  $$ select public.import_entries('pdf', '[{"text":"one two three four five six"}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_kind', 'an unknown source kind is refused');
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, '  ') $$,
  '22023', 'invalid_import_client_key', 'a blank client key is refused');
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"four words only here"}]'::jsonb, 'kd') $$,
  '22023', 'import_entry_too_short', 'an entry under five words is refused');
select throws_ok(
  $$ select public.import_entries('text',
       jsonb_build_array(jsonb_build_object('text', 'one two three four five six'),
                         jsonb_build_object('text', repeat('word ', 4001))), 'kd') $$,
  '22001', 'import_entry_too_long', 'an entry over 20,000 characters is refused');
select throws_ok(
  $$ select public.import_entries('text',
       jsonb_build_array(jsonb_build_object('text', 'one two three four five six'),
                         jsonb_build_object('text', 'one two three four five six',
                           'occurred_at', to_char((now() + interval '1 day') at time zone 'UTC',
                                                  'YYYY-MM-DD"T"HH24:MI:SS"Z"'))), 'kd') $$,
  '22023', 'invalid_import_occurred_at', 'an occurred_at in the future is refused');
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"one two three four five six","occurred_at":"yesterday"}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_occurred_at', 'a relative word like yesterday is refused');
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"one two three four five six","occurred_at":"1970-01-20T00:00:00Z"}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_occurred_at', 'a date before 2000 (epoch seconds read as ms) is refused');
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"one two three four five six","occurred_at":123}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_occurred_at', 'a numeric occurred_at is refused');
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"one two three four five six","occurred_at":"2024-01-05"}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_occurred_at', 'a date without a time and offset is refused');
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"one two three four five six","occurred_at":"2024-01-05T10:00:00"}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_occurred_at', 'a timestamp without an offset is refused, not read as UTC');
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"one two three four five six","occurred_at":"2024-02-30T00:00:00Z"}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_occurred_at', 'an impossible calendar date is refused');
-- The second entry's text is valid, so only the key allowlist can refuse it: a misspelled
-- occured_at would otherwise be ignored and the entry silently stored undated.
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one two three four five six"},{"text":"one two three four five six","occured_at":"2024-01-05T10:00:00Z"}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_entry',
  'a text entry with a key outside text and occurred_at (a misspelled occured_at) is refused');
select throws_ok(
  $$ select public.import_entries('text',
       (select jsonb_agg(jsonb_build_object('text', repeat('word ', 3800))) from generate_series(1, 11)),
       'kd') $$,
  '22001', 'import_too_large', 'an import over 200,000 characters in all is refused');
select throws_ok(
  $$ select public.import_entries('chatgpt',
       '[{"turns":[{"role":"user","text":"one two three four five six"}]},
         {"text":"the assistant said it all and this bypasses the stripping","turns":[]}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_entry', 'a chatgpt entry with a text key is refused, so stripping cannot be bypassed');
select throws_ok(
  $$ select public.import_entries('chatgpt',
       '[{"turns":[{"role":"user","text":"one two three four five six"}]},
         {"turns":[{"text":"a turn that does not say whose words these are"}]}]'::jsonb, 'kd') $$,
  '22023', 'invalid_import_entry', 'a chat turn without a role is refused (it could be the assistant''s)');
select throws_ok(
  $$ select public.import_entries('chatgpt',
       '[{"turns":[{"role":"user","text":"one two three four five six"}]},
         {"turns":[{"role":"assistant","text":"your inner critic is a protector part trying to help"}]}]'::jsonb, 'kd') $$,
  '22023', 'import_entry_empty', 'a conversation with only assistant turns is empty after stripping');
select throws_ok(
  $$ select public.import_entries('chatgpt',
       '[{"turns":[{"role":"user","text":"one two three four five six"}]},
         {"turns":[{"role":"User","text":"a role in the wrong case is not the user role"}]}]'::jsonb, 'kd') $$,
  '22023', 'import_entry_empty', 'role User in the wrong case is dropped, not kept');

create temporary table _import_detail (detail text) on commit drop;
do $do$
declare
  v_detail text;
begin
  perform public.import_entries('text',
    '[{"text":"one two three four five six"},{"text":"four words only here"}]'::jsonb, 'kd');
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  insert into _import_detail values (v_detail);
end;
$do$;
select is((select detail from _import_detail), 'entry 1',
  'an entry-level refusal names the zero-based entry in DETAIL, for the review step');

select results_eq(
  $$ select (select count(*)::int from public.entry_imports where user_id = 'a6200000-0000-0000-0000-000000000004'),
            (select count(*)::int from public.entries where user_id = 'a6200000-0000-0000-0000-000000000004') $$,
  $$ values (0, 0) $$,
  'all or nothing: none of the refused imports wrote a batch or an entry');

-- ---------------------------------------------------------------------------------------------
-- Chat-export stripping: gina. Only turns with role exactly 'user' reach the analyzer.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000006","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('chatgpt',
       '[{"occurred_at":"2025-02-10T21:15:00+01:00","turns":[
           {"role":"user","text":"  I keep replaying the meeting where I froze up  "},
           {"role":"assistant","text":"That sounds like a Protector part guarding an Exile. Your inner Critic may be involved."},
           {"role":"system","text":"You are ChatGPT, a large language model."},
           {"role":"user","text":"Maybe the part of me that froze is scared of being judged"},
           {"role":"tool","text":"search results: ten articles about freezing in meetings"}]},
         {"turns":[{"role":"user","text":"Today I walked by the river and felt calm for once"}]}]'::jsonb,
       'kg') $$,
  'gina imports two conversations');
select is(
  -- The dated conversation ranks first by created_at.
  (select transcript from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000000006' order by created_at limit 1),
  'I keep replaying the meeting where I froze up' || E'\n\n'
    || 'Maybe the part of me that froze is scared of being judged',
  'a conversation keeps exactly the user''s own turns, trimmed, in order');
select is_empty(
  $$ select 1 from public.entries
      where user_id = 'a6200000-0000-0000-0000-000000000006'
        and transcript ~ '(Protector|Critic|Exile|ChatGPT|search results)' $$,
  'no assistant, system or tool text reaches the stored transcript');
select results_eq(
  $$ select source_kind, entry_count from public.entry_imports
      where user_id = 'a6200000-0000-0000-0000-000000000006' $$,
  $$ values ('chatgpt'::text, 2) $$,
  'the batch records a chatgpt import of two conversations');

-- ---------------------------------------------------------------------------------------------
-- The house gates.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'kh') $$,
  '28000', 'not_authenticated', 'no session is refused');

-- GOO-937: the connector token needs a live OAuth session; with none, refuse_dead_connector()
-- refuses it first, before the connector refusal this assertion is about.
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
values ('0a937c00-0000-0000-0000-000000000003', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect', 'authorization_code,refresh_token', 'ChatGPT', 'public', 'none') on conflict (id) do nothing;
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a937500-0000-0000-0000-000000000003', 'a6200000-0000-0000-0000-000000000007', now(), now(), '0a937c00-0000-0000-0000-000000000003', null) on conflict (id) do nothing;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000007","role":"authenticated","client_id":"0a937c00-0000-0000-0000-000000000003","session_id":"0a937500-0000-0000-0000-000000000003"}';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'kh') $$,
  '42501', 'import_refused_for_connector', 'a connector token is refused until GOO-622 builds its confirm gate');

set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000007","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"a6200000-0000-0000-0000-000000000001"}';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'kh') $$,
  '28000', 'session_mismatch', 'a call that arrives under a different account than the client minted the key for is refused');
set local request.headers = '{}';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok($$ select public.withdraw_account_processing('collection') $$,
  'carol withdraws consent to collection');
reset role;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000003","role":"authenticated"}';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'kc') $$,
  'P0001', 'processing_withdrawn', 'a withdrawn account cannot import');

set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-0000000000ff","role":"authenticated"}';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'kx') $$,
  '28000', 'account_claimed', 'a session whose account was claimed away is refused');

select is(
  (select count(*)::int from public.entry_imports
    where user_id in ('a6200000-0000-0000-0000-000000000003', 'a6200000-0000-0000-0000-000000000007')),
  0, 'no refused gate wrote a batch');

-- The size guard reads the raw payload before any entry is parsed, so stripped assistant turns
-- count toward it (header, Limits): six words of the user's own text still fail the import when
-- the assistant's replies push the payload past 4,000,000 bytes.
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000000007","role":"authenticated"}';
select throws_ok(
  $$ select public.import_entries('chatgpt',
       jsonb_build_array(jsonb_build_object('turns', jsonb_build_array(
         jsonb_build_object('role', 'user', 'text', 'one two three four five six'),
         jsonb_build_object('role', 'assistant', 'text', repeat('a', 4000000))))),
       'k-hank-oversize') $$,
  '22001', 'import_payload_too_large',
  'a payload over 4,000,000 bytes is refused before parsing, stripped assistant turns included');

-- The account lock is what makes the gates and the cap race-free: it serialises an import against
-- claim_anonymous_data (GOO-594), against a withdrawal committing mid-call, and against a second
-- import under another key. One session in one transaction cannot exercise those interleavings,
-- so assert the source, comments stripped, as claim_carries_quota_test does. Each anchor must be
-- found after the lock; an anchor that stops matching fails the assertion rather than passing it.
create temporary table _import_src on commit drop as
select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g') as src
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 -- GOO-1121: import_entries' body is import_entries_sealed; the twin only delegates.
 where n.nspname = 'public' and p.proname = 'import_entries_sealed';
select ok(
  (select position('lock_account_for_write' in src) > 0
      and position('has_withdrawn_processing' in src) > position('lock_account_for_write' in src)
     from _import_src),
  'import_entries takes the account lock before it reads the withdrawal');
select ok(
  (select position('lock_account_for_write' in src) > 0
      and regexp_instr(src, 'from\s+public\.entry_imports\s+where\s+user_id\s*=\s*v_uid\s+and\s+client_key\s*=\s*v_key')
          > position('lock_account_for_write' in src)
     from _import_src),
  'and before the client-key replay lookup');
select ok(
  (select position('lock_account_for_write' in src) > 0
      and regexp_instr(src, 'exists\s*\(\s*select\s+1\s+from\s+public\.entry_imports\s+where\s+user_id\s*=\s*v_uid\s*\)')
          > position('lock_account_for_write' in src)
     from _import_src),
  'and before the one-import cap check, so two imports under different keys cannot both pass it');

select * from finish();
rollback;
