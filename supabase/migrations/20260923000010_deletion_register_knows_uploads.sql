-- deletion_register learns the artifact the upload/create gap leaves behind (GOO-685).
--
-- submitTranscription is two requests: POST /v2/upload, then POST /v2/transcript. The
-- FIRST one is what puts the user's recording on AssemblyAI's servers; the second is what
-- produces the id this schema stores in entries.transcript_provider_id. Between them the
-- database says the vendor holds nothing — every withdrawal-enforcement predicate infers
-- exactly that from `transcript_provider_id is null` — while AssemblyAI holds a complete
-- copy of the take.
--
-- A 5xx, a socket reset or a SIGTERM during a revision swap ends a run in that gap. The
-- create never answered, so no id exists, so no entry row and no register row references
-- the copy, and nothing in the system can ever name it again. The confirming pass then
-- finds the queues empty and calls record_withdrawal_effective(id, 0) — "No vendor copy
-- outstanding" per 20260923000006 — over a recording that is still there.
--
-- The handle that DOES exist in that gap is the upload URL, and until now the register
-- could not express it: artifact_kind admitted only 'storage_object' and
-- 'assemblyai_transcript'. Recording it as a transcript would have been worse than not
-- recording it, because the drain turns an 'assemblyai_transcript' ref into
-- DELETE /v2/transcript/{ref}; an upload URL 404s there, and assemblyai.ts treats a 404 as
-- confirmation that the artifact is gone. The row would be stamped erased having erased
-- nothing — the swallowed success this table's header exists to refuse.
--
-- So the kind set grows by one.
--
--   assemblyai_upload   artifact_ref is the upload URL AssemblyAI returned. Written by the
--                       worker between the two requests, and DELETED again the moment the
--                       create answers: the transcript id supersedes it, because AssemblyAI
--                       removes the uploaded file together with the transcript made from
--                       it. A row that survives is therefore an upload that never became a
--                       transcript.
--
-- Such a row is born with attempts already at the drain's ceiling, and that is deliberate
-- rather than a shortcut. AssemblyAI publishes no delete for a bare upload: with no
-- transcript to delete, there is no request this worker could send that would ever confirm
-- erasure. A row at attempts 0 would sit at the head of readOutstandingDeletions' oldest-
-- first batch forever — that query is kind-agnostic — be skipped by the drain's unknown-
-- kind branch without burning an attempt, and starve the erasures that can succeed. At the
-- ceiling the row states what is true: outstanding, unerased, and never to be retried. The
-- confirming pass counts it into processing_withdrawals.unerased_vendor_copies instead of
-- blocking on it, so effective_at is still reachable and the record carries the residue
-- rather than claiming a clean enforcement over it.
set lock_timeout = '1s';
set statement_timeout = '30s';

-- Dropped and re-added rather than widened in place: Postgres has no ALTER for a CHECK's
-- expression. The name is the one the inline `check (...)` in 20260920000002's CREATE TABLE
-- generated, and `if exists` keeps this migration replayable against a tree where it was
-- already applied.
alter table public.deletion_register
  drop constraint if exists deletion_register_artifact_kind_check;

-- NOT VALID, and left that way — the same disposition as entries_subject_kind_known
-- (20260808000002) and processing_withdrawals_residue_needs_effective (20260923000006).
-- This predicate is strictly WEAKER than the one just dropped: every existing row already
-- satisfied the two-kind check, so it satisfies the three-kind one by construction. A scan
-- could only confirm what the constraint it replaces already proved, and squawk's
-- constraint-missing-not-valid flags taking an ACCESS EXCLUSIVE lock through a scan to
-- learn nothing. The constraint is enforced on every row written from here on, which is the
-- whole guarantee wanted.
alter table public.deletion_register
  add constraint deletion_register_artifact_kind_check
  check (artifact_kind in ('storage_object', 'assemblyai_transcript', 'assemblyai_upload'))
  not valid;

comment on column public.deletion_register.artifact_kind is
  'What the artifact_ref names. storage_object: an entry-audio object key, erased through '
  'the Storage API. assemblyai_transcript: a provider transcript id, erased with DELETE '
  '/v2/transcript. assemblyai_upload: an AssemblyAI upload URL with no transcript, recorded '
  'in the gap between POST /v2/upload and POST /v2/transcript. The vendor publishes no '
  'delete for it, so it is written at the attempts ceiling and counted as residue on '
  'processing_withdrawals.unerased_vendor_copies rather than retried (20260923000010).';

reset lock_timeout;
reset statement_timeout;
