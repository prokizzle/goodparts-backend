# 033 — A Visit records the edge it was opened from; a both-sides note is a Visit

**Status: Accepted 2026-10-09** (GOO-1045). Applies to `part_visits` and `create_visit`
(`supabase/migrations/*_visit_source_edge.sql`).

## Context

The system view (GOO-979) opens a part's Visit from a system edge, and opens a read-only both-sides
screen from a polarized pair. Later views (GOO-955) want to say "you visited this pair", so a Visit
has to record the edge it came from. The both-sides screen ends with an optional note. Nick chose
to keep that screen reflection-only for now (2026-10-08), but the note has to be storable when the
app adds the save.

A system edge is a `part_relationships` row: a supportive edge is one directed row, a polarized
pair is the representative row `system_edges()` returns. Edge rows are deleted and re-created often:

- `undo_merge` deletes every snapshot edge and re-inserts it under the same id;
- `merge_parts` and `claim_anonymous_data` delete duplicate and self-loop edges;
- `delete_part` cascades a part's edges;
- single-entry delete (GOO-1040) removes an edge that no evidence supports any more.

## Decision

- **`part_visits.source_edge_id uuid`**: nullable, no default, no backfill. It is the edge id as it
  was when the Visit was saved.
- **No foreign key.** `ON DELETE SET NULL` would lose the link whenever `undo_merge` deletes and
  re-inserts an edge under the same id, and `CASCADE` would delete a person's note. With no FK,
  no edge lifecycle deletes a Visit, and none of the functions that move edges needed rewriting.
- **A Visit follows its edge through a dedupe.** A BEFORE DELETE trigger on `part_relationships`
  moves Visits to the surviving row on the same unordered pair. It maps the endpoints through the
  claim's fold or the merge's snapshot exactly as the evidence trigger does, and prefers the same
  direction. This covers a merge or claim deleting a duplicate edge, and single-entry delete
  (GOO-1040) deleting one direction of a pair that the other direction still holds. Each move is
  logged in a table that is dropped at commit, and an AFTER INSERT trigger moves the Visits back
  when `undo_merge` re-inserts the original id. No survivor leaves the id, which reads as gone.
- **The rule for readers:** join `part_relationships` on `(id, user_id)`; no row means the edge is
  gone. A part Visit's edge must also still touch its `part_id`, because an undo can re-point an
  edge that a Visit saved after the merge was opened from. A both-sides note's pair is its row's
  two parts, unordered: the representative row `system_edges()` returns can be either direction.
  Never show an edge without that join.
- **`create_visit` takes `p_edge_id uuid default null`** as its last argument. The 9-argument
  overload is dropped, not kept, because two overloads make a named PostgREST call that omits the
  new argument ambiguous. Old bundles keep saving through the default.
- **A part Visit** keeps the edge only when it is the caller's row and touches the Visit's part.
  Anything else is **stored as null, never refused**. An edge can vanish while the Visit is open,
  and the person's note must not be lost for it. A refusal would also tell a caller whether
  another account's edge id exists.
- **A self-finding practice** records no edge; an id sent with one is ignored.
- **A both-sides note is a Visit of kind `both_sides`.** It names no part (it is about two parts at
  once), no stance and no label. Its edge is required and must be the caller's polarized row (only
  a polarized pair has two sides); a missing, foreign or non-polarized edge refuses with
  `edge_not_found` (P0002), because the row has nothing else to stand on. The dedupe carry moves it
  only to a polarized survivor.
  The note is optional and sealed like any Visit note (`note_enc`). It cites the one prompt
  `both-sides-note`. The withdrawal gate and the client-key replay apply as for every kind.
- `part_id`'s `ON DELETE CASCADE` is unchanged: deleting a part still deletes that part's own
  Visits. Only the edge link is new, and it never deletes anything.

## Consequences

- Claim, account deletion and export needed no change: they cover `part_visits` by `user_id`, and
  the export writes every column but the sealed ones, so `source_edge_id` is exported. A claim
  that deletes an anonymous edge as a duplicate carries its Visits to the account's edge.
- `list_visits` is unchanged. It still refuses `p_kind => 'both_sides'` and returns no edge column.
  A part's Visit list never carries a both-sides note, because its `part_id` is null.
- **Follow-ups when the app saves a both-sides note:**
  - the app sends `p_kind 'both_sides'`, `p_prompt_id 'both-sides-note'` and the edge id;
  - `visitErrors.ts` classifies `edge_not_found` as gone, not retry;
  - `list_visits` gains the kind and the edge column (GOO-955);
  - the worker vault's `VISIT_KINDS` gains the kind.
- `backend/scripts/definer-require-app.test.mjs` now drops a guarded function that a later migration
  drops and never re-creates from the expected targets.
- `backend/scripts/sql-definitions.mjs` `newestCheckValues` skips a CHECK that names the column only
  as `is [not] null`, which `part_visits_kind_shape` does for stance.
