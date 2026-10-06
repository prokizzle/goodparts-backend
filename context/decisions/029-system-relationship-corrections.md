# 029 — Relationship corrections survive model writes and merges

**Status: Accepted 2026-10-06 (GOO-953).**

## Context

The relationship mapper upserts the same part pair repeatedly. A user's dismissal must survive
those writes, and both a dismissal and a confirmation must remain attached to the edge through
anonymous-account claims, part merges, and merge undo. The read contract is defined by
[Decision 028](028-system-view-relationship-eligibility.md), which hides unevaluated edge types,
crisis-adjacent parts, and edges below the owned-evidence floor.

## Decision

Keep the user's verdict and its edge type on `part_relationships`. A database trigger preserves
these fields on every non-correction update, including worker upserts. Dismissal hides the exact
directed edge type after re-detection; confirmation reduces its minimum count of eligible source
entries by one (never below one). A later explicit user verdict replaces the earlier one.

When a merge or account claim folds duplicate relationships, carry the verdict to the surviving
edge; dismissal wins a collision. During a claim fold, the survivor may still be owned by the
anonymous user, so the transfer matches either the old row owner or the folded endpoint owner.
The survivor lookup compares both rows through the claim fold map before endpoint rewrites,
and keeps the oldest incoming edge when several anonymous edges collapse onto one pair.
The merge snapshot already serializes full relationship rows,
so undo restores each edge's original verdict. Account claim re-owns the same rows, account export
includes their columns, and existing edge/part/account foreign keys handle deletion.

The client reads and writes through owner-derived RPCs. They require the `goodparts` JWT app claim,
reject a disconnected ChatGPT connector token, derive ownership from `auth.uid()`, validate the
expected-caller header, and serialize corrections with the account-write lock. Clients receive no
strength or free-text model evidence.

## Consequences

- No correction table, deletion-manifest change, or guessed historical verdict is needed.
- Old workers cannot clear a verdict because their upsert does not own the correction columns and
  the trigger enforces that rule at the database boundary.
- `part_relationships` keeps a dismissal only while that relationship row exists; deleting an
  endpoint deletes its relationships and corrections together.
- The app can compile before app-scoped session rollout, but its RPC calls fail closed until the
  session carries `app=goodparts`.

## Related

- [Backend project intent](../intent/project-intent.md)
- [Decision: System-view relationship eligibility](028-system-view-relationship-eligibility.md)
- [Decision: Relationship evidence by source entry](027-part-relationship-evidence.md)
- [Decision: App-scoped sessions](022-app-scoped-sessions.md)
- [Pattern: Security-definer RPC](../knowledge/patterns/security-definer-rpc.md)
- [GOO-953](https://linear.app/feelingmindful/issue/GOO-953/system-view-owner-scoped-read-rpc-thats-not-right-corrections-that)

## Status

- **Created**: 2026-10-06
- **Status**: Accepted
