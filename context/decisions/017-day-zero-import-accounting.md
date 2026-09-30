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
  The admit gate's count of takes in flight (GOO-767) names `source = 'take'` as well, so an
  import is never held against a later take either.
- **Quota:** uses its own cap, never the `entries` rate-limit bucket.
- **Chat exports: REQUIRED.** Keeps only the user's own turns before anything reaches the
  analyzer. The prompt rule alone is not enough: on the eval's ChatGPT export, where the assistant
  supplies IFS vocabulary, the adopted prompt still took the assistant's parts in 1 of 9 runs.
  Stripping the assistant's turns removes that input entirely.

### 4. Parts from an import are real parts, marked by source

With `OWN_EXPERIENCE_GUIDE` shipped and chat exports stripped to the user's turns, imported
parts are created like any other. They are shown as
coming from the import, and removed with it.

> **Amended by [020](020-suggest-only-import-sources.md) (GOO-785, 2026-09-30): `journal_export` is
> the exception.** A journal's history is years of private writing, and writing the model's
> reading of all of it straight into `parts` makes that reading the user's map before they have
> agreed to any of it. For that class analyze writes no part; post-enrichment writes part
> *suggestions* instead, and `confirm_part_suggestion` creates the part, dated by the journal,
> only when the user says yes. `chatgpt`, `text` and `file` keep this section unchanged. The
> suggest-only classes are one TypeScript constant, `SUGGEST_ONLY_SOURCE_KINDS`.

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

## Build notes (GOO-620 PR 2, 2026-09-26)

PR 2 is the worker's import lane. It has no migration, changes no generated app contract and
leaves the app alone. With PR 2 deployed and PR 3 not yet merged, no import can exist, and takes
behave exactly as before.

- **The lane.** `processEntry` and `processPostEnrichment` read `entries.source` from the row
  they already fetch. An import runs `IMPORT_ENTRY_STAGES`, which is analyze then
  detect-persons, and then `IMPORT_POST_ENRICHMENT_STAGES`, which is embed alone. Part reconcile
  runs inside analyze and person reconcile inside detect-persons, so this is §1's lane: two chat
  calls and one embedding per entry.
  - The lane is never taken from the queue payload. Every producer and recovery path sends only
    `{entry_id, user_id, generation}`, and `source` never changes after insert. So the first
    admission, `reanalyze_entry`, the abandoned-job sweep, the claim's re-sends, the withdrawal
    park and the stranded-completion sweep all pick the lane again from the row.
  - Embed stays in post-enrichment. The core loop writes each stage's name into
    `entries.status`, and `embedding` is not an `entry_status` value. Both core import stages
    are `ENTRY_STAGE_KEYS` members, so every status an import shows is one that shipped app
    bundles already know.
  - Cleanup is left out, as §1 says; its prompt repairs speech-to-text errors and would echo up to
    20,000 characters back. Mapping is left out too.
  - The trial charge still runs after completion and matches nothing, because `import_entries`
    stamps `trial_counted_at` at admission.
- **Allowlists.** Both import lists name their stages. A stage added to a take list, GOO-763's
  reflection being the first, reaches imported writing only if it is added to an import list on
  purpose.
- **No pushes.** An import sends no completion push and no failure push. All four
  `sendEntryPush` calls are gated: three in `processEntry` and one in the stranded-completion
  sweep. A failed import still shows as failed in the app, and Retry (`reanalyze_entry`) still
  works. `endLiveActivities` is not gated: it still runs for an import on every path that ends
  the card for a take (completion, a stage failure, a missing transcript and the
  stranded-completion sweep), because the app's Lock Screen card counts every entry in flight,
  imports included, and the server's count has to agree with it. The delivery-ceiling failure in
  `drainEntryPipeline` ends no card, for a take or an import; PR 2 leaves that as it was.
- **Recency.** Forecast's mood history and memory synthesis's recent window read takes only
  (`source = 'take'`), since an import's `created_at` is the day it was admitted (the harm in
  §1). Imports reach memory only as similarity echoes. Retrieval returns the date the writing
  belongs to under the existing `created_at` key: `occurred_at` for a dated import, `created_at`
  for a take, and null for an undated import (§2), which every echo formatter shows as undated.
- **Seeding.** The onboarding seed counts takes only, matching PR 3's `seed_prompts`. It no
  longer checks parts. Clients cannot create parts, so every part comes from analysing an entry,
  and a take's parts are already covered by the take check. Parts from an import, including
  parts a crisis re-analysis has orphaned, would otherwise suppress the seed almost every time,
  because the worker drains `entry_pipeline` before `seed_prompts`.
- **Embed fallback.** A 20,000-character import can be past the embedding model's input limit in
  a dense script such as CJK. When the gateway rejects the whole text with a 400 and the text is
  over 8,000 bytes of UTF-8, the stage embeds the longest prefix within 8,000 bytes instead,
  never splitting a character. The 400 counts when its error code is `context_length_exceeded`
  or absent: the live gateway answered the smoke import's 58,215-byte CJK entry with
  `400 type=AI_APICallError` and no code, and a first version that required the code left that
  entry without a vector. A 400 that names another reason, and every other failure, fails the
  stage as before.
- **Deploy gate.** Merging PR 2 deploys nothing.
  1. Confirm production has PR 1's columns: `select count(*) from information_schema.columns
     where table_schema = 'public' and table_name = 'entries' and column_name in ('source',
     'occurred_at')` returns 2.
  2. Deploy with a plain `worker/deploy.sh`, owner-approved. Do not use `--canary`: a canary is a
     second drainer on the production queues.
  3. Confirm that only the new revision serves and drains: 100% of traffic on it, no tag on an
     older revision (a tagged revision inherits `minScale 1`), and instances only on the new
     revision.
  4. Recommended before PR 3: an owner-approved smoke import on a throwaway account at maximum
     size (50 entries, 200,000 characters, one 20,000-character CJK entry). Check that
     `llm_calls.stage` is only `analyzing` or `detecting_persons` for those entries, that every
     embedding is set, and that no prompts, memory, forecasts or pushes appear. Record the cost,
     then delete the account.
  5. Only then merge PR 3. Merging applies its migration to production within minutes.
- **Smoke import (2026-09-26, worker `goodparts-worker-00068-fq4`).** 50 entries, 199,113
  characters, 5 undated, one 19,911-character CJK entry, sent 30 seconds apart as PR 3 will.
  - All 50 were enriched with 0 failures. `llm_calls` held only `analyzing` and
    `detecting_persons`, on `deepseek/deepseek-v4-pro`. No prompts, memory, forecasts, part
    relationships or cleaned transcripts were written, and `trial_entries_used` stayed 0.
  - Cost: $0.473 in chat calls ($0.289 analysis, $0.184 person detection), about $0.0095 an
    entry, plus embeddings, which `llm_calls` does not record and which cost about a tenth of a
    cent here. That is under §1's $0.60.
  - Time: analysis averaged 16.5 s (p95 25.9 s) and person detection 6.9 s (p95 10.9 s). Each
    entry started a mean 15.8 s after its slot opened (p95 39.6 s, max 45.7 s), so no backlog
    built at 30-second spacing and a take would have waited behind at most about one import
    entry.
  - 49 of 50 entries got a vector. The CJK entry did not, because the gateway's 400 carried no
    error code; the embed fallback above now accepts that shape.
  - The account and its 100 `llm_calls` rows were deleted afterwards, as `delete_account` would.
- **Rollback rule.** Once any imported entry exists (`select count(*) from public.entries where
  source = 'import'` is not 0), do not roll the worker back past PR 2. Fix forward, or redeploy a
  revision that includes PR 2. An older worker ignores `source`, so it runs an import through
  all four core stages, every post-enrichment stage and a push per entry. Revoking
  `import_entries` and draining the queues stops new imports reaching it, but three effects
  remain for imports that already exist, for as long as the older revision runs:
  - **Retry.** `reanalyze_entry` never checks `source` and stays granted to `authenticated`, so
    the revoke does not close it. Retry on an existing import sends it through the whole take
    lane, with a completion or failure push. Retrying a failed entry is free, and a rollback that
    follows import failures leaves failed imports on screen, each with a Retry button. Only a
    migration that makes `reanalyze_entry` refuse imports closes this path.
  - **Recency.** Each later take's forecast and memory read imported entries as recent writing,
    and echoes of undated imports carry the date they were admitted (the harm in §1).
  - **Seeding.** An import-only account whose onboarding seed has not run yet stays unseeded:
    PR 3's `seed_prompts` enqueues the seed, and the older worker's check counts the imported
    entries and skips it.

  If a rollback past PR 2 cannot be avoided anyway:
  1. Revoke `import_entries` from `authenticated`.
  2. Confirm that every column of this query is 0:
     ```sql
     select
       (select count(*) from public.entries e
          join public.pipeline_jobs j on j.entry_id = e.id
         where e.source = 'import' and j.status in ('pending', 'running')) as import_jobs,
       (select count(*) from pgmq.q_entry_pipeline q
          join public.entries e on e.id = (public.pgmq_payload(q.message)->>'entry_id')::uuid
         where e.source = 'import') as queued_entry_pipeline,
       (select count(*) from pgmq.q_post_enrichment q
          join public.entries e on e.id = (public.pgmq_payload(q.message)->>'entry_id')::uuid
         where e.source = 'import') as queued_post_enrichment;
     ```
     The job check alone is not enough. `processEntry` marks the job `done` before it sends the
     post-enrichment message, so an import waiting on `post_enrichment` has no pending or running
     job, and the older worker would run every take post-enrichment stage on it.
  3. Deploy the older revision, and accept the three effects above until PR 2 is back.

## Build notes (GOO-620 PR 3, 2026-09-26)

PR 3 is migration 20260926000012. It opens the import to clients and changes neither the worker
nor the app. It merges only after PR 2's deploy gate above: merging applies it to production
within minutes.

- **What opened.** EXECUTE on `import_entries(text, jsonb, text)` for `authenticated`. An
  anonymous session runs as `authenticated`, so an anonymous account may import. That is the main
  flow: import during onboarding, then sign in, and the claim carries the batch. There is no
  `is_anonymous` refusal. The `anon` role, a request with no user session, gets nothing.
  `parse_import_entry` and `entry_imports` stay closed to every client role. The grant is the
  file's last statement, so everything it opens is in place before it lands.
- **Seeding.** `seed_prompts` counts takes only (`source = 'take'`), the same check as the
  worker's seed-prompts stage. An account whose only writing is imported is still seeded.
- **Stagger.** `import_entries` sends each entry's `entry_pipeline` message with a delay of
  30 seconds times its rank minus one, in `created_at` order. The oldest writing goes first,
  undated entries last, and the first message is visible at once; the last of 50 surfaces after
  24.5 minutes. The delay is cast to integer: `row_number()` is bigint, pgmq has no `send` with a
  bigint delay, and plpgsql would report that only on the first call.
  - **What it does for a take.** `pgmq.read` serves visible messages by `msg_id`, two per worker
    pass by default (`WORKER_ENTRY_CONCURRENCY`), and the worker runs one user's messages one at
    a time. Without the delay, a take recorded during an import would wait behind every imported
    entry. With it, a hidden message is not read, so while each import finishes within its
    30-second slot, a take waits for about one import.
  - **What it does not do.** Once an import surfaces, it reads ahead of every take sent after the
    import, even one sent while that import was still hidden, because its `msg_id` is lower.
    Imports that run past their slots therefore pile up, and once they fill a pass's read, every
    later message waits until the backlog clears, other users' takes included. Production
    measured analyze at about 22 seconds and detect-persons at about 10 on average, with p95s of
    73 and 46 seconds (a small sample, of takes): about 32 seconds an import, just over the slot.
    A model of the drain with those latencies put a take recorded 5 to 15 minutes into a
    50-entry import at a median wait of 8 to 88 seconds, but the slowest tenth waited 20 to 23
    minutes. At 45-second spacing the slowest tenth waited about 4 to 7.5 minutes, and at
    60 seconds under 2, for a drain of about 37 or 49 minutes. The spacing is the owner's
    decision (30 seconds, 2026-09-26); see "Left for follow-ups".
  - **A claim during an import.** `claim_anonymous_data` re-sends only visible messages
    (GOO-748). A message still waiting for its slot keeps the anonymous uid. When it surfaces,
    `processEntry` sees that the entry has a new owner and hands the message over
    (`requeueEntryPipeline`), as it does for a leased message. The claim needs no change.
  - **A withdrawal during an import.** The worker confirms a collection withdrawal only when the
    account's queues are empty, hidden messages included. A withdrawal made during an import is
    therefore confirmed only after the last message has surfaced and been parked: up to about
    25 minutes for 50 entries. `reinstate_account_processing` re-sends parked import messages all
    at once, without the stagger. That is a low-priority follow-up.
- **Caps.** Unchanged: 50 entries, one import per account, 5 words to 20,000 characters per
  entry, and 200,000 characters and 4,000,000 bytes per import. The cost bound is unchanged too.
  The owner decides it after the maximum-size smoke test.
- **Accepted exposure.** With no `is_anonymous` refusal, every anonymous sign-in can make one
  50-entry import that neither the trial nor the `entries` rate limit counts. That is about $0.58
  by §1's estimate; a rough estimate made for PR 2 puts it at $0.65 to $0.75 at the caps in
  English, and $1 or more in a dense script such as CJK. The smoke test measures it. The owner
  accepted this on 2026-09-26. Across accounts, the only bound is the auth service's limit on
  anonymous sign-ins and its captcha. `supabase/config.toml` does not describe production (it
  leaves anonymous sign-ins off), and production's values are not recorded in the repo. The
  cost-bound decision after the smoke test should record them here.
- **GOO-621 client contract**, in addition to PR 1's:
  - Call `import_entries` through `withExpectedCaller`, so `x-goodparts-expected-uid` is the uid
    that minted `client_key`. Mint a fresh UUID when the user confirms the import. Retry only
    with that key, under that uid.
  - After a sign-in changes the session, a retry gets `session_mismatch`. Do not import again.
    To learn whether the batch landed and moved with the claim, read the signed-in account's
    entries with `source = 'import'`.
  - Map the RPC's refusal codes in the app. They are listed in the header of 20260926000004 and
    are not in the admit-rejection manifest.
  - The review step mirrors every cap, the 4,000,000-byte JSON cap included.
  - Count takes only (`source = 'take'`) where the app decides whether an account is new. Today
    any entry blocks the `seed_prompts` call (`store/onboardingSeedGate.ts`, and the entry check
    in `store/journalStore.ts`'s seed step), so an import-only account would never be seeded. The
    first-session prompt (`components/journal/firstSessionPrompt.ts`,
    `hooks/useHomePromptOptions.ts`) and the streak and last-entry label
    (`store/journalStoreSelectors.ts`) count every entry too. All of this needs `source` in the
    feed's select. `currentSessionEntryCount` in `supabase/auth.ts` is right to count imports:
    they are data a sign-in could strand.
- **What the user sees.**
  - Every imported entry appears at once, as received, each with a pending job. About one
    completes every 30 seconds, oldest writing first, so 50 entries take about 25 minutes, longer
    when a stage is slow.
  - A take recorded meanwhile waits for about one import while imports keep to their 30-second
    slots. When stages run slower, it can wait behind most of the batch (see "Stagger").
  - Imports send no pushes. A failed import shows as Failed, with Retry.
  - The Lock Screen card counts the imports still in progress.
  - The app should show the import's progress, so that a 25-minute drain does not look stuck.
- **Left for follow-ups.**
  - `admin_operations_snapshot` (live in 20260814000002) still counts imports as entries: in
    `entries_7d` and `active_users_7d`, activation, cost per entry, the SLO and latency cohorts,
    and the in-flight and stalled counts. A 50-entry import alone would make about 30 SLO
    misses. It needs a decision per metric, and must land before GOO-621 ships. The skew does
    not wait for GOO-621: once the grant lands, anyone with an anonymous session can call
    `import_entries` directly. Only the ops dashboard reads the snapshot.
  - The web MCP route (`apps/goodparts-web/src/app/mcp/route.ts`) windows and orders entries by
    `created_at`, so an import shows on the day it was admitted.
  - Head-of-line blocking beyond what the stagger covers (see "Stagger"). If the smoke test or
    production shows takes waiting behind imports, the options are a wider spacing, in a
    migration that restates `import_entries`, or a fair read in the worker (round-robin by user
    over the visible messages), which needs no migration. The owner decides whether either has
    to land before GOO-621 ships.
- **Rollback.** A new migration that revokes EXECUTE on `import_entries` from `authenticated`
  stops new imports. Imports already admitted keep draining. PR 2's rollback rule still holds:
  once any imported entry exists, do not roll the worker back past PR 2.

## Build notes (GOO-780, 2026-09-29)

Migration 20260929000001 adds a fourth import class, `journal_export`, for a journal's history
(parent GOO-740). It changes no lane, cap, grant or worker code.

- **Where the class lives.** On the batch, `entry_imports.source_kind`, not on `entries.source`.
  The worker picks its lane from `entries.source` (PR 2), so a new value there would have needed
  a worker change and a deploy gate; on the batch it needs neither. Per entry, provenance is
  `coalesce(i.source_kind, e.source)` over `entries e left join entry_imports i on i.id =
  e.import_id`: `take`, `journal_export`, or the generic seed classes `text`, `file` and `chatgpt`.
- **Accounting.** Unchanged from §3: stamped at admission, never charged, never counted by the
  admit gate, no `entries` bucket. The one-import cap spans every class.
- **Shape.** The text shape; the chat shape is refused. A journal is single-author writing.
- **GOO-714.** Therapy transcripts are not a class yet. `import_entries` refuses
  `therapy_transcript`, and the pgTAP suite asserts that, so GOO-714 has to add its class on
  purpose, with its consent and withdrawal gates.
- **Clients.** No shipped client calls `import_entries` yet. GOO-621's picker must send a
  journal's history as `journal_export`; `file` stays valid, but now means a single-author file
  that is not a journal. A journal sent as `file` is not refused, it is silently read as the
  generic seed, so the class is the client's to get right.
- **Constraint.** `entry_imports_source_kind_known` is added NOT VALID and deliberately never
  validated, following the repo's NOT VALID-only pattern: every existing row already satisfies
  it, and it is enforced on every insert and update.
