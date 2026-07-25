-- Fix: the entry-audio bucket had no UPDATE policy on storage.objects
-- (20260724000002_entry_audio_bucket.sql only added INSERT / SELECT / DELETE), but
-- the client uploads with `upsert: true`
-- (goodparts src/supabase/journal.ts -> .storage.from('entry-audio').upload(path,
-- bytes, { contentType: 'audio/wav', upsert: true })). Supabase Storage implements
-- upsert as `INSERT ... ON CONFLICT (bucket_id, name) DO UPDATE` (storage.objects has
-- a `unique (bucket_id, name)` constraint, confirmed against this project's local
-- instance), and Postgres requires a policy that grants UPDATE to authorize the DO
-- UPDATE branch of an ON CONFLICT — an INSERT policy alone does not cover it.
--
-- This bites a real flow, not just a hypothetical: the client's durable transcription
-- queue retries. A job that fails after the Storage upload but before
-- submit_audio_entry succeeds is retained and retried, re-uploading to the SAME
-- stable '{uid}/{jobId}.wav' key -> the conflict/DO-UPDATE branch -> permission denied
-- (no UPDATE policy) -> the retry (and the take) fails permanently instead of
-- recovering.
--
-- Both `using` and `with check` are required, scoped identically to the other three
-- entry-audio policies (own-uid-prefix only, same
-- `(storage.foldername(name))[1] = auth.uid()::text` shape): `using` gates which
-- existing rows the caller may target for update (must already be under their own
-- prefix); `with check` gates what the row is allowed to become after the update
-- (must still be under their own prefix). Getting only one of the two right would
-- reopen exactly the hole the other three policies close together — `using` alone
-- (no `with check`) would let a user retarget/rename an object they own INTO another
-- user's prefix; `with check` alone (no `using`) would let a user overwrite an object
-- they do NOT already own, as long as the post-update row happens to land under
-- somebody else's prefix.
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings (which
-- migration-lint fails on), matching the idiom used across this repo's migrations
-- (e.g. 20260709000004_person_valence.sql). SET LOCAL scopes both to this migration's
-- transaction.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create policy "entry-audio: update own prefix"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'entry-audio'
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id = 'entry-audio'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
