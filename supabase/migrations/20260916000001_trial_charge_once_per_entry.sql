-- Charge the free trial once per ENTRY, not once per pipeline run (GOO-551).
--
-- THE DEFECT. The worker counted a finished entry with a bare
-- `update public.profiles set trial_entries_used = trial_entries_used + 1`, keyed on
-- nothing. `reanalyze_entry` (20260812000002) resets the job to status='pending',
-- attempt=0 and re-enqueues entry_pipeline with no guard on the entry's current state,
-- so the whole pipeline legitimately runs again — and charged the user a second of
-- their five free entries for the same entry. The cap is hard (c_trial_limit := 5 in
-- 20260913000001), there is no refund path, and nothing reconciles the column, so the
-- over-count is permanent and invisible: the only ops metric is
-- `count(*) filter (where trial_entries_used >= 5)` (20260814000002:340), which folds an
-- over-counted user into the legitimately-capped bucket.
--
-- The retry is not hypothetical. drainEntryPipeline's max-delivery-attempts guard failed
-- an entry on the redelivery count alone, with no check that the entry had already been
-- enriched — so a successfully analysed entry whose archiveMessage kept throwing was
-- shown to the user as failed, and Retry is the obvious thing to press. The worker half
-- of that is fixed alongside this migration.
--
-- WHY THE COLUMN LIVES ON entries. The entry is the unit being charged, and it survives
-- a reanalyze; pipeline_jobs is reset by reanalyze_entry, so a marker there would be
-- erased by exactly the path this is meant to guard against.
--
-- WHY NOT A LEASE ON pipeline_jobs. The obvious reading of this defect is a missing claim
-- lease, and it is the wrong fix. processTranscription leaves its job 'running' and never
-- releases it (pipeline.ts), completeTranscription resets only a FAILED job (db.ts), and
-- worker.ts archives a 'skipped' result unconditionally with no sweep covering
-- entry_pipeline. An exclusive claim predicate would therefore return 'skipped' for every
-- audio-originated entry and archive it — silent, permanent loss of the user's recording.
-- The claim stays permissive; the once-only guarantee moves to the two places that need
-- it, this column and the guarded completeJob transition in db.ts.
--
-- NULLABLE, NO DEFAULT. Rewrites no rows and takes no table rewrite lock, so it is safe
-- on a live table. Nothing outside the worker's service-role client can write it:
-- 20260724000003 revoked UPDATE on public.entries from authenticated with no re-grant,
-- and every entries mutation goes through a SECURITY DEFINER RPC.

-- Bounded, same as every other add-column migration here: the ALTER takes ACCESS EXCLUSIVE
-- on a hot table, and the backfill below scans it. Failing fast beats blocking the pipeline.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.entries add column if not exists trial_counted_at timestamptz;

comment on column public.entries.trial_counted_at is
  'When this entry was counted toward the owner''s lifetime trial usage (GOO-551). Set '
  'once by the worker''s chargeTrialOnce; a re-analysis finds it non-null and does not '
  'charge again. Null means never counted, which includes entries that predate this '
  'column and were not enriched, and entries merged in by claim_anonymous_data.';

-- Backfill: an entry whose job already reached 'done' was charged by the old
-- incrementTrial, so it must not be chargeable again by the first post-deploy
-- reanalyze. updated_at is an approximation of when that happened — the column is a
-- guard, not an audit trail, and no per-entry charge record exists to reconstruct from.
--
-- Deliberately errs toward not charging. An entry whose afterCompletion('incrementTrial')
-- rejected is stamped here despite never having been counted, so it is under-counted
-- rather than double-counted. That is the same direction the pre-existing merge gap
-- already leans (claim_anonymous_data drops the anonymous profiles row, so merged
-- entries arrive uncharged), and it is the side of the error a user should never notice.
update public.entries e
   set trial_counted_at = e.updated_at
  from public.pipeline_jobs j
 where j.entry_id = e.id
   and j.status = 'done'
   and e.trial_counted_at is null;
