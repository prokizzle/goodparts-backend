-- A register row learns which ENTRY it was written for, so residue can follow a claim
-- (GOO-685).
--
-- 20260923000010 gave deletion_register an 'assemblyai_upload' kind and said, in its own
-- header, that "the confirming pass counts it into processing_withdrawals.
-- unerased_vendor_copies instead of blocking on it". That sentence is not true for every
-- upload row the new path can create, and the reason generalises past uploads.
--
-- confirmOneCollectionWithdrawal reaches a register row two ways, and after
-- claim_anonymous_data neither one arrives:
--
--   * the REGISTER-ANCHORED half asks `d.user_id = w.user_id`. The row was written under the
--     uid the worker read BEFORE the network upload (registerVendorUpload) or before the
--     webhook's own re-read (withholdCompletedTranscription). claim_anonymous_data re-owns
--     sixteen tables and this is not one of them, and it then DELETES the anonymous source
--     account -- so the row keeps naming a uid that no longer exists in auth.users.
--   * the ENTRY-ANCHORED half asks for an entry of w.user_id whose transcript_provider_id
--     equals d.artifact_ref. That cannot see an 'assemblyai_upload' row at all, because its
--     ref is an upload URL and no entry column has ever held one. It cannot see a WITHHELD
--     transcript either: withholdCompletedTranscription sets transcript_provider_id = null in
--     the same transaction that registers the erasure, so the column the anchor reads is
--     empty by the time the row exists.
--
-- The destination account therefore inherits the entry and cannot see the vendor copy that
-- came with it. `record_withdrawal_effective(id, 0)` then ASSERTS a clean enforcement -- the
-- one thing 20260923000006 added the column to stop -- over a recording AssemblyAI still
-- holds, and (for a transcript still below the drain's attempts ceiling) the readiness
-- predicate does not even pause for it.
--
-- The missing thing is a handle that survives a change of owner. `user_id` cannot be it: the
-- table exists precisely because it outlives the account (20260920000002), so the account is
-- the one identifier guaranteed to go stale. The ENTRY is the thing a claim moves rather than
-- destroys -- `update public.entries set user_id = v_uid where user_id = v_anon` keeps the
-- row and its id -- so anchoring on the entry means the residue arrives wherever the entry
-- arrives, in EITHER order: a row written before the claim is found under the destination
-- afterwards, and so is a row written after it under a uid the claim has already deleted.
--
-- NOT a foreign key, for exactly the reason user_id is not one. entries.user_id cascades from
-- auth.users, so an FK here would delete the register row at the moment the account deletion
-- makes it matter most -- destroying the record of what the deletion could not reach, which
-- is the table's whole purpose. ON DELETE SET NULL would keep the row but silently drop the
-- anchor. A soft reference keeps both: the row stands on its own, and the anchor resolves for
-- as long as the entry exists, which is as long as anyone can inherit it.
--
-- Nullable, and NOT backfilled. A pre-existing row's entry cannot be recovered -- an upload
-- URL appears in no entry column, and a withheld transcript's provider id was nulled when the
-- row was written -- so a backfill could only guess. Null means "no anchor", which is the
-- behaviour every such row already had; the two reads below fall back to d.user_id for it.
--
-- No index. Every query that reads this column already scans deletion_register under
-- `erased_at is null` (the table is a residue log, not a hot path) and resolves the anchor
-- through entries' primary key. An extra index here would be a write cost on the submit path
-- for a read that is already bounded by deletion_register_outstanding.
set lock_timeout = '1s';
set statement_timeout = '30s';

alter table public.deletion_register
  add column if not exists entry_id uuid;

comment on column public.deletion_register.entry_id is
  'The entry this artifact was produced for, when the writer knew it. A SOFT reference: no FK, '
  'because an FK to entries would cascade this row away with the account deletion it exists to '
  'record. It is the anchor that survives claim_anonymous_data -- the claim re-owns entries but '
  'not this table, so user_id can name a deleted account while entry_id still resolves to the '
  'account that inherited the work. NULL means the writer had no entry to name, or the row '
  'predates 20260923000013; readers fall back to user_id.';

reset lock_timeout;
reset statement_timeout;
