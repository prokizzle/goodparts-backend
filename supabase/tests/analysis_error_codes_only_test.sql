-- entries.analysis_error is codes plus fixed copy, never free text (GOO-1039 PR B, decision 031
-- item 4). The app renders analysis_error to the person who recorded the entry word for word, so
-- two CHECKs now hold every writer to a closed code (analysis_error_code) and that code's copy
-- from backend/supabase/manifests/analysis-error-codes.json (analysis_error), or to neither.
--
-- private.analysis_error_copy is the copy table the CHECKs read, restated from the manifest in
-- SQL; backend/scripts/analysis-error-codes.test.mjs holds its newest definition to the manifest.
-- private.analysis_error_legacy_code is the backfill's mapping from what a row held before the
-- codes existed. Both are kept from client roles. A CHECK's function is executed as the role
-- doing the write, so service_role, which holds UPDATE on entries, keeps EXECUTE on the copy
-- function: without it every service_role update of any entries column would fail with 42501.
--
-- The three SQL sweeps that write a pair are exercised against the constraints by their own
-- suites (reconcile_stuck_transcriptions_test.sql, recovery_sweeps_cap_attempts_test.sql);
-- reconcile_stuck_transcriptions runs once more here.
begin;
select plan(61);

-- ---------------------------------------------------------------------------
-- 1. The two functions: immutable, search_path pinned, no client EXECUTE.
-- ---------------------------------------------------------------------------
select has_function('private', 'analysis_error_copy', array['text'],
  'private.analysis_error_copy(text) exists');
select has_function('private', 'analysis_error_legacy_code', array['text', 'text'],
  'private.analysis_error_legacy_code(text, text) exists');

select results_eq(
  $$ select p.proname::text collate "default", p.provolatile::text collate "default",
            p.proparallel::text collate "default",
            array_to_string(p.proconfig, ',') collate "default",
            pg_get_userbyid(p.proowner)::text collate "default"
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private'
        and p.proname in ('analysis_error_copy', 'analysis_error_legacy_code')
      order by 1 $$,
  $$ values ('analysis_error_copy', 'i', 's', 'search_path=""', 'postgres'),
            ('analysis_error_legacy_code', 'i', 's', 'search_path=""', 'postgres') $$,
  'both are IMMUTABLE, PARALLEL SAFE, owned by postgres, with search_path pinned empty');

select ok(not has_function_privilege('anon', 'private.analysis_error_copy(text)', 'execute'),
  'anon cannot execute analysis_error_copy');
select ok(not has_function_privilege('authenticated', 'private.analysis_error_copy(text)', 'execute'),
  'authenticated cannot execute analysis_error_copy');
select ok(has_function_privilege('service_role', 'private.analysis_error_copy(text)', 'execute'),
  'service_role keeps EXECUTE on analysis_error_copy, which its writes to entries evaluate');
select ok(not has_function_privilege('anon', 'private.analysis_error_legacy_code(text, text)', 'execute'),
  'anon cannot execute analysis_error_legacy_code');
select ok(not has_function_privilege('authenticated', 'private.analysis_error_legacy_code(text, text)', 'execute'),
  'authenticated cannot execute analysis_error_legacy_code');
select ok(not has_function_privilege('service_role', 'private.analysis_error_legacy_code(text, text)', 'execute'),
  'service_role cannot execute analysis_error_legacy_code');

-- ---------------------------------------------------------------------------
-- 2. The copy for every manifest code, and nothing for anything else.
-- ---------------------------------------------------------------------------
select is(private.analysis_error_copy('transcription_timeout'),
  'Transcription timed out. Please try again.', 'transcription_timeout copy');
select is(private.analysis_error_copy('transcription_retries_exhausted'),
  'Transcription failed repeatedly. Please try again.', 'transcription_retries_exhausted copy');
select is(private.analysis_error_copy('pipeline_retries_exhausted'),
  'Analysis failed repeatedly. Please try again.', 'pipeline_retries_exhausted copy');
select is(private.analysis_error_copy('transcription_failed'),
  'Transcription failed. Please try again.', 'transcription_failed copy');
select is(private.analysis_error_copy('transcription_delivery_exhausted'),
  'Transcription failed repeatedly. Please try again.', 'transcription_delivery_exhausted copy');
select is(private.analysis_error_copy('pipeline_delivery_exhausted'),
  'Analysis failed repeatedly. Please try again.', 'pipeline_delivery_exhausted copy');
select is(private.analysis_error_copy('audio_missing'),
  'We couldn''t find the recording for this entry, so it couldn''t be analysed.', 'audio_missing copy');
select is(private.analysis_error_copy('transcript_missing'),
  'There was no transcript to analyse. Please try again.', 'transcript_missing copy');
select is(private.analysis_error_copy('analysis_truncated'),
  'This one was too much for the analysis to finish in one pass. Your recording is safe — try again.',
  'analysis_truncated copy');
select is(private.analysis_error_copy('analysis_failed'),
  'Analysis failed. Please try again.', 'analysis_failed copy');
select is(private.analysis_error_copy('unknown'),
  'Something went wrong while analyzing this entry.', 'unknown copy');
select is(private.analysis_error_copy('provider_error'), null, 'a code outside the manifest has no copy');
select is(private.analysis_error_copy('Transcription failed. Please try again.'), null,
  'a sentence is not a code');
select is(private.analysis_error_copy(null), null, 'null has no copy');

-- ---------------------------------------------------------------------------
-- 3. The backfill mapping from what a row held before the codes.
-- ---------------------------------------------------------------------------
select is(private.analysis_error_legacy_code('Transcription failed repeatedly. Please try again.',
  'transcription_retries_exhausted'), 'transcription_retries_exhausted', 'a manifest code is kept');
select is(private.analysis_error_legacy_code('free text', 'transcription_timeout'),
  'transcription_timeout', 'a manifest code is kept whatever the text says');
select is(private.analysis_error_legacy_code(null, 'transcription_timeout'),
  'transcription_timeout', 'a manifest code is kept when the text is missing');
select is(private.analysis_error_legacy_code('Transcription timed out. Please try again.', null),
  'transcription_timeout', 'timeout sentence');
select is(private.analysis_error_legacy_code('Transcription failed repeatedly. Please try again.', null),
  'transcription_delivery_exhausted', 'the worker''s repeated-transcription sentence, written without a code');
select is(private.analysis_error_legacy_code('Analysis failed repeatedly. Please try again.', null),
  'pipeline_retries_exhausted', 'repeated-analysis sentence');
select is(private.analysis_error_legacy_code('Pipeline failed repeatedly. Please try again.', null),
  'pipeline_delivery_exhausted', 'the worker''s old repeated-pipeline sentence');
select is(private.analysis_error_legacy_code('Transcription failed. Please try again.', null),
  'transcription_failed', 'transcription failed sentence');
select is(private.analysis_error_legacy_code('audio missing', null), 'audio_missing', 'audio missing');
select is(private.analysis_error_legacy_code('transcript missing', null), 'transcript_missing',
  'transcript missing');
select is(private.analysis_error_legacy_code(
  'This one was too much for the analysis to finish in one pass. Your recording is safe — try again.', null),
  'analysis_truncated', 'the truncation copy');
select is(private.analysis_error_legacy_code(
  'Synthetic LLM response truncated (finish_reason=length) at budget 4096', null),
  'analysis_truncated', 'the old operator truncation text');
select is(private.analysis_error_legacy_code('analyze blew up', null), 'unknown',
  'any other text is unknown');
select is(private.analysis_error_legacy_code('analyze blew up', 'provider_error'), 'unknown',
  'a code outside the manifest is not kept');
select is(private.analysis_error_legacy_code(null, 'provider_error'), 'unknown',
  'a code outside the manifest, with no text, is still an error');
select is(private.analysis_error_legacy_code(null, null), null, 'no error stays no error');

-- ---------------------------------------------------------------------------
-- 4. Both constraints exist and are validated.
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select conname::text collate "default", contype::text collate "default", convalidated
       from pg_constraint
      where conrelid = 'public.entries'::regclass
        and conname in ('entries_analysis_error_code_check', 'entries_analysis_error_copy_check')
      order by 1 $$,
  $$ values ('entries_analysis_error_code_check', 'c', true),
            ('entries_analysis_error_copy_check', 'c', true) $$,
  'both CHECKs exist on entries and are validated');

-- Each predicate pinned on its own. The pairing CHECK implies the code CHECK (a code outside the
-- manifest has no copy), so a refusal alone cannot tell the code CHECK was weakened.
select results_eq(
  $$ select conname::text collate "default", pg_get_constraintdef(oid) collate "default"
       from pg_constraint
      where conrelid = 'public.entries'::regclass
        and conname in ('entries_analysis_error_code_check', 'entries_analysis_error_copy_check')
      order by 1 $$,
  $$ values
       ('entries_analysis_error_code_check',
        'CHECK (((analysis_error_code IS NULL) OR (private.analysis_error_copy(analysis_error_code) IS NOT NULL)))'),
       ('entries_analysis_error_copy_check',
        'CHECK ((((analysis_error IS NULL) AND (analysis_error_code IS NULL)) OR ((analysis_error_code IS NOT NULL) AND COALESCE((analysis_error = private.analysis_error_copy(analysis_error_code)), false))))') $$,
  'each CHECK has exactly its predicate');

-- ---------------------------------------------------------------------------
-- 5. What a writer can and cannot put in the columns.
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('10390000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1039b@test.dev', now(), now());
insert into public.entries (id, user_id, transcript, status)
values ('10390000-0000-0000-0000-00000000e001', '10390000-0000-0000-0000-000000000001',
        'a synthetic take', 'failed');

-- Each refusal names the constraint that refused it, so a 23514 from the other CHECK (or from an
-- unrelated one) cannot pass for it. Postgres evaluates a table's CHECKs in name order, so a code
-- outside the manifest, which fails both, is refused by entries_analysis_error_code_check.

select throws_ok(
  $$ update public.entries set analysis_error = 'analyze blew up'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  '23514',
  'new row for relation "entries" violates check constraint "entries_analysis_error_copy_check"',
  'free text without a code is refused');
select throws_ok(
  $$ update public.entries set analysis_error = 'connection to db.internal refused',
                               analysis_error_code = 'analysis_failed'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  '23514',
  'new row for relation "entries" violates check constraint "entries_analysis_error_copy_check"',
  'free text beside a valid code is refused');
select throws_ok(
  $$ update public.entries set analysis_error = 'Analysis failed repeatedly. Please try again.',
                               analysis_error_code = 'analysis_failed'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  '23514',
  'new row for relation "entries" violates check constraint "entries_analysis_error_copy_check"',
  'another code''s copy is refused');
select throws_ok(
  $$ update public.entries set analysis_error_code = 'transcription_timeout'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  '23514',
  'new row for relation "entries" violates check constraint "entries_analysis_error_copy_check"',
  'a code without its copy is refused');
select throws_ok(
  $$ update public.entries set analysis_error = 'Something went wrong while analyzing this entry.',
                               analysis_error_code = 'provider_error'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  '23514',
  'new row for relation "entries" violates check constraint "entries_analysis_error_code_check"',
  'a code outside the manifest is refused');
select throws_ok(
  $$ update public.entries set analysis_error = 'Something went wrong while analyzing this entry.'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  '23514',
  'new row for relation "entries" violates check constraint "entries_analysis_error_copy_check"',
  'copy without its code is refused');

select lives_ok(
  $$ update public.entries set analysis_error = 'Analysis failed. Please try again.',
                               analysis_error_code = 'analysis_failed'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  'a code with its copy is accepted');
select lives_ok(
  $$ update public.entries set summary = 'an unrelated write'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  'an unrelated write to a failed entry still passes');
select lives_ok(
  $$ update public.entries set analysis_error = null, analysis_error_code = null, status = 'received'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  'clearing both is accepted');

-- service_role holds UPDATE on entries and evaluates the CHECKs as itself. Mirror production's
-- grants inside this transaction (read from prod on 2026-10-08): SELECT and UPDATE on
-- public.entries, and NO USAGE on schema private. The CI pin's image (CLI 2.113.0) does not give
-- the API roles their default table grants, so they are granted here; USAGE on private is revoked
-- so every image proves what prod relies on: a CHECK calls its function by OID, so the writing
-- role needs EXECUTE on it, never USAGE on its schema.
grant select, update on public.entries to service_role;
revoke usage on schema private from service_role;
select ok(not has_schema_privilege('service_role', 'private', 'USAGE')
          and has_table_privilege('service_role', 'public.entries', 'UPDATE'),
  'service_role is set up as in production: UPDATE on entries, no USAGE on schema private');
set local role service_role;
select lives_ok(
  $$ update public.entries set status = 'failed', analysis_error = 'Transcription failed. Please try again.',
                               analysis_error_code = 'transcription_failed'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  'service_role can write a code with its copy');
select throws_ok(
  $$ update public.entries set analysis_error = 'assemblyai status: error'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  '23514',
  'new row for relation "entries" violates check constraint "entries_analysis_error_copy_check"',
  'service_role is refused free text by the CHECK, not by a missing grant');
select lives_ok(
  $$ update public.entries set summary = 'another unrelated write'
      where id = '10390000-0000-0000-0000-00000000e001' $$,
  'service_role can still write unrelated columns');
reset role;

-- ---------------------------------------------------------------------------
-- 6. The timeout sweep writes a pair the constraints accept.
-- ---------------------------------------------------------------------------
insert into public.entries (id, user_id, transcript, status, updated_at, transcript_provider_id)
values ('10390000-0000-0000-0000-00000000e002', '10390000-0000-0000-0000-000000000001',
        null, 'transcribing', now() - interval '25 minutes', 't_goo1039b');
insert into public.pipeline_jobs (entry_id, user_id, stage, status)
values ('10390000-0000-0000-0000-00000000e002', '10390000-0000-0000-0000-000000000001',
        'transcribing', 'running');
select is(public.reconcile_stuck_transcriptions(), 1, 'the timeout sweep fails the stuck take');
select results_eq(
  $$ select analysis_error, analysis_error_code from public.entries
      where id = '10390000-0000-0000-0000-00000000e002' $$,
  $$ values (private.analysis_error_copy('transcription_timeout'), 'transcription_timeout'::text) $$,
  'with the timeout code and its copy');

-- ---------------------------------------------------------------------------
-- 7. The backfill: legacy rows get a code and its copy, a second run changes nothing.
-- ---------------------------------------------------------------------------
-- The two UPDATEs below are the migration's, verbatim: analysis-error-codes.test.mjs fails when
-- they drift. Legacy rows break the CHECKs, so they are dropped for the seeding and re-added from
-- their own definitions afterwards, which proves the backfilled rows satisfy them.
create temp table goo1039b_constraints on commit drop as
  select conname::text as conname, pg_get_constraintdef(oid) as def
    from pg_constraint
   where conrelid = 'public.entries'::regclass
     and conname in ('entries_analysis_error_code_check', 'entries_analysis_error_copy_check');
alter table public.entries
  drop constraint entries_analysis_error_code_check,
  drop constraint entries_analysis_error_copy_check;

insert into public.entries (id, user_id, transcript, status, analysis_error, analysis_error_code)
values
  ('10390000-0000-0000-0000-0000000000b1', '10390000-0000-0000-0000-000000000001', 't', 'failed',
   'Transcription timed out. Please try again.', null),
  ('10390000-0000-0000-0000-0000000000b2', '10390000-0000-0000-0000-000000000001', 't', 'failed',
   'analyze blew up', null),
  ('10390000-0000-0000-0000-0000000000b3', '10390000-0000-0000-0000-000000000001', 't', 'failed',
   'Synthetic LLM response truncated (finish_reason=length) at budget 4096', null),
  ('10390000-0000-0000-0000-0000000000b4', '10390000-0000-0000-0000-000000000001', 't', 'failed',
   null, 'audio_missing'),
  ('10390000-0000-0000-0000-0000000000b5', '10390000-0000-0000-0000-000000000001', 't', 'failed',
   'Transcription failed repeatedly. Please try again.', 'transcription_retries_exhausted'),
  ('10390000-0000-0000-0000-0000000000b6', '10390000-0000-0000-0000-000000000001', 't', 'failed',
   'connection to db.internal refused', 'provider_error'),
  ('10390000-0000-0000-0000-0000000000b7', '10390000-0000-0000-0000-000000000001', 't', 'enriched',
   'a stale error', 'analysis_failed'),
  ('10390000-0000-0000-0000-0000000000b8', '10390000-0000-0000-0000-000000000001', 't', 'received',
   null, 'transcription_timeout'),
  ('10390000-0000-0000-0000-0000000000b9', '10390000-0000-0000-0000-000000000001', 't', 'failed',
   null, null);

create function pg_temp.goo1039b_backfill() returns int[]
language plpgsql as $fn$
declare
  v_failed int;
  v_cleared int;
begin
update public.entries
   set analysis_error_code = private.analysis_error_legacy_code(analysis_error, analysis_error_code),
       analysis_error = private.analysis_error_copy(
         private.analysis_error_legacy_code(analysis_error, analysis_error_code))
 where (analysis_error is not null or analysis_error_code is not null)
   and status = 'failed'
   and (analysis_error_code is distinct from private.analysis_error_legacy_code(analysis_error, analysis_error_code)
        or analysis_error is distinct from private.analysis_error_copy(
             private.analysis_error_legacy_code(analysis_error, analysis_error_code)));
  get diagnostics v_failed = row_count;
update public.entries
   set analysis_error = null, analysis_error_code = null
 where (analysis_error is not null or analysis_error_code is not null)
   and status <> 'failed';
  get diagnostics v_cleared = row_count;
  return array[v_failed, v_cleared];
end
$fn$;

select is(pg_temp.goo1039b_backfill(), array[5, 2],
  'the first run maps five failed rows and clears two rows that are not failed');
select results_eq(
  $$ select id::text collate "default", analysis_error_code collate "default",
            analysis_error collate "default"
       from public.entries
      where id::text like '10390000-0000-0000-0000-0000000000b%'
      order by 1 $$,
  $$ values
       ('10390000-0000-0000-0000-0000000000b1', 'transcription_timeout',
        'Transcription timed out. Please try again.'),
       ('10390000-0000-0000-0000-0000000000b2', 'unknown',
        'Something went wrong while analyzing this entry.'),
       ('10390000-0000-0000-0000-0000000000b3', 'analysis_truncated',
        'This one was too much for the analysis to finish in one pass. Your recording is safe — try again.'),
       ('10390000-0000-0000-0000-0000000000b4', 'audio_missing',
        'We couldn''t find the recording for this entry, so it couldn''t be analysed.'),
       ('10390000-0000-0000-0000-0000000000b5', 'transcription_retries_exhausted',
        'Transcription failed repeatedly. Please try again.'),
       ('10390000-0000-0000-0000-0000000000b6', 'unknown',
        'Something went wrong while analyzing this entry.'),
       ('10390000-0000-0000-0000-0000000000b7', null::text, null::text),
       ('10390000-0000-0000-0000-0000000000b8', null::text, null::text),
       ('10390000-0000-0000-0000-0000000000b9', null::text, null::text) $$,
  'each legacy row holds its code and that code''s copy, or neither');
select is(pg_temp.goo1039b_backfill(), array[0, 0], 'a second run changes no row');

select lives_ok(
  $$ do $do$
     declare c record;
     begin
       for c in select conname, def from goo1039b_constraints order by conname loop
         execute format('alter table public.entries add constraint %I %s', c.conname, c.def);
       end loop;
     end
     $do$ $$,
  'both CHECKs re-add over the backfilled rows');
select results_eq(
  $$ select conname::text collate "default", convalidated from pg_constraint
      where conrelid = 'public.entries'::regclass
        and conname in ('entries_analysis_error_code_check', 'entries_analysis_error_copy_check')
      order by 1 $$,
  $$ values ('entries_analysis_error_code_check', true), ('entries_analysis_error_copy_check', true) $$,
  'and both validate');

select * from finish();
rollback;
