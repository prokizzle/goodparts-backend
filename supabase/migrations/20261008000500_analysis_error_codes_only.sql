-- GOO-1039 PR B: entries.analysis_error is codes plus fixed copy, never free text (decision 031
-- item 4, encryption plan step 2).
--
-- The app renders entries.analysis_error to the person who recorded the entry, word for word.
-- Until PR A (3604acac, deployed) the worker's processEntry catch wrote whatever an exception
-- said into it: storage, configuration and Postgres errors, and before 3459dfae parser messages
-- that quoted model output. PR A made every worker writer set analysis_error_code to a code from
-- backend/supabase/manifests/analysis-error-codes.json and analysis_error to that code's copy.
-- This migration makes the database refuse anything else:
--
--   1. private.analysis_error_copy(code): the manifest restated in SQL, the copy for each of the
--      11 codes and NULL for anything else. backend/scripts/analysis-error-codes.test.mjs holds
--      the newest definition to the manifest, so a manifest change needs a migration restating it.
--      CHANGING A CODE'S COPY takes more than that. Postgres does not re-check existing rows when
--      a CHECK's function is redefined, so a row still holding the old copy would fail
--      entries_analysis_error_copy_check on its next UPDATE of any column; and the worker writes
--      copy from its own generated module, so it changes copy when deployed, not when the
--      migration applies. A worker deployed ahead of the migration writes a pair the database
--      refuses and leaves the entry in processing. So:
--        a. One PR: change the manifest, regenerate (node scripts/generate-app-contracts.mjs), and
--           add a migration that, in this order:
--             i.   replaces entries_analysis_error_copy_check, in ONE ALTER TABLE (drop and add, so
--                  there is no moment without it), with a transitional check that accepts the old
--                  OR the new copy for that code, written as literals rather than through the
--                  function, added NOT VALID;
--             ii.  only then restates this function with the new copy (redefining it first would
--                  make the old check refuse the running worker's old-copy writes the moment the
--                  function changed, mid-migration);
--             iii. rewrites the rows holding the old copy with one UPDATE of entries per code,
--                  setting analysis_error and filtering on that analysis_error_code;
--             iv.  validates the transitional check.
--           It applies on merge; the running worker's old copy is still accepted.
--        b. Deploy the worker.
--        c. A follow-up migration rewrites any rows the old worker wrote between a and b, then
--           restores the strict check (drop, add NOT VALID, VALIDATE).
--      analysis-error-codes.test.mjs fails a migration that changes or drops a code's copy unless
--      it adds entries_analysis_error_copy_check before redefining this function and, for EACH
--      changed code, has an UPDATE of public.entries that sets analysis_error and names that code.
--      This migration creates the function fresh, so none of this applies to it.
--   2. private.analysis_error_legacy_code(text, code): the backfill's mapping from what a row held
--      before the codes existed.
--   3. The backfill: every failed row gets a code and that code's copy; an error on a row that is
--      not failed is cleared. Production held 0 rows with either column set when this was written.
--   4. Two CHECKs on entries, added NOT VALID and then validated:
--        entries_analysis_error_code_check  the code is one of the 11, or null
--        entries_analysis_error_copy_check  both null, or a code with exactly its copy
--
-- WRITER AUDIT (every writer of either column, latest definitions, on origin/main e727b3af):
--   sets both  worker db.ts failEntryAndJob and failTranscription (analysisErrorCopy(code), code)
--              reconcile_stuck_transcriptions (20260923000012): transcription_timeout pair
--              recover_unsubmitted_transcriptions (20260926000014): transcription_retries_exhausted
--              reconcile_abandoned_pipeline_jobs (20260926000014): pipeline_retries_exhausted
--   nulls both submit_entry and submit_audio_entry re-admit (20260926000013), reanalyze_entry
--              (20260926000014), worker db.ts parkWithdrawnMessage and completeTranscription,
--              withdrawalGate.ts withholdCompletedTranscription
-- No trigger, edge function or other app writes either column. So the pairing CHECK refuses
-- nothing the running worker (3604acac) or any SQL function writes.
--
-- GRANTS. A CHECK's function is executed with the privileges of the role doing the write, not
-- the function owner, so revoking EXECUTE from a role that can write entries would make every
-- write of that role fail with 42501, on any column, because UPDATE evaluates every CHECK.
-- Clients (anon, authenticated) hold no INSERT or UPDATE on entries and write only through
-- SECURITY DEFINER functions owned by postgres, so they get no EXECUTE. service_role holds
-- INSERT and UPDATE on entries, so it keeps EXECUTE on analysis_error_copy. The function returns
-- only manifest copy that the app already ships, so the grant discloses nothing.
--
-- TRIGGERS. The backfill UPDATE fires entries_updated_at (the only non-internal trigger on
-- entries), so a backfilled row's updated_at moves to now(), and entries is in the
-- supabase_realtime publication, so a subscribed client sees the new copy. Both are wanted.
--
-- Runs outside a transaction (the CLI applies each statement on its own) and is safe to re-run:
-- the functions are create or replace, the backfill touches 0 rows the second time, each
-- constraint is added only if absent, and VALIDATE on a validated constraint is a no-op.

-- Session-level, as in 20261008000400: `set local` is a no-op outside a transaction block.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The copy table ------------------------------------------------------------------------------

create or replace function private.analysis_error_copy(p_code text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case p_code
    when 'transcription_timeout' then 'Transcription timed out. Please try again.'
    when 'transcription_retries_exhausted' then 'Transcription failed repeatedly. Please try again.'
    when 'pipeline_retries_exhausted' then 'Analysis failed repeatedly. Please try again.'
    when 'transcription_failed' then 'Transcription failed. Please try again.'
    when 'transcription_delivery_exhausted' then 'Transcription failed repeatedly. Please try again.'
    when 'pipeline_delivery_exhausted' then 'Analysis failed repeatedly. Please try again.'
    when 'audio_missing' then 'We couldn''t find the recording for this entry, so it couldn''t be analysed.'
    when 'transcript_missing' then 'There was no transcript to analyse. Please try again.'
    when 'analysis_truncated' then 'This one was too much for the analysis to finish in one pass. Your recording is safe — try again.'
    when 'analysis_failed' then 'Analysis failed. Please try again.'
    when 'unknown' then 'Something went wrong while analyzing this entry.'
    else null
  end
$$;

alter function private.analysis_error_copy(text) owner to postgres;
revoke all on function private.analysis_error_copy(text) from public, anon, authenticated, service_role;
-- See GRANTS above: the CHECKs run it as service_role when service_role writes entries.
grant execute on function private.analysis_error_copy(text) to service_role;

comment on function private.analysis_error_copy(text) is
  'The user-facing copy for an entries.analysis_error_code, restated from '
  'backend/supabase/manifests/analysis-error-codes.json; NULL for anything that is not one of its '
  'codes. Read by entries_analysis_error_code_check and entries_analysis_error_copy_check. A '
  'manifest change needs a migration restating this function (analysis-error-codes.test.mjs) (GOO-1039). '
  'Changing a code''s copy: existing rows are not re-checked when this is redefined, so a row '
  'holding the old copy fails the pairing CHECK on its next UPDATE of any column, and the worker '
  'writes copy from its own generated module from the day it is deployed. (a) One migration, in '
  'this order: replaces entries_analysis_error_copy_check in one ALTER with a transitional check '
  'accepting the old or the new copy for that code (as literals, NOT VALID); only then restates '
  'this function with the new copy; rewrites the rows holding the old copy, per code; validates. '
  'Redefining this function first would refuse the running worker''s old-copy writes '
  'mid-migration. It applies on merge. '
  '(b) Deploy the worker. (c) A follow-up migration rewrites rows the old worker wrote meanwhile '
  'and restores the strict CHECK. Never deploy the worker first: its pairs would be refused.';

-- 2. The backfill mapping ------------------------------------------------------------------------

create or replace function private.analysis_error_legacy_code(p_text text, p_code text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    -- A code the manifest lists is kept, whatever the text beside it says.
    when private.analysis_error_copy(p_code) is not null then p_code
    when p_text = 'Transcription timed out. Please try again.' then 'transcription_timeout'
    -- The worker's max-deliveries sentence, written without a code before PR A. The sweep's
    -- identical sentence always carried transcription_retries_exhausted, kept above.
    when p_text = 'Transcription failed repeatedly. Please try again.' then 'transcription_delivery_exhausted'
    when p_text = 'Analysis failed repeatedly. Please try again.' then 'pipeline_retries_exhausted'
    when p_text = 'Pipeline failed repeatedly. Please try again.' then 'pipeline_delivery_exhausted'
    when p_text = 'Transcription failed. Please try again.' then 'transcription_failed'
    when p_text = 'audio missing' then 'audio_missing'
    when p_text = 'transcript missing' then 'transcript_missing'
    when p_text = 'This one was too much for the analysis to finish in one pass. Your recording is safe — try again.'
      then 'analysis_truncated'
    -- The operator text truncation wrote before f52d7423.
    when p_text like '% response truncated (finish\_reason=length)%' then 'analysis_truncated'
    when p_text is null and p_code is null then null
    -- Anything else came from the processEntry catch, or carries a code outside the manifest.
    else 'unknown'
  end
$$;

alter function private.analysis_error_legacy_code(text, text) owner to postgres;
revoke all on function private.analysis_error_legacy_code(text, text) from public, anon, authenticated, service_role;

comment on function private.analysis_error_legacy_code(text, text) is
  'The GOO-1039 backfill mapping: the analysis_error_code for what an entries row held before '
  'every writer set a code and its copy. Keeps a manifest code, maps the known legacy sentences, '
  'and maps any other error to unknown.';

-- 3. The backfill --------------------------------------------------------------------------------

-- A failed row gets its code and that code's copy. Rows already canonical are not touched, so a
-- second run updates 0 rows.
update public.entries
   set analysis_error_code = private.analysis_error_legacy_code(analysis_error, analysis_error_code),
       analysis_error = private.analysis_error_copy(
         private.analysis_error_legacy_code(analysis_error, analysis_error_code))
 where (analysis_error is not null or analysis_error_code is not null)
   and status = 'failed'
   and (analysis_error_code is distinct from private.analysis_error_legacy_code(analysis_error, analysis_error_code)
        or analysis_error is distinct from private.analysis_error_copy(
             private.analysis_error_legacy_code(analysis_error, analysis_error_code)));

-- An error on an entry that is not failed describes nothing the app shows: every path that moves
-- an entry off 'failed' clears both columns. None should exist; any that does is cleared.
update public.entries
   set analysis_error = null, analysis_error_code = null
 where (analysis_error is not null or analysis_error_code is not null)
   and status <> 'failed';

-- 4. The constraints -----------------------------------------------------------------------------

-- The coalesce is load-bearing. A CHECK passes when its expression is NULL, and
-- `analysis_error = copy` is NULL when analysis_error is null (a code written without its copy)
-- or when the code has no copy; without it both would slip through.
--
-- NOT VALID: the ADD holds ACCESS EXCLUSIVE only for the catalog change; the scan happens in
-- VALIDATE below under SHARE UPDATE EXCLUSIVE. Added only if absent, so a re-run after a partial
-- apply (a VALIDATE that hit lock_timeout) goes straight on to the VALIDATE.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.entries'::regclass and conname = 'entries_analysis_error_code_check'
  ) then
    alter table public.entries
      add constraint entries_analysis_error_code_check
      check (analysis_error_code is null or private.analysis_error_copy(analysis_error_code) is not null)
      not valid;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.entries'::regclass and conname = 'entries_analysis_error_copy_check'
  ) then
    alter table public.entries
      add constraint entries_analysis_error_copy_check
      check ((analysis_error is null and analysis_error_code is null)
             or (analysis_error_code is not null
                 and coalesce(analysis_error = private.analysis_error_copy(analysis_error_code), false)))
      not valid;
  end if;
end
$$;

-- squawk assumes one transaction (.squawk.toml), where VALIDATE would hold the ADD's lock. The
-- CLI runs these as separate statements, so it does not.
-- squawk-ignore constraint-missing-not-valid
alter table public.entries validate constraint entries_analysis_error_code_check;

-- squawk-ignore constraint-missing-not-valid
alter table public.entries validate constraint entries_analysis_error_copy_check;

-- 5. The column comments -------------------------------------------------------------------------

comment on column public.entries.analysis_error is
  'The fixed user-facing copy for analysis_error_code (decision 031, GOO-1039), never free text: '
  'entries_analysis_error_copy_check holds it to private.analysis_error_copy(analysis_error_code), '
  'and both are null together. The app renders it word for word. Operator detail belongs in '
  'pipeline_jobs.error.';

comment on column public.entries.analysis_error_code is
  'Why the entry failed: one of the closed codes in '
  'backend/supabase/manifests/analysis-error-codes.json (entries_analysis_error_code_check), or '
  'null when the entry has not failed. Branch on this, never on analysis_error.';

reset lock_timeout;
reset statement_timeout;
