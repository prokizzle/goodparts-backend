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

## Related

- [Backend Project Intent](../intent/project-intent.md)
- [Decision: Independent Deploys](../../../context/decisions/012-independent-deploys.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](../../../context/decisions/005-generated-cross-surface-copies.md)
- [GoodParts generated backend contracts](../../../apps/goodparts/context/decisions/022-generated-backend-contracts.md)
- [Pattern: Additive Migration Refinement Chain](../knowledge/patterns/additive-migration-refinement-chain.md)
- [GOO-952](https://linear.app/feelingmindful/issue/GOO-952/system-view-record-the-source-entries-behind-each-relationship-edge)
