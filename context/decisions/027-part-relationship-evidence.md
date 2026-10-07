# 027 — Preserve relationship evidence by source entry

**Status: Accepted 2026-10-05 (GOO-952).**

## Context

`part_relationships` currently keeps one replaceable explanation for an edge. The system
view needs to know which owned entries support that edge, distinguish lived writing from
imports and unsent letters, and retain evidence when the worker redetects the same edge.
Evidence must also survive account claims and part merges, be included in account exports,
and disappear with deleted entries or accounts.

## Decision

Store one row per `(relationship_id, entry_id)` in `part_relationship_evidence`, with the
owner and source class recorded on the row. Use foreign keys to the relationship, entry,
and account so deletion is enforced by the database. Clients receive read-only access under
an owner-derived RLS policy; only the worker and database procedures write evidence.

Use four source classes: `lived_take`, `journal_export`, `other_seed`, and `unsent_letter`.
The worker derives the class from the entry and its import record in the same transaction
that writes the evidence. Unsent letters are recorded but remain distinguishable so future
read paths can exclude letter-only edges while GOO-818 is unresolved. Imported seeds are
recorded separately from lived takes; this migration does not backfill existing edges.

Evidence is additive and idempotent. Reprocessing an entry cannot remove earlier evidence.
When two relationship rows are folded together during account claim, part merge, or merge
undo, their evidence is moved to the surviving relationship before the old row is removed.
During a claim the survivor can still belong to the anonymous account with unfolded endpoints,
because the claim dedupes its incoming edges before it repoints and re-owns them; the survivor
lookup matches both accounts' rows through the fold map (GOO-981).
Account export serializes the evidence rows, and account deletion removes them through
cascading foreign keys.

## Consequences

- Existing edges gain evidence only when a future mapping run records them; no source is
  guessed from the replaceable legacy `evidence` string.
- The worker writes the new table only after its migration has deployed, following decision
  012's independent-deploy rule.
- Relationship evidence is private and client read-only. A user's relationship read policy
  also governs evidence visibility; there is no client write grant.
- Changing or adding a source class requires updating the table constraint and worker
  classification together.

## Amendment (2026-10-07, GOO-975): evidence records the type its entry asserted

**Status: Accepted 2026-10-07.**

The edge type is last-writer-wins: map-relationships upserts `part_relationships.type` on every
run. Without a type on the evidence row, the system view's source floor counted entries that named
the pair under any type. `part_relationship_evidence.type` now records the relationship type the
entry asserted, from the same vocabulary as the mapper (`protective`, `triggering`, `blended`,
`supportive`, `polarized`), and null means unknown.

- The worker writes the type with each evidence row. A re-run of the same entry replaces it, as the
  edge's type is replaced: the row is still one per entry, and it records what that entry asserts
  now. This is the one field the additive rule above does not cover.
- Folding evidence onto a surviving edge (claim, merge) keeps a known type over an unknown one and
  turns two different known types for the same entry into null. Merge undo restores the type from
  the snapshot; snapshots taken before this change restore null. The export includes the type.
- Null never counts toward a floor (decision 028). Existing rows were backfilled only where the
  evidence row shares both its timestamp and its inserting transaction with the edge's last write,
  which proves it came from the run that set the current type; every other row stays null.
  Production held no evidence rows when this shipped. Rows the previous worker revision writes
  after the migration and before the worker deploy also stay null, so the read fails closed until
  later entries assert the type. Deploy the migration before the worker: the new insert names the
  column.

## Related

- [Backend Project Intent](../intent/project-intent.md)
- [Decision: Independent Deploys](../../../context/decisions/012-independent-deploys.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](../../../context/decisions/005-generated-cross-surface-copies.md)
- [GoodParts generated backend contracts](../../../apps/goodparts/context/decisions/022-generated-backend-contracts.md)
- [Pattern: Additive Migration Refinement Chain](../knowledge/patterns/additive-migration-refinement-chain.md)
- [GOO-952](https://linear.app/feelingmindful/issue/GOO-952/system-view-record-the-source-entries-behind-each-relationship-edge)
