-- Anchor the register rows that still CAN be anchored, while they still can (GOO-685).
--
-- 20260923000013 added deletion_register.entry_id and declined to backfill it, on the
-- grounds that "a pre-existing row's entry cannot be recovered -- an upload URL appears in
-- no entry column, and a withheld transcript's provider id was nulled when the row was
-- written -- so a backfill could only guess."
--
-- That is true of the two rows it was reasoning about and false of a third, which is the
-- most common one in the table. `failTranscription` (worker db.ts) registers the transcript
-- of an entry it has just failed and LEAVES `entries.transcript_provider_id` in place -- the
-- guarded update it makes sets only `status` and `analysis_error`. So for every such row
-- there is exactly one entry naming its ref, and matching on it is not a guess: the
-- confirming pass already performs that identification on every pass, in the clause that
-- reaches a row through `e.transcript_provider_id = d.artifact_ref`. This migration writes
-- down the answer that clause computes, instead of recomputing it forever.
--
-- Writing it down is the point, because that clause's input is destroyed by design and from
-- three directions. `withholdCompletedTranscription` nulls the provider id in the same
-- transaction that registers the erasure; `completeTranscription` clears it on success; and
-- `submit_entry`'s re-admit path clears it when the client replays a failed take
-- (20260921000001). After any of those the row's only remaining handle is `d.user_id` -- and
-- `claim_anonymous_data` re-owns the entry, does not reattribute this table, and then DELETES
-- the account that uid names. The row is then reachable by nothing, the readiness clause that
-- refuses to stamp over live erasure work cannot see it, and
-- `record_withdrawal_effective(id, 0)` asserts a clean enforcement over a recording AssemblyAI
-- still holds. Anchoring now trades a reach that three ordinary paths delete for one that only
-- deleting the entry itself removes.
--
-- The rows this deliberately does NOT touch, and why each is left null rather than guessed at:
--
--   * `assemblyai_upload`. Its ref is an upload URL and no entry column has ever held one, so
--     there is nothing to match. These are all written by `registerVendorUpload`, which has
--     carried the anchor since 20260923000013.
--   * a transcript whose entry is gone (delete_account, delete_claimed_anonymous_accounts).
--     The register row outlives the entry on purpose -- that is why the anchor is a soft
--     reference and not an FK -- and an entry that no longer exists cannot be named. `user_id`
--     remains its handle, which is exactly the case the register-anchored half of the
--     confirming pass is kept for.
--   * a ref matched by MORE THAN ONE entry. `transcript_provider_id` carries no unique
--     constraint, so this cannot be ruled out from the schema, and anchoring a residue record
--     to the wrong entry would move the obligation to the wrong account. Ambiguity keeps the
--     behaviour it already had.
--   * an already-erased row. `erased_at is not null` is terminal: no reader counts it, no
--     clause blocks on it, and reopening a confirmed erasure for bookkeeping is the one thing
--     this table refuses to do.
--
-- One statement, no new index, no schema change. `deletion_register` is a residue log whose
-- outstanding set is bounded by the deletion drain, and the join resolves through entries'
-- own index on the column the pass already scans; `lock_timeout` keeps it from queueing
-- behind an account writer, and it is idempotent -- a re-run matches nothing, because
-- `entry_id is null` no longer holds for the rows it touched.
set lock_timeout = '1s';
set statement_timeout = '30s';

update public.deletion_register d
   set entry_id = e.id
  from public.entries e
 where d.entry_id is null
   and d.erased_at is null
   and d.artifact_kind = 'assemblyai_transcript'
   and e.transcript_provider_id = d.artifact_ref
   and not exists (
     select 1
       from public.entries other
      where other.transcript_provider_id = d.artifact_ref
        and other.id <> e.id
   );

reset lock_timeout;
reset statement_timeout;
