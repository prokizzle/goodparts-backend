# 016 — Part correction precedence

## Decision

Apply the persons precedent to parts (GOO-661). Keep identity aliases on the part;
rename and merge retain replaced names, and merge undo restores the metadata from
its snapshot, including snapshots made before these columns existed.

`set_part_overrides(part_id, role_category, description)` sets both field overrides;
null/blank description clears that override, and null role releases the stored role
for the next model update. The RPC derives ownership from auth.uid(), bounds the
text, and exposes no cross-account write. No editor is added in this change.

The worker-only `reconcile_part` verifies entry ownership and performs alias lookup,
field precedence, frequency update and appearance insertion in one transaction.
User mutations and reconciliation share the existing account-write lock. A primary
user override wins a merge; otherwise a secondary user override wins a model value.
Explicit merge description is a user override. Raw transcripts stay verbatim.

Generation loads all corrected parts for that user, without a popularity cap that
could silently drop corrections. JSON frames the roster as data. Roster failures
propagate: a failed stage is preferable to generating against an obsolete model.
Analysis passes the persisted name/role to downstream relationship mapping. The
admin reclassifier filters user-owned roles and rechecks ownership at the write.

## Scope and rollout

Aliases are recorded by new renames/merges. Historical renames have no durable old-name
record to reconstruct; this migration does not guess one. Existing generated prose
is not backfilled. Deploy the additive migration before the worker. This change does not
ship a new client editor.

The deploy order is no longer load-bearing for correctness. An earlier draft of this note
said to finish the worker rollout before exposing the overrides RPC, because an old worker
binary still ran the former direct upsert and would have reverted a correction it could not
see. That is a promise, not a mechanism, and the next binary to reach production would have
had to keep it again. `parts_preserve_user_corrections`, a BEFORE UPDATE trigger, now holds
the invariant at the column: any writer that has not set `app.part_corrections = 'rpc'` for
its transaction has its user-owned `role_category`/`description` and its `name_aliases`
coerced back to the stored values. The four correction RPCs set it; nothing else does, so
old workers, new workers, admin sessions and future backfills are all correct by
construction. It coerces rather than raising: the offending upsert carries a legitimate
frequency/last_seen bump, and ENTRY_STAGES is terminal, so failing the statement to defend
a description would cost the whole entry.

The residual rollout window is the duplicate, not the correction. An old worker that
processes an entry after a rename still mints a part under the old name, because its UPSERT
keys on the exact canonical and knows nothing about `name_aliases`. That is the behaviour
before this migration too — the column does not exist until its first statement — so it is
status quo rather than a regression, and the queue is deliberately not paused for it:
pausing `entry_pipeline` stops transcription completing for every user to protect a
rename-then-journal sequence during one rollout. The duplicate is recoverable by machinery
that already runs — `detect-duplicates` scores pairs on name-word overlap plus role match
blended with embedding cosine over name+description, and a renamed part and its old-name
twin share role and description — and `merge_parts` folds them, aliases included.

The roster block is bounded (`MAX_ROSTER_PARTS`/`MAX_ALIASES`/`MAX_DESCRIPTION_CHARS`/
`MAX_ROSTER_CHARS`). Nothing about a correction is self-limiting — `name_aliases` gains an
entry per rename forever — and every fail-closed stage now prepends this block, so an
unbounded roster is an availability problem rather than a cost one: past the context window
a user's entries fail permanently and they cannot undo it without un-correcting their own
parts. Dropped rows are counted in the block, because a silently truncated list reads to
the model as a complete one.

## Source

[User corrections versus detection](https://github.com/feeling-mindful/feeling-mindful-wiki/blob/main/wiki/concepts/goodparts-user-corrections-vs-detection.md)
sets the redirect/ownership/clear rule followed here.

## Status

Implemented 2026-09-20; validated locally, not deployed.
