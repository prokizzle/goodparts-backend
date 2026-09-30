# 020 — Suggest-only import sources: a journal export suggests parts, the user confirms them

Decided 2026-09-30 (GOO-785, parent GOO-740). The owner made the six calls listed under Decision;
the rest was delegated, and the reasoning is below so a later change can hold to it or reverse it
knowingly. Amends [017](017-day-zero-import-accounting.md) §4 for one import class.

Numbered 020 because 018 is taken (the database socket's silence bound) and 019 is
[the unsent-letter addressee](019-unsent-letter-addressee.md) (PR #684).

## Context

017 §4 made imported parts real parts: analyze calls `reconcile_part` for every part it detects,
so an import puts parts on the user's map with no step in between. That is right for the generic
Day-Zero seed (pasted text, a file, a ChatGPT export stripped to the user's turns), where the
point is a map before the first take.

A journal's history is different. It can be years of private writing, up to 50 entries, and a
model reading it will find parts the user has never named and may not recognise. Writing those
straight into `parts` makes the model's reading of a whole journal the user's map, before the
user has agreed to any of it. GOO-780 gave journal exports their own class,
`entry_imports.source_kind = 'journal_export'`, so they can be told apart.

## Decision

1. **Only `journal_export` is suggest-only.** `chatgpt`, `text` and `file` keep 017 §4. The gate is
   one TypeScript constant, `SUGGEST_ONLY_SOURCE_KINDS` in
   `worker/src/part-suggestions/types.ts`, so a therapy session (GOO-713) joins by adding its class
   there. The tables' `source_kind` checks already admit `therapy_session`. 017's build notes and
   `import_journal_export_test.sql` call the future class `therapy_transcript`. Whichever name it
   lands under has to be the same in `entry_imports`, `SUGGEST_ONLY_SOURCE_KINDS` and both
   `part_suggestions` source_kind checks. Otherwise every settle insert for it fails the check.
2. **People stay automatic.** detect-persons still writes `persons` for a journal export. A person
   is someone the user wrote about, not a reading of their inner life.
3. **`parts.triggers` and `parts.beliefs`** (`text[] not null default '{}'`) are added, and confirm
   writes the suggestion's lists onto the part, unioned and capped at 16.
4. **Confirm links the evidence.** `confirm_part_suggestion` calls `reconcile_part` once per entry
   that named the part, oldest first, so `first_seen`, `last_seen` and `frequency` come from the
   journal's own dates (017 §2). A name that matches an existing part, canonically or by alias,
   folds into it, as reconcile_part already does.
5. **The batch's state is derived and owner-readable.** `part_suggestion_run_status`, a
   `security_invoker` view: `pending`, `ready`, `unparseable` or `empty`. No UI in this issue.
6. **What is shown:** confidence at least 0.6, at most 5 per entry, merged by canonical name across
   the batch, no expiry.

### How it runs

- `import_entries` is unchanged. The worker reads the class with `getEntry`'s one join
  (`left join entry_imports i on i.id = e.import_id`) and puts it on `StageContext.importSourceKind`.
- The **core lane does not change**: analyze, then detect-persons, the same `ENTRY_STAGE_KEYS`
  members and `entry_status` values. analyze still writes the title, mood, themes and summary, and
  still sets `ctx.analysis` for detect-persons; for a suggest-only class it skips `upsertParts`.
- Post-enrichment for a suggest-only import runs `[embed, suggest-parts]` instead of `[embed]`.
  suggest-parts makes its own model call with its own prompt (`SUGGEST_PARTS_SYSTEM`); analyze's
  SYSTEM and its eval mirror are untouched.
- suggest-parts settles every entry it handles in `part_suggestion_run_entries` with an outcome
  (`suggested`, `empty`, `unparseable`, `crisis`, `skipped`, `failed`). That row is the idempotency
  key: a redelivery that finds it makes no model call. An unparseable answer writes that row and
  nothing else: zero suggestions, zero parts. A crisis entry is settled without a model call. A
  batch the user dismissed settles its remaining entries as `skipped`.
- `failed` means the text was never read: the model call failed (a 429, a timeout, an outage), or
  the stage's own reads or write threw. A throw is settled as `failed` in a fresh transaction and
  then rethrown to post-enrichment's log, because post-enrichment archives its message either way.
  `failed` is the one outcome a later delivery of the entry replaces (a redelivery, a recovery
  sweep, a reanalysis), so an outage is not recorded for good as "could not read your journal".
  The view counts it as settled and folds it into `unparseable`, with `failed_count` telling the
  two apart.
- Suggestions are merged per batch by canonical name (`unique (run_id, canonical_name)`): evidence
  gains the entry, triggers and beliefs are unioned, confidence keeps the highest. A dismissed
  suggestion is not reopened by a later entry. A suggestion the user confirmed while the batch was
  still running is not reopened either, but a later entry that names it is linked to the confirmed
  part through `reconcile_part`. The user has already said yes to that part, and without the link
  its `frequency`, `first_seen` and `last_seen` would count only the entries settled before the
  confirm. The entry's lists are unioned onto the part and its quote joins the evidence.
- Writes go through `writeUnderEntryOwner` and are fenced on the delivery's generation, as
  reflect-entry's are.

### Storage and access

Three source-agnostic tables in 20260930000002: `part_suggestion_runs` (one per batch),
`part_suggestion_run_entries` (the ledger) and `part_suggestions`. RLS with one owner SELECT policy
each, SELECT granted to `authenticated`, no client DML. Three SECURITY DEFINER RPCs, each revoked
right after its create and granted to `authenticated`:

- `confirm_part_suggestion(p_suggestion_id, p_name default null) returns uuid` — the only path from
  a suggestion to a parts row. `import_entries`' prologue order: `not_authenticated`, connector
  refusal, `assert_expected_caller`, `lock_account_for_write`, `processing_withdrawn`,
  `account_claimed`. An UNKNOWN role on the suggestion does not overwrite the role of the part it
  folds into. Then `suggestion_not_found` (P0002, also for another account's id),
  `suggestion_not_open` (P0001), `empty_part_name` / `invalid_part_name` (22023, for a rename),
  `suggestion_evidence_missing` (P0002, every evidence entry deleted).
- `dismiss_part_suggestion(id)` and `dismiss_part_suggestion_run(run_id)` return the rows closed.
  Same prologue **without the withdrawal check**, as `resolve_prompt` and `list_visits` do:
  declining a suggestion is not collection, and a withdrawn account must still be able to say no.
  This is deliberate and owner-approved (Nick, 2026-09-30), not an oversight: only
  `confirm_part_suggestion` writes to the map, so only it carries the withdrawal check. Do not
  "fix" the dismiss RPCs by adding it; a withdrawn user must always be able to decline.

The claim carries all three tables (20260930000003, restated from `pg_get_functiondef`), repoints
`existing_part_id` and `resolved_part_id` through `_part_fold`, and unions `triggers`/`beliefs` in
the parts fold. After the parts move, it fills `existing_part_id` on an open suggestion that has
none but whose name matches a destination part, by canonical name then alias. The "adds to X" hint
is then right, since confirm would fold into that part anyway.

`merge_parts` and `undo_merge` are restated too (20260930000004, from `pg_get_functiondef`). A merge
unions the absorbed part's `triggers` and `beliefs` onto the survivor, as the claim's fold does. It
also repoints `part_suggestions.existing_part_id` and `resolved_part_id` to the survivor before the
delete, which would otherwise null them. `undo_merge` restores each part's own lists. Its defaults
object gains `triggers` and `beliefs`. Without them, an undo of any merge recorded before these
columns existed fails with a raw `not_null_violation`: `select *` from `jsonb_populate_record`
passes the missing key's NULL explicitly, past the column default. An undo does not point
suggestions back at the restored part, because the snapshot holds no suggestion ids. Deletion follows entries and prompts: everything cascades from `auth.users`;
nothing here is an external artifact, so `deletion_register` is not involved.

## Alternatives rejected

- **Reusing `prompts`** (a `part_suggestion` prompt type). The app's `loadPrompts()` reads every
  open prompt with `limit 20`, so a 50-entry import would push reflect, rename and merge prompts
  out of every shipped bundle's window, and old bundles cannot be changed. `prompts` also has no
  per-batch outcome, which the visible no-op needs, and its payload parser drops triggers and
  beliefs.
- **A new core stage key.** It would move the generated app contract and the `entry_status` enum
  for a stage that needs neither: post-enrichment keys are not statuses.
- **Skipping analyze for journal exports.** analyze writes the summary and mood the journal view
  shows, and detect-persons reads its parts.
- **Making every import suggest-only.** 017's seed exists to give a first map without a review
  step, and the owner kept it.

## Consequences

- A journal export's entries have no `entry_parts` until the user confirms. Anything that expects
  every enriched entry to have linked parts shows none for them.
- One extra model call per journal-export entry: up to 50 per import, on top of 017's cost.
- The rule "source_kind is provenance only; it never picks the lane" (017, GOO-780) now reads:
  it never picks the **core** lane. It picks analyze's part write and the post-enrichment list.
- Deploy order: the migrations apply on merge; the old worker ignores the new tables and keeps
  auto-writing parts for journal exports until `./worker/deploy.sh` runs. No shipped client calls
  `import_entries` yet, so the window is empty in practice; deploy the worker before any client
  sends `journal_export`.
- A batch stays `pending` while any entry of it has no ledger row. That happens when the entry's
  post-enrichment never ran (a superseded delivery, a withdrawal), when the batch lookup itself
  failed before the stage knew its batch, or when the database refused the fallback `failed` write
  as well as the original one. The app should read a long-pending batch as settled, and the future
  UI has to follow this rule wherever it reads `part_suggestion_run_status`.
