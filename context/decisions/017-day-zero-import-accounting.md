# 017 — Day-Zero import: cost lane, dates and provenance

Decided 2026-09-25 (GOO-619, for GOO-606/620/621). The owner delegated the decision; the reasoning
is below so the build can hold to it.

## Context

Day-Zero import lets a new user bring past writing (pasted text, a file, a ChatGPT export) so the
parts map exists before the first take. The GOO-584 spike measured cost and found no way to
record where an entry came from or when it was written. GOO-619 then measured analyzer quality
on imported text: 18–20/30 as it was, 27–30/30 across four runs once `OWN_EXPERIENCE_GUIDE`
shipped in the analyze prompt (#606, #607). The remaining misses are mostly over-interpretation.

Three things in the schema shape the design:
- `entries.created_at` is load-bearing. The feed orders by it, and eight worker stages read it
  for recency (forecast, memory synthesis, rosters, summaries).
- The trial is charged once, at pipeline completion (`chargeTrialOnce` stamps
  `trial_counted_at`), and the daily quota is the `rate_limits` bucket `entries` (50 a day).
- `reconcile_part` sets `last_seen = now()`, and a new part's `first_seen` is its insert time.

## Decision

### 1. Cost: the map-only lane, 50 entries, once per account

An imported entry runs **analyze, part and person reconcile, and embed**, and nothing else. That
is about $0.0115 an entry, so a 50-entry import is about $0.58, against $1.85 on the full pipeline.

The full pipeline is wrong for past writing, not merely dearer. It would send 50 completion
pushes, write reflections and prompts about months-old entries, and feed forecast and memory
synthesis as if everything happened this week.

Cap: **50 entries per import, one import per account.** Worst-case spend on a free user who
imports and leaves stays under $0.60.

### 2. `created_at` keeps its meaning; add `occurred_at`

`created_at` stays the time GoodParts admitted the entry. Repurposing it would silently skew the
quotas, the feed-order invariants and every recency window above.

- Add `entries.occurred_at timestamptz` (nullable): when the writing happened, if the import says.
- Display surfaces order and label by `coalesce(occurred_at, created_at)`.
- `reconcile_part` takes the entry's effective date:
  `first_seen = least(first_seen, effective)` and `last_seen = greatest(last_seen, effective)`.
  A map built from 2023 writing is then never "first seen today".
- An undated import keeps `created_at` and is labelled "Imported" rather than given a date.

### 3. Provenance: a column and a batch table

- `entries.source text not null default 'take' check (source in ('take', 'import'))`.
- `entries.import_id uuid` referencing a new `entry_imports` table
  (`id`, `user_id`, `source_kind` of `chatgpt`, `text` or `file`, `entry_count`, `created_at`).

The batch table carries three things:
- **Undo:** one tap removes an import and everything derived from it. That is the honesty
  backstop if a day-one map is wrong.
- **The cap.**
- **Cost accounting.**

Admission goes through a new SECURITY DEFINER import RPC; clients never insert entries
(GOO-656/657). The RPC:
- **Trial:** stamps `trial_counted_at` at insert, so the import lane never charges the trial.
- **Quota:** uses its own cap, never the `entries` rate-limit bucket.
- **Chat exports: REQUIRED.** Keeps only the user's own turns before anything reaches the
  analyzer. The prompt rule alone is not enough: on the eval's ChatGPT export, where the assistant
  supplies IFS vocabulary, the adopted prompt still took the assistant's parts in 1 of 9 runs.
  Stripping the assistant's turns removes that input entirely.

### 4. Parts from an import are real parts, marked by source

With `OWN_EXPERIENCE_GUIDE` shipped and chat exports stripped to the user's turns, imported
parts are created like any other. They are shown as
coming from the import, and removed with it.

## Consequences

- Needs a migration (`occurred_at`, `source`, `import_id`, `entry_imports`, the import RPC, and a
  `reconcile_part` change) before any UI. It is additive, and old clients never send imports.
- The worker needs an import stage list: analyze, reconcile, embed.
- Open for GOO-620/621: file formats, and how the user reviews the parsed entries before they are
  admitted.

## Build notes (GOO-620 PR 1, 2026-09-25)

PR 1 is the schema alone, migrations 20260926000002 to 20260926000004. Nothing in it is
client-callable.

- **Columns.** `entries` gains `occurred_at`, `source` (default `'take'`) and `import_id`. Three
  NOT VALID checks hold them together: `source` is `take` or `import`, `import_id` is set exactly
  when `source` is `import`, and `occurred_at` is never later than `created_at`.
- **`entry_imports`** also carries a `client_key` for replay. It has RLS on, no policy and no
  privilege for any client role, `anon` included, so only the RPC writes it. `entries.import_id`
  references it with NO ACTION: account deletion still cascades through `auth.users`, and a claim
  that forgot the batch fails with 23503 instead of stranding it.
- **The cap** is an `exists` check under the account lock, never a unique index on `user_id`. The
  claim re-owns batches, so a claimed account can hold two, and the check then refuses a third.
- **`import_entries(source_kind, entries, client_key)`** is the only way an import is admitted.
  - Caps (owner decision, 2026-09-25): 50 entries, one import per account, 5 words to 20,000
    characters per entry, and 200,000 characters per import. The character caps keep the
    "under $0.60" worst case above true for long entries.
  - A size guard, not a cost cap: the entries JSON may be at most 4,000,000 bytes, measured as
    the server renders it (`octet_length(p_entries::text)`) before any entry is parsed. The
    check runs before the stripping, so assistant, system and tool turns count toward it. A long
    ChatGPT conversation can hit it with little user text.
  - A `chatgpt` entry is a list of turns with roles. Only role `'user'` is kept, and a turn with
    no role refuses the whole import. `text` and `file` are single-author writing; a chat
    transcript is always sent as `chatgpt`.
  - `occurred_at` must be a full timestamp with an explicit offset, from 2000 onwards. A date
    alone would be read as UTC and shown on the previous evening west of it.
  - Every entry is validated before any is written, and each is stamped `trial_counted_at` at
    admission.
  - Each entry gets its own `created_at`, 1 ms apart and ranked by `occurred_at`, so the strict
    `created_at` cursor in shipped bundles loses no row.
  - `client_key` is a fresh UUID per confirmed import. A retry reuses it under the same
    `x-goodparts-expected-uid`, and gets the same batch back.
  - Tokens from the ChatGPT connector are refused until GOO-622 builds its confirm gate.
- **GOO-621 client contract.** The rules above bind the client too. Two more follow from the
  byte cap:
  - Drop non-user turns before sending, and keep the role label on every turn that is sent. The
    payload then carries little beyond the user's own words, and the server's strip stays the
    enforced backstop: it still keeps only role `'user'` and refuses a turn with no role.
  - The review step mirrors every cap, the byte cap included, so an import is never refused
    after the user has confirmed it.
- **Dates.** `reconcile_part` follows §2. By owner decision, `reconcile_person` does the same
  for `first_mentioned` and `last_mentioned`. Both keep their signatures. For takes, the last
  date becomes the admit time, and a re-analysis no longer moves it to today. The claim's part
  and person folds keep the older first date and the newer last date.
- **The grant is the switch.** PR 1 grants no client role EXECUTE on `import_entries`. PR 2 adds
  the worker's import lane, picked from `entries.source`, with no migration. PR 3 grants
  `import_entries` to `authenticated` and makes `seed_prompts` count takes only. PR 3 merges
  only once PR 2's worker revision is serving, because merging applies a migration to production
  within minutes, before any manual worker deploy.
