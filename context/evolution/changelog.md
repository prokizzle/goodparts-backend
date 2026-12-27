# Changelog

## 2026-11-05 — Worker: glob 14, minimatch 11, Sentry 11.11 with MCP collection off (goodparts-dtt, #1409)

- Dependabot's security PR takes `glob` 13.0.6 → 14.0.3 (GHSA-3g3m-2fjr-6pw4) and `minimatch`
  10.2.6 → 11.0.4 (GHSA-g3hv-75wg-m249), and with them `@sentry/node` 11.8.0 → 11.11.0 (exact).
- Sentry 11.11 adds an `mcp` data-collection category (tool inputs and outputs seen by its MCP
  server instrumentation), defaulting to on. `WORKER_DATA_COLLECTION` names every category so none
  takes the SDK's permissive default (GOO-802, GOO-801); the "names every category" test caught the
  new one. It is set `{ inputs: false, outputs: false }`, like `genAI`; the resolved-baseline and
  PII tests pin it. The worker runs no MCP server, so nothing observable changes.
- Decision 001's current-version lines move to 11.11.0.

## 2026-11-05 — A local Markdown converter for the account export (goodparts-vsjn)

- New `backend/scripts/journal-export-markdown.mjs`: `node backend/scripts/journal-export-markdown.mjs <export.json> <journal.md>`.
  - It reads the vault's opened export (`format: goodparts-account-export`, version 2), the file
    the app's Settings > Export your data or the web export saves, and writes a Markdown journal:
    entries newest first with transcript, summary, parts and people, then parts, part
    relationships, people, insights and memory.
  - Entries sort by parsed time. An import with no `occurred_at` stays undated and sorts last:
    its `created_at` is only the batch's admission time.
  - Insight citations (`[entry:<uuid>]`) become the cited entry's title and time.
  - Node standard library only, no network.
  - It prints counts per section and the vault's `unreadable` count, never content. Its errors name
    structure only; a JSON parse error's message is not printed, because it quotes the input.
  - The Markdown file is created with mode 0600 and never overwrites an existing file.
- Why not a one-off decrypt script: the vault takes only anonymous or OAuth sessions
  (`vault/amr.ts`, decision 031), and the deploy role has no KMS actions. The export path keeps
  decryption in the vault under the account holder's own sign-in.
- Tests: `journal-export-markdown.test.mjs`, synthetic fixtures only.

## 2026-11-05 — Decision 038 is superseded for The Roster v1 (goodparts-f2fl)

- The Roster v1 runs fully on the device: no account, no sign-in, no Supabase call
  (`apps/roster` decision 007). 038 carries a status note pointing there.
- Nothing on the server changes. The two roster migrations, the no-op
  `delete_app_data('roster')` and bind-session's Apple audience stay applied, and go with
  goodparts-x8fz if the project retires.
- goodparts-3gt.1 (withdrawal and security-notice app lists) and goodparts-hso (Google `azp`)
  close as not needed.

## 2026-11-03 — The Roster joins the consent ledger and delete_app_data (goodparts-uxd)

- Migration `…_roster_consent_admission.sql` (decision 038):
  - The five app-registry CHECKs admit `roster`: `consent_disclosures`, `consents`,
    `security_notices`, `processing_withdrawals` and `rights_request_withdrawal_history`.
    `withdrawals_by_app_test.sql` holds them equal, so all five move together.
  - Each CHECK is dropped, re-added NOT VALID, then validated. `lock_timeout` is 1 s.
  - `revoke_consent`, `revoke_analytics_consent` and `delete_app_data` accept `p_app 'roster'`.
    Each body is rewritten in place from `pg_get_functiondef`, so oid, owner, grants and
    settings stay.
  - New `delete_app_data_roster(uuid)` deletes nothing and returns empty rows. The Roster keeps
    its journal on the phone (goodparts-068) and owns no server table. Only `delete_app_data`
    can call it.
- Not changed:
  - No disclosure rows and no copy. A `roster` grant is refused with `unknown_consent_disclosure`
    until its wording is approved.
  - The processing-withdrawal and security-notice RPCs still name four apps, so
    `revoke_consent('collection', 'roster')` is refused with `unknown_withdrawal_app`
    (goodparts-3gt.1).
- `account-deletion-scope.json` lists The Roster with no holds and no columns. It is
  `keepsDataOnDeviceOnly` and not in the GoodParts dialog.
  - The GOO-1100 rule widens to "keeps nothing in the account".
  - An app with no columns must be on-device only, out of the dialog, and say where its data is.
  - The public-page tests cover only apps the delete erases, so the privacy pages need no copy
    about The Roster yet.
- Test: `roster_consent_admission_test.sql` (plan 15).
- Rollout: the migration applies on merge. No client sends `roster` to these RPCs yet.

## 2026-11-02 — bind-session binds The Roster's Apple tokens (goodparts-tqm)

- `bind-session/verify.ts`: `BoundApp` and `BOUND_APPS` gain `roster`, and `APPLE_AUD_APPS` maps
  `com.feelingmindful.roster` (apps/roster/app.json `ios.bundleIdentifier`) to it. The database
  already admitted roster (goodparts-hvp).
- Google: The Roster has no OAuth client yet, so `GOOGLE_AZP_APPS` has no roster entry and every
  Google token is refused for it (`app_mismatch` or `token_wrong_azp`). Its azp entries come with
  its clients, as a follow-up.
- Tests: a Roster Apple token binds and upgrades an asserted session; other apps' tokens are
  refused for roster and the Roster token for every other app (`app_mismatch`); the Roster
  Services ID (`.auth`) is `token_wrong_audience`; the cross-app matrix covers five apps.
- Deploy by hand (clean main worktree, `--use-api`), then a canary bind.

## 2026-11-02 — The Roster's analytics id is held apart from GoodParts' (goodparts-jux)

- `analytics_id_per_app_test.sql` (plan 39) now covers roster: a roster session gets its own id from
  `analytics_identity()`, stored in `public.app_analytics_ids`, not the GoodParts id for the same
  account, and a self-delete registers it for PostHog erasure. No migration: goodparts-hvp already
  admitted roster to the RPC's guard and to the `app_analytics_ids` CHECK.

## 2026-11-02 — An app's sign-in exports the account plus that app only (goodparts-lyu)

- Decision 037 is amended: the export is per app, for every app. Nick decided this on 2026-11-02.
- Migration `…_export_per_app.sql` adds three helpers in `private`. Each is owned by postgres,
  and no API role may execute it.
  - `export_app_scope()` returns null, meaning the whole account, for a token with no app
    claim (until GOO-857) or a `web_exchange` session. Otherwise it returns the token's app.
  - `export_section_class(section)` gives each export section its class.
  - `export_scope_doc(doc, app)` keeps the account sections whole, that app's tagged rows and
    its own sections, adds `scope`, and drops any section with no class.
- `export_account_data()` and `export_account_data_sealed()` pass their document through the
  filter at their return. Each is rewritten in place from `pg_get_functiondef`.
- New `export_scope_test.sql` checks:
  - every section of a full export has a class;
  - the whole-account paths;
  - that no BecomingOne, Shanks, Simple Rituals or Roster token gets a GoodParts section;
  - that no GoodParts token gets another app's section;
  - the tagged-row filter.
- `analytics_id_per_app_test.sql` now reads the per-app ids from the whole-account export.
- GoodParts' in-app export no longer carries Simple Rituals data. The help and `/your-data`
  wording about this has gone to Nick for approval.

## 2026-11-02 — The Roster's sessions bind as `roster` and reach the account RPCs (goodparts-hvp)

- Migration `…_roster_app_admission.sql`, additive only:
  - The app CHECKs on `private.session_apps`, `public.kill_switches` and `public.app_analytics_ids`
    gain `roster`.
  - `private.bind_session_app` accepts `p_app = 'roster'`.
  - The 32 account-wide definer RPCs (GOO-856's second class) admit `roster` in their
    `require_app` guard: account, consents, withdrawals, rights requests, security notices, merge
    claims, export, analytics identity, push tokens, kill switches, deletion. They are rewritten
    in place from `pg_get_functiondef`, as 20261008000130 placed the guard, so only the app list
    changes.
- Every GoodParts-only RPC and every GoodParts table still refuses a Roster token.
  `app_rpc_matrix_test.sql` and `app_scope_policies_test.sql` gain a `roster` column;
  `claim_carries_roster_test.sql` covers the bind, the claim path, the analytics id and the CHECKs.
- No `kill_switches` row for `roster`. No Roster client reads the switches yet, and an unread
  `off` row would block capture on launch day. `current_kill_switches('roster')` returns the empty
  set, and the first Roster feature that needs a gate seeds its own row.
- Not yet: the per-app `p_app` lists inside the consent, withdrawal and deletion RPCs. Those land
  with goodparts-uxd (consent) and goodparts-4q1 (delete and export). bind-session's audience map
  is goodparts-tqm.
## 2026-11-02 — The Roster's pipeline runs on the phone; PCC writes the weekly episode (goodparts-pgx)

- New decision [039](../decisions/039-roster-on-device-pipeline.md), from the GOO-1119 findings
  (Nick, goodparts-068): on-device extraction and roster-assisted linking into protected local
  SQLite; the weekly episode on Private Cloud Compute when entitled, otherwise on the phone. Nick
  applies for `com.apple.developer.private-cloud-compute`. Overnight runs are tested in
  goodparts-eqg, with app open as the fallback.
- Rejected: the cloud worker with name stripping, because note content would still reach us.
- Supports "never readable by us". "Never leaves your phone" waits on backups, sync and PCC being
  checked.
- Docs only. GoodParts' server pipeline (036) is unchanged.

## 2026-11-02 — The Roster joins the shared backend as its fifth app (goodparts-3sb)

- New decision [038](../decisions/038-roster-fifth-app.md): The Roster runs on the same Supabase
  project, scoped by the `app` claim `roster`, not a separate project. Accepted trade-off: a breach
  of the project reaches every app; nothing extra is spent. 037 applies in full.
- The pipeline stays undecided until GOO-1119 reports (goodparts-068). No ad-test gate.
- Docs only: no migration, no app code. Root `CLAUDE.md` names The Roster.

## 2026-11-01 — The SQL-raised guard prompt is sealed before its transaction commits; /vault/v1/prompts reads text_enc alone (goodparts-fkq)

- `sealing/seal-pending-prompts.ts`: `sealPendingPrompts(tx, owner, keys, { source? })` reads the
  owner's prompts with plaintext and no sealed copy in `text` or `payload` (the sweep's predicate,
  each column on its own), under the account lock, and writes the missing `text_enc` or
  `payload_enc` (the payload as its jsonb text, the bytes the sweep seals) by coalesce, so a copy
  already present and a sealed-only column are kept, and `key_version`; a row under another version
  is left to the rekey. Two callers, both on the transaction that left the plaintext:
  `upsertPersons` after the mentions, by `source = 'relationship_guard'`, so the prompt
  reconcile_person (v1) or reconcile_person_sealed raised carries its sealed copy at commit (found by
  what they are: v1 returns no id); and the rename drain's `planAndApply` after
  `writePlaintextPropagation`, whose rewrite of a person's name inside an open prompt's `text` had
  seal guard rule A null `text_enc` until the post-commit sweep (Copilot, #1328). The drain loads the
  owner's keys before the account lock (`AsyncDeps.sealEnabled`, from `RenamePropagationDeps.seal`).
  Nothing the worker opened reaches a plaintext column; with sealing off or keys unavailable nothing
  is read and the plaintext stays for the sweep, where the vault, opening under the same keys, could
  not have shown it either. No migration: the two SQL functions are unchanged.
- Every other writer of `prompts.text` or `prompts.payload`, audited in #1328: the submit and
  resolve RPCs set status and answered_entry_id only; the claim re-owns the row and keeps its sealed
  values (rule B); `scrub_entry_artifacts` deletes open prompts and rewrites settled ones only;
  `propagate_person_rename` is unreferenced since the propagation switch (20261025000300); the
  payload, source and source_entry_id backfills ran once at migration time; the prompts triggers
  write source, source_entry_id and updated_at. The worker's TypeScript inserts seal in the insert
  (goodparts-cje); its other prompt statements delete.
- Only those two SQL functions raise prompts. The cje entry below names `delete_person` and a rename
  raise among the SQL raisers; `delete_person` deletes open prompts and `rename_person_sealed` writes
  none.
- `PROMPTS_SELECT` loses `text`, and `M1_DEFERRED_COLUMNS` goes: `M1_REVOKED_COLUMNS` is all 56
  again, so GOO-1036's M1 may revoke `prompts.text` with the rest. The vault answers a prompt's text
  from `text_enc` alone, as it does every other column since goodparts-b7f. A prompt written while
  the owner's keys cannot be loaded reads as null text until the sweep seals it, as on every table.
- Tests: the helper's unit test (select shape with and without a source, coalesce in the update,
  sealed values open to the stored text and payload, a null payload and a null text, nothing
  pending, sealing off); an integration test drives a splitting mention through `upsertPersons` in
  apply and shadow mode and shows the guard prompt sealed at commit and the sweep listing nothing;
  the drain's integration test renames a person inside an open prompt and reads its `text_enc` back
  open to the new text, `payload_enc` kept, the sweep listing nothing; the vault select and M1 guard
  tests follow the list. Deploy: one worker image
  (`backend/worker/deploy.sh`); before it, no open prompt may have a null `text_enc`.

## 2026-11-01 — Every worker prompt writer seals the text in the insert itself (goodparts-cje)

- `sealing/prompt-insert.ts`: `insertPromptSealed(tx, keys, prompt, { unless })` writes one prompt.
  With keys: `text` and `payload` beside `text_enc`, `payload_enc` and `key_version` in the one
  insert, so the sweep's predicate `(col is not null and col_enc is null)` never lists the row and a
  reader opening `text_enc` finds it from the first read. Sealing off: plaintext alone, as before.
  The helper applies no taint rule: each site keeps its own (GOO-1146 B3; Nick, 2026-10-20), so the
  disambiguation writers still store the plaintext built from stored names and withhold only the
  model's reason. The caller's `unless` subquery keeps the writers' one-statement `where not exists`
  guards; the caller gets null when that guard found a row.
- All seven TypeScript writers go through it: suggest-prompts (the enrich/gap_fill set, the quote-back
  reflect, `insertCategoryGapPrompt`), seed-prompts, analyze's `queueLabelDisambiguation`,
  `replaceOpenRenamePrompts`, `replaceOpenPersonDisambiguations` and `replaceOpenPartDisambiguations`.
  Each stage loads the keys (`loadNameKeys`) before the account or profile lock its transaction
  takes and releases them in a `finally`; the writers take the keys as a parameter.
- Why: suggest-prompts and seed-prompts inserted plaintext and left the sealer to add `text_enc`
  after the job, and the app's realtime subscription on `prompts` reloads on that very insert, so the
  1.0.4 store builds met a row inside the window (goodparts-e6v, #1310, #1311). `PROMPTS_SELECT`
  still carries `text` as the fallback: the SQL raisers (`reconcile_person`, `delete_person`, the
  rename raise) write plaintext prompts too, and goodparts-fkq moves them over before the fallback
  and `M1_DEFERRED_COLUMNS` go (it blocks GOO-1036).
- Tests: the helper's unit test (dual, plaintext, sealed-only, withheld, guard); the sealer
  integration test inserts a dual-written prompt through the real guard and shows the sweep lists
  it as nothing while the fixture's plaintext prompt still seals. Deploy: one worker image
  (`backend/worker/deploy.sh`), no migration.

## 2026-11-01 — /vault/v1/prompts carries the plaintext text as the fallback for an unsealed row (goodparts-e6v)

- suggest-prompts and seed-prompts insert `prompts.text` in plaintext and the sealer seals it after
  the job. The app's realtime subscription on `prompts` reloads on that very insert, inside the
  window, and since P4 (goodparts-b7f) `PROMPTS_SELECT` named only `text_enc`: the sealed codec
  falls back to the plaintext when there is no sealed value, and that plaintext was not selected,
  so the route answered 200 with `text: null`. The 1.0.4 store builds crashed Home on it (#1310 is
  the app side).
- `PROMPTS_SELECT` now carries `text` beside `text_enc`, so the codec's fallback has a value, and
  `select-columns.ts` gains `M1_DEFERRED_COLUMNS` (`prompts.text`): M1 must leave that one granted
  to `authenticated` until goodparts-cje seals prompts at write, which then removes both. The M1
  unit and integration guards hold every other select to the revoked set as before.
- Route test: a prompt row the sealer has not reached, read through the sealed codec with a fake
  PostgREST that answers only the selected columns, comes back with its text. Deploy: one worker
  image (`backend/worker/deploy.sh`), no migration.

## 2026-11-01 — goodparts-web sessions can bind to goodparts: evidence `web_exchange` (goodparts-m2m)

- GOO-857 gate G1. goodparts-web signs in through Supabase's hosted OAuth or an email link and
  finishes in its own `/auth/callback`, where the server exchanges the PKCE code for a session. The
  browser never holds a provider id_token, so bind-session had nothing to verify and web sessions
  stayed unbound. Under enforcement the web export (GOO-900) and the consent page would be refused.
- `20261101000100_session_apps_web_exchange.sql`: the `session_apps` evidence CHECK gains
  `web_exchange` (one ALTER, NOT VALID, then VALIDATE), and `private.bind_session_app` takes it for
  `goodparts` only, with no token fields. It refuses an anonymous user (`anonymous`) and a session
  created more than 60 s ago (`session_too_old`), so only the session an exchange has just minted
  binds. The row is verified and final: no upgrade, and another app's row is `conflict`.
- Unchanged: the access-token hook (it stamps `web_exchange` as is), the bind-session edge function
  (it never sends it; no deploy), `session_apps_immutable`. `public.bind_session_app`'s comment now
  names goodparts-web's server as its second caller.
- The callback that sends `web_exchange` is the next PR, after this applies in prod.
- `session_apps_web_exchange_test.sql`, 18 tests. Local `db reset` and full pgTAP: 260 files, 6320
  tests, PASS.

## 2026-10-30 — Supabase logs kept 90 days, CloudTrail 400 days (GOO-916)

- `scripts/supabase-log-archive.mjs` copies the previous UTC day of every Supabase log source to
  `s3://goodparts-audit-logs-063331380238/supabase/<source>/<day>.json.gz` through the Management
  API's read-only logs endpoint, lists each object back at the size sent, and writes empty days too.
  `check` lists yesterday's objects and fails on a missing or empty one: the alert for a day the
  archive never ran. `backend-log-archive.yml` runs them at 05:30 and 17:30 UTC on the self-hosted
  Linux pool. `scripts/s3-sigv4.mjs` signs the S3 requests with node:crypto, pinned to the S3
  documentation's worked example; no AWS SDK in `backend/scripts`.
- The bucket (SSE-S3, versioned, public access blocked, TLS only) expires `supabase/` at 90 days and
  moves `cloudtrail/` to Glacier Instant Retrieval at 90 days and expires it at 400. The trail
  `goodparts-management` (multi-region, management events read and write, KMS included, log file
  validation) started 2026-10-30 23:22 CDT; it is the prerequisite the decision-031 alarm rules
  were missing. Created by a temporary scoped user from `iam-bootstrap`, deleted the same day. The
  archive's own IAM user can PutObject and ListBucket under `supabase/*` only (rotation bead
  goodparts-bij).
- Nick chose the daily copy over the native log drain ($60 a month) and a GitHub failure over a
  Sentry cron monitor, both at no cost. Runbook gap 8 is closed; the evidence table, the recipe and
  `vendor-erasure-coverage.md` say where the copies are. The privacy page's "Security and access
  logs: kept 90 days" line follows in its own PR once the first day is actually kept.

## 2026-10-30 — Where to send legal notices, with E-SIGN consent (GOO-914)

- `consents.kind` and `consent_disclosures.kind` admit `legal_notices` (CHECKs dropped and re-added
  NOT VALID, then validated). The 2026-10-30 disclosure is registered with its text hash.
- New `private.notice_contacts` (user_id, app, email, consent_id, set_at), one address per account,
  GoodParts only for now. RLS on, no client or service_role grant. The address is stored trimmed
  and lower-cased; the CHECK is the app's own test.
- New `set_notice_contact`, `my_notice_contact`, `clear_notice_contact`: SECURITY DEFINER, bound to
  the claim's app, refusing connector tokens, asserting the expected caller, granted to
  authenticated. Saving records a `legal_notices` consent on the ledger's rules (published,
  unretired disclosure; matching hash; idempotent client key; the consents rate limit) with
  evidence `{email_sha256}` only, revokes the previous one, and stores the address. A processing
  withdrawal neither refuses nor revokes it: a breach notice is owed regardless.
- Splices: both exports carry `notice_contact`; `delete_app_data_goodparts` revokes the consent and
  deletes the address; `claim_anonymous_data` moves an anonymous address unless the destination has
  its own; `retain_consents_on_user_delete` strips `email_sha256` as it strips `ip`.
- The hash lives only as long as the address: every path that deletes the address (a new one,
  turning it off, the GoodParts delete, the claim, the account delete) strips it from the consent it
  revokes. `clear_notice_contact` refuses a claimed anonymous session (28000 `account_claimed`), as
  `set_notice_contact` does, so a stale token cannot turn the destination's notices off (review).
- Registries: claim, delete, export, retention, session-apps, RPC matrix, grant surface, definer
  coverage, and `account-deletion-scope.json`. New pgTAP `legal_notice_contact_test.sql` (41).

## 2026-10-30 — One shared sign-in, no cross-app data use (GOO-850)

- New decision [037](../decisions/037-no-cross-app-data-use.md) amends 021 Q2. The apps keep one
  shared sign-in and use no data across apps, so link-time consent is dropped (Nick, 2026-10-08).
  A future feature that uses one app's data in another must ship with its own consent kind in the
  consent ledger, per (uid, app), and a server-side check before the first read.
- Docs only: no migration, no consent kind, no UI.
## 2026-10-30 — The connector's disclosure log and each analysis call's provider (GOO-894)

- New `private.mcp_disclosures` (user_id, tool, entry_ids, at): one row per MCP connector call
  that returned journal data. RLS on, no client or service_role grant. `entry_ids` holds the
  entries whose content went out, at most 1000 (the analytics tools read up to 999); empty for
  derived-only tools.
- New `public.record_mcp_disclosure(p_tool, p_entry_ids, p_read_started_at)`, the only writer.
  It is SECURITY DEFINER with the `require_app('goodparts')` and `refuse_dead_connector()`
  guards, and is granted to authenticated. It writes `auth.uid()` and refuses a session without a
  `client_id` claim (42501 `connector_only`), so goodparts-web needs no service key for it. It is
  fenced like `record_edge_llm_call`: `lock_account_for_write`, then 40001 `data_deleted` when
  `goodparts_data_deleted_at >= p_read_started_at`. A read that raced `delete_app_data` neither
  writes deleted entry ids back nor returns their content: the tool fails.
- Both exports gain `mcp_disclosures` ({tool, entry_ids, at}) and `analysis_providers` (from
  `llm_calls`: entry_id, stage, provider, region, model, created_at). They are anchored splices
  before the simplerituals line, so `export_account_data_sealed` stays equal.
- `delete_app_data_goodparts` deletes the log. The account delete cascades it.
  `purge_expired_rights_records` deletes rows older than `retention_identifier_window()`
  (24 months) and counts them as `mcp_disclosures`.
- `llm_calls` gets trigger `llm_calls_provider_present` (BEFORE INSERT OR UPDATE OF provider,
  23514 on a null provider). The 10 old null rows (2026-08-10..14, counted read-only on prod)
  stay. Not `CHECK ... NOT VALID`: that is checked on every update of an old row, so
  `claim_anonymous_data`'s `set user_id` would fail on one and roll the claim back. Every writer
  already names a provider: the worker, `record_edge_llm_call`'s three edge functions and
  `record_transcribe_egress`. The snapshot's `llm_attribution_broken` can no longer fire on a new
  row. Its three tests disable the trigger inside their own rolled-back transaction.
- Worker: `buildLlmCallRow`'s provider and `LlmCallRow.provider` are `string`, not optional. A
  `@ts-expect-error` test fails to compile if that loosens.
- Registries: the definer coverage list, the grant surface, the app RPC matrix (61 → 62), claim
  `_excluded` (anonymous accounts hold no connector session), the delete_app_data map, export
  coverage (`llm_calls` moves to exported), the retention sweep's list and the
  account-deletion-scope manifest (plus the app copy). New `mcp_disclosure_log_test.sql` (29)
  and `claim_keeps_null_provider_rows_test.sql` (4).

## 2026-10-30 — The web export removes its own fresh account in one locked transaction (goodparts-5mw)

- New `remove_fresh_web_export_account(uuid) returns boolean`, service_role only, by grant and by
  operator_delete_account's body guard. It takes `lock_account_for_write`, then the `auth.users`
  row `FOR UPDATE`, re-checks "no profile, no entries, created within
  `web_export_fresh_account_window()` (15 minutes)", and deletes through `delete_account_core`.
  Those are the retention sweep's steps. It returns false and changes nothing for an account that
  fails the re-check, or one that does not exist.
- Closes the residual race from #1242's security review: goodparts-web read the two facts and
  deleted with `auth.admin.deleteUser` as three requests, so a write landing between them was
  cascaded away. The admin path also skipped the residue register and the `llm_calls` purge.
- Not client-callable, so no `private.require_app` and no definer exempt entry.
- `remove_fresh_web_export_account_test.sql` (15): the fresh account goes; a profile written after
  the route's reads, an entry, or an older account keeps it; the guard and grants hold; and a
  second session (dblink, connected over the server's address) waits on a writer holding the
  account lock. Without the lock, that case and the definition check fail.
## 2026-10-30 — The claim merges Simple Rituals' rows (SIM-248)

- `claim_anonymous_data` now carries `app_simplerituals` instead of leaving it to the source's
  deletion. rituals and completions have composite keys, so each table is merged, not re-owned:
  - rituals: the destination wins an id clash, as the client merge does. The source's other
    rituals go after the destination's last position in their `time_of_day`, in their own order.
  - completions: a shared window keeps the destination's ids, appends the source's new ones
    deduped. When that changes the destination's ids, `updated_at` moves to
    `greatest(both, clock_timestamp())`, so the app's compare-and-swap on `updated_at` fails on a
    read from before the claim; otherwise it is the later of the two. The source's other windows
    move. The claim locks the source's windows `FOR UPDATE` first, and merges in one
    `INSERT ... ON CONFLICT DO UPDATE`, so neither a source write nor a destination insert racing
    the claim is lost. The test proves the race through dblink when the image has it.
  - profile: the destination's row stays. The source's moves only when there is none.
  - The source's remaining rows are then deleted.
- An anchored splice before step 5. No new function, grant or raise.
  `claim_covers_every_account_fk_test` moves the three columns from `_excluded` to `_handled`.
- The client-merge residue goes through the existing `create_merge_claim` and
  `delete_claimed_anonymous_accounts` pair, which already admit a Simple Rituals session. The new
  test proves it. The client wiring is a follow-up bead. No release build of Simple Rituals runs on
  Supabase, so nothing live reaches the new statements.

## 2026-10-29 — The appearance read carries the entry's created_at (goodparts-izw)

- `APPEARANCES_SELECT` embeds `entries!inner(source,occurred_at,created_at)`. `entries.created_at`
  is a plain timestamp with no sealed copy, and M1 does not revoke it, so the select-column guard
  and the M1 grants test pass it as they pass `occurred_at`. The vault hands the embed on as read.
- Old apps ignore the extra key. New apps read it as `entryCreatedAt` (see the app changelog).

## 2026-10-29 — Writers held to a rotated user's live key versions (GOO-1136 PR3, encryption)

- A new BEFORE trigger on the 13 sealed tables, `zzz_key_version_floor`, refuses with `40001
  stale_key_version` a write that puts sealed bytes under a version older than the user's current
  one. That means an INSERT with a `key_version`, or an UPDATE that changes it or a sealed value.
  A plaintext edit of a row still under the old version is not refused, and neither is the claim's
  own re-own. It runs after `zz_seal_guard` and only raises, so the two trigger-order tests now
  allow it there.
- The five sealed name writers (`reconcile_part_v2`, `reconcile_person_sealed`,
  `rename_part_sealed`, `rename_person_sealed`, `merge_parts_sealed`) call
  `private.assert_bidxs_cover_live` after the account lock. It refuses with the same code a
  blind-index list shorter than the user's live versions. A null or empty list (no keys: the
  plaintext path) is not checked. Each function is its live definition plus that call, with grants
  unchanged.
- Both apply only once a rotation has settled: `private.rotation_settle_window()`, 15 minutes after
  `rotated_at`, equal to the worker's `USER_REKEY_RETIRE_AFTER_MS`. Inside that window a worker
  may still cache the old current version, and neither pipeline stage retries 40001.
- Review fixes (Sentry and Copilot on #1259):
  - Inside the window the floor is the oldest live version, not none, so a second rotation never
    reopens a version already retired.
  - Both lookups read `clock_timestamp()`, not `now()`. A writer whose transaction began before the
    boundary but got the lock after a retirement is held to the floor in force when it writes.
  - `undo_merge` restores a pre-rotation snapshot under the version it was sealed with, while that
    version is live (`app.snapshot_restore`, transaction-local; spliced after its lock). The user
    rekey reseals the restored rows, and retirement waits until no row uses the version. A snapshot
    under a retired version is still refused.
- No user has a rotation, so nothing changes today. Deploy after the GOO-1136 worker (PR2).
  Before step 15 the vault must refresh its cached versions on `stale_key_version`, since its
  plaintext fallback ends then (PR4).
## 2026-10-29 — bind-session judges GoodParts Apple tokens by their nonce (goodparts-6dg, ADR 022 D3)

- A raw nonce in the request beside a GoodParts Apple token with no `nonce` claim is 403
  `nonce_missing`. GoodParts 1.0.4 always sends the nonce it hashed for Apple, and Apple always
  echoes the hash, so that shape is never a genuine 1.0.4 sign-in; builds before 1.0.4 send no raw
  nonce at all.
- A token with neither raw nonce nor claim (a build before 1.0.4) still binds, now logged
  `apple_nonce_absent` with the uid, until the function's `APPLE_NONCE_REQUIRED_APPS` names
  `goodparts`; then it is 403 `nonce_required`. The variable starts unset. ADR 022's D3 amendment
  records the rules, the spoofing bound and when to flip the switch.
- Shanks, BecomingOne and Simple Rituals Apple paths are unchanged.
- No runtime signal exists to key on instead: the client sends no version in the body, headers
  or JWT, and `x-client-info` is supabase-js's version, the same pin in 1.0.3 and 1.0.4.
- Edge functions deploy by hand: `supabase functions deploy bind-session --use-api` from a clean
  main worktree after the merge, canary-checked.

## 2026-10-29 — The worker rotates a user's key and rekeys them (GOO-1136 PR2, encryption)

- `scripts/rotate-user-key.ts --user <id> --from <n> --confirm` (operator, worker host only, no npm
  script) writes version n+1 into the user's DynamoDB key item (`Keyring.rotate`, conditional on
  an active record still on n), then `record_key_rotation`, which registers a `user_rekey`.
  Running it again with the same `--from` is safe.
- The deletion drain runs `user_rekey` (a new key kind, under the sealing gate and the key
  backoff). Every pass, it reseals each row still under an older version whole under the current
  one, sealed-only values included, and pending events' names: the old name and a person
  rename's destination (`new_name_enc`). Once 15 minutes have passed since the rotation (the
  keyring cache lifetime plus margin), it also reseals merge snapshots
  and embedding hashes, then retires the old version: `record_key_retired` first, then the wrap
  leaves DynamoDB.
- A name that collides across versions is refused (`user_rekey_duplicate`, table only), and the
  rekey is charged. A value that does not open under its own version is refused too
  (`user_rekey_refused`). Neither is possible today; both block the retirement for an operator.
- The sealer preloads older key versions before the account lock and defers a row whose version
  it cannot load (`key_not_preloaded`) instead of calling KMS under the lock.
- `resealSnapshotsWith` is the claim snapshot pass's loop, now shared with the user rekey. The
  claim's behaviour is unchanged.
- Safe to deploy before PR3. Nothing rotates until an operator runs the script.

## 2026-10-29 — A rotated user's live key versions, recorded (GOO-1136 PR1, encryption)

- `private.user_key_state` holds, for each user ever rotated, the version new values seal under
  and every version still live. Version numbers only: DynamoDB keeps the keys. No row means
  version 1 only, which is every user today, so no write changes yet. PR3 holds writers to it.
- `record_key_rotation(user, from, to)` (service_role) records N to N+1 and registers a
  `user_rekey` row (ref `<user id>:<from>`) in `vendor_erasure_inbox` in the same transaction.
  A retry is accepted; a skipped or stale version is refused (`key_rotation_out_of_order`). It
  takes the account lock (a first rotation has no row to lock) and a key-share lock on the
  `auth.users` row, so concurrent rotations record once and a delete cannot orphan the row
  (`key-rotation-race.integration.test.ts`, two real sessions).
- `record_key_retired(user, version)` (service_role) drops an old version under the account lock,
  and refuses while any `key_version` table row or pending `name_events` name still names it
  (`key_version_in_use`), or when it is the current version. The event check covers the old name
  and a rename's destination (`new_key_version`, 20261026000100), both keyed to `key_user_id`.
- No foreign key to `auth.users`: the content_key trigger removes the row when the account is
  deleted. Its `user_id` is assigned to the account in the deletion coverage list and
  `account-deletion-scope.json` (and the app's generated copy).
- `delete_account_core`'s residue count leaves out `user_rekey`, as 20261017000050 left out the
  other key kinds: an anchored splice of the live body that refuses unless the filter is there
  exactly once.
- Safe before any worker: nothing calls these until the GOO-1136 worker PR.

## 2026-10-29 — The vault reads and writes sealed values only (goodparts-b7f, step 15 P4)

- Worker, `vault/queries.ts`: no select list names a sealed plaintext column or
  `canonical_name` any more; every content column is read from its `_enc` sibling with
  `key_version`. `canonical_name` on parts and persons is derived from the opened name by the
  codec (`RowShape.canonicalNameOf`, the SQL's twin in `crypto/canonicalize.ts`). The lists are
  registered in `VAULT_SELECTS`; `vault/select-columns.ts` parses a PostgREST select (embeds
  included) and holds `M1_REVOKED_COLUMNS`, the 56 columns M1 revokes.
- `vault/sealed-call.ts`, `writes.ts`, `name-edits.ts`: the plaintext twin calls are gone.
  Keys off or unavailable is 503 `upstream_unavailable` (logged and reported `keys_unavailable`,
  nothing written); a stale refusal is tried once more and then passed on as 409; a bug-signal
  code (`sealed_form_incomplete`, `sealed_transcript_mismatch`) is passed on at once. A roster
  row the vault cannot read from its sealed value is `part_not_found` / `person_not_found` /
  `suggestion_not_found`, as the RPC would answer. The import replay probe asks
  `import_entries_sealed` in its plaintext form (null key version, nothing sealed), which writes
  nothing. A letter's take is read once per sealed attempt for both the addressee decision and the
  failed take's version.
- `sealing/opener.ts` is unchanged: its plaintext fallback serves the pipeline's reads, which
  run as `service_role` and are untouched by M1. Removing it is an M3 prerequisite with its own
  outage design (decision 031, this PR's note), not a P4 change.
- Proof under M1's grants: `vault-m1-grants.integration.test.ts` revokes the 56 columns from
  `anon`/`authenticated` in a rolled-back transaction, grants the rest, and runs every
  `VAULT_SELECTS` list as `authenticated`; a plaintext column is refused 42501 in the same run.
  `no-plaintext-twins.test.ts` pins each sealed RPC's twin name absent from the write sources.
- The two vault integration fixtures that seeded plaintext-only roster rows now seal them, as
  every production roster row is (0 unsealed names on 2026-10-29).
- Left in place, on purpose: `reconcile_person` v1 (worker, `PERSON_RECONCILE_MODE=apply`) is a
  live path, so it stays until M3 (B5 resolved: an M3 prerequisite, not a P4 removal);
  `stages/analyze.ts`'s `openedName ?? stored.name` consumer fallback and `claim-reseal.ts`'s
  `canonical_name` run as `service_role`, which M1 does not revoke.
- Ships with a worker deploy, which Nick approves; the vault's writes refuse 503 on a worker
  whose keys are off, so the deploy follows the keys-on check in `backend/worker/aws/README.md`.
- Review fixes (bot threads on #1253):
  - Confirming a suggestion into a part sealed before a rotation was refused `stale_key_version`
    (409) every time: the form went under the current version. The vault now tries the current
    version first, as a new part needs, then each older loaded version on `stale_key_version`,
    so the SQL's own match decides (`olderVersions`). Integration test: a v1 part, a v2
    suggestion.
  - A row version the keyring cannot give is `KeysUnavailableError`, logged and reported as
    `keys_unavailable`. A transport 503 is passed on as it is.
  - With sealing off, a sealed value with no plaintext beside it is 503, not a 200 with the field
    null (`sealingOffCodec`).
- Seal at the source (the B/C threads; Nick chose this on 2026-10-29). A rename or merge right
  after a confirm, or of a row the sealer had not reached, found no sealed value to read and was
  refused `part_not_found`:
  - Migration `20261029000500_part_create_seals_aliases.sql`: `reconcile_part_v2` and
    `confirm_part_suggestion_sealed` take `p_name_aliases_enc` (default null, outside the sealed
    form, so the worker before this deploy keeps working). A new part stores it under its name's
    key version; an existing part's list is untouched. Both are spliced from their live
    definitions, so GOO-1136 PR3's `assert_bidxs_cover_live` call stays. Old signatures dropped,
    grants and comments carried over.
  - `stages/analyze.ts`, `stages/suggest-parts.ts` and the vault's confirm send the new part's
    list sealed (`"[]"`).
  - `vault/sealed-call.ts` `readSealed`: when a name edit's row has no sealed copy yet, the vault
    runs `sealUser` for the caller (each chunk under the account lock, 5 s budget) and reads once
    more. It never reads plaintext: a failed seal (KMS, the key table) is 503 `keys_unavailable`,
    a held lock is 503, a shredded account is 410. `index.ts` passes `sealUser` as `sealOwner`.
  - Integration tests (`vault-on-demand-seal.integration.test.ts`): confirm, then rename and merge
    with no sweep between; confirm of an unswept suggestion; rename of an unswept part; a KMS
    refusal during the seal answers 503, writing nothing.

## 2026-10-29 — The look-back push's opt-in, marker and claim (GOO-603 AC4)

- `supabase/migrations/…_part_month_push.sql` (additive; every account starts opted out):
  - `profiles.part_month_push boolean not null default false` and `parts.month_push_sent_at`.
  - `public.set_part_month_push(p_enabled, p_time_zone)`: GoodParts-only definer, pinned to the
    expected caller, refusing connector tokens. It upserts the profile row (nothing creates one at sign-up) and stores a
    valid IANA zone in `profiles.time_zone`; an unknown zone is refused (22023).
  - `private.part_month_ready(part, zone)` restates the app's `partMonthSummary.ts` gate in SQL:
    entries only, one per entry, imports by `occurred_at`, at least 5 stance-bearing entries over 3
    calendar months in the phone's zone with 2 stance months, failing closed at 100 links.
  - `private.claim_part_month_push(user, entry)`: for an opted-in account, marks the entry's ready,
    unsent parts and returns how many. The UPDATE's `is null` predicate claims a part once.
- Worker: `push.ts` gains `PUSH_COPY.lookBack`, `LookBackPushData` and `buildLookBackMessages`;
  `push-sender.ts` gains `sendLookBackPush`, which builds its messages first (no valid token, no
  claim) and never throws. The pipeline calls it after a take's completion push.
- Tests: `part_month_push_test.sql` (26); the definer, grant and app-matrix guards list the RPC;
  `delete_entry_review_test.sql` excludes the new timestamp from the merge snapshot's text keys;
  the provider disclosure check pins the new copy and data.

## 2026-10-25 — Step 15's adoption gate, shortened for the solo beta (decision 031)

- Decision 031, step 15: Nick amended the adoption gate. Production's accounts are their own, so the
  gate is no longer 95% of active installs on a vault-reading bundle for 14 days. It is now:
  GoodParts 1.0.4 out and running on each of their devices, then 48 hours with zero plaintext RPC
  calls and table reads in the `pg_stat_statements` diff. M1's revokes may start after that; its
  other checks are unchanged. Docs only.
- Refined 2026-10-28 with the M1 plan: M1 waits for BOTH conditions. (1) At least 48 hours have
  passed since 1.0.4 went live on both stores (App Store and Play production). (2) The legacy
  plaintext reads in the `pg_stat_statements` diff have stopped growing. Neither condition cuts
  the other short. Takes from pre-1.0.4 builds still unsent at the flip are accepted as lost.

## 2026-10-28 — private.legacy_identities for the Simple Rituals claim (SIM-230)

- `supabase/migrations/…_simplerituals_legacy_identities.sql` (additive):
  - `private.legacy_identities(firebase_uid primary key, user_id, app, claimed_at,
    source_provider)`: the Firebase uid a Simple Rituals account was claimed from (ADR 021 D12).
    The first claim of a uid wins. `app` is `simplerituals` only; `source_provider` is `anonymous`
    or `apple`.
  - RLS on with no policies. anon and authenticated hold no privilege. service_role may select and
    insert, for claim-legacy-firebase (SIM-231); it has no USAGE on `private`, so SIM-231 chooses
    its path.
  - Nick's decisions (2026-10-24): the row cascades with the account; `claim_anonymous_data`
    re-owns it (an anchored splice); `delete_app_data('simplerituals')` deletes it and counts it as
    `rows.legacy_identities`; `export_account_data`'s Simple Rituals section carries it as
    `legacy_identities`, `firebase_uid` included.
  - `delete_app_data_simplerituals` and `export_account_data_simplerituals` are restated from
    their live bodies (checked against production) with the table added. ACLs restated.
- The schema capture and owner RLS were GOO-848's (20261007000020). A read-only drift check on
  2026-10-24 found production equal to the migrations, 0 rows, and the schema not exposed through
  PostgREST (PGRST106).
- pgTAP:
  - new `simplerituals_legacy_identities_test.sql`: access, vocabulary, first claim wins, claim
    re-own, per-app delete, export, cascade;
  - new `simplerituals_isolation_test.sql`: under a Simple Rituals session one account reads,
    inserts, updates and deletes none of another's rows, and deleting an account cascades its
    rows away and no one else's;
  - the claim, delete and export coverage lists name the table. `delete_app_data_covers_*` gains
    `_foreign_account_ids`: `firebase_uid` matches its user-key name pattern but is a Firebase id,
    so it is listed with its reason, and a new check holds that such a row is deleted through
    another assigned column;
  - `retention_sweep_test` lists it as not a signal of use; `session_apps_backfill_test` exempts
    it from the app-column probe (it is written only under a session already bound to
    simplerituals);
  - the `delete_app_data` and export shape tests expect the new key.
- `manifests/account-deletion-scope.json` lists `private.legacy_identities.user_id` under Simple
  Rituals; the GoodParts copy is regenerated (column list only, no copy change).
- SIM-248's decisions are on the bead, for Stage 2.

## 2026-10-28 — Vault comments describe the app on the vault (goodparts-602)

- Comments only, no behaviour change. Four worker comments still described the app before
  GOO-1034 moved its journal reads and edits to the vault: the `vault/queries.ts` header (named
  app selects that no longer exist), `vault/config.ts` ("keeps the vault off until the app
  moves"), `vault/name-edits.ts` ("called by no client") and `vault/limits.ts` (future tense).
- `seed_prompts` checked against the vault path, verdict on the bead: the app calls the RPC
  directly with hint keys only, the worker writes the prompts as every prompt writer does
  (plaintext, then `sealAfterWork`), and the vault's `/prompts` list reads them like any other
  prompt. No bug.

## 2026-10-28 — The relationship-parity samples are seeded (goodparts-gke)

- The full pairwise cross product (179 × 179 labels, 32,041 cells) was run once against Postgres:
  every cell agrees with the vectors, and 40,000 random labels found no port mismatch. So the one
  failure was not a wrong cell. The likeliest cause is the 30 s timeout: the sample takes about
  10 s at load 7, and the machine ran near load 21 during a full worker run.
- Both random tests use a seeded PRNG. A failure prints `RELATIONSHIP_PARITY_SEED=<seed>`, which
  replays it, and the pairwise test lists each disagreeing pair's index and labels instead of two
  1500-character strings. The three heavy tests get a 120 s timeout. Test-only; no runtime change.

## 2026-10-28 — Realtime sends no sealed plaintext under M1's grants, proven (goodparts-i7d)

- New pgTAP `tests/realtime_sealed_columns_test.sql`. It feeds `realtime.apply_rls` a synthetic
  wal2json UPDATE for one entry and one prompt, with the subscriptions the app opens. With the whole
  table granted, the plaintext arrives, so the check is not vacuous. Under simulated M1 grants
  (sealed plaintext revoked from `authenticated`, every other column granted, nothing for `anon`),
  the notice still arrives with `id`, and with no sealed column. Another user's subscription gets
  nothing.
- Why grants and not the publication. `realtime.list_changes` gives wal2json only the table names
  of `supabase_realtime`, so a publication column list changes nothing on the websocket. `prompts`
  is `REPLICA IDENTITY FULL` and would refuse one anyway. `apply_rls` keeps a column only when the
  subscriber's role has SELECT on it. So GOO-1036 M1's column revoke is also the Realtime fix.
- Until M1, every UPDATE still sends the row's plaintext to the owner's own device. Dual-write is
  on. RLS keeps it from other users.
- The worker's `realtime-sealed-columns-pin.test.ts` holds the test's sealed list to
  `SEALED_TABLES.entries` and `.prompts`. `backend-worker.yml` now runs on changes to that pgTAP
  file. No migration; nothing changes in prod.

## 2026-10-26 — The rename drain follows merge chains and keeps names logged beyond its cap (goodparts-52i)

- Copilot on #1213 after 3b313c11a, both reproduced first in rename-drain-chains.integration.test.ts,
  plaintext and sealed-only. (1) A renamed person merged into B, then B into C, before the drain: the
  summary reached C still under the old name, because the event followed only B. Migration
  `rename_scope_through_merge_chains` redefines `entry_persons_keep_rename_scope`: a mention moved
  from a person a waiting rename follows adds the person it moved to, the person only, never its
  entries. (2) A drain capped below the person's pending renames kept only the destinations in its
  batch and the current name: Kim, Marlow, Kim Lee, Dana over prose reading "Kim Lee called", one event
  a pass, ended as "Dana Lee called", and a deleted person kept nothing. Both branches now also keep
  the destinations logged after the batch (`laterLoggedDestinations`), read for protection only.

## 2026-10-26 — A person rename applies after the person is deleted or merged away (GOO-1144 PR3b, #1212)

- Copilot P1 on #1212, reproduced: renamed, then deleted or merged away before the drain ran, a
  person's entries kept the old name. The drain read the rename's destination and scope from the live
  person row and its mentions, which were gone; SQL had renamed in the rename's own statement.
- Migration `person_rename_events_self_contained`: `private.name_events` gains `new_name`,
  `new_name_enc` and `new_key_version`, filled from the renamed row when a person rename is logged
  (sealed or plaintext, never both, like the old name), and `scope_entry_ids`, which keeps every entry
  whose mention leaves the person while the event waits (delete_person, the merges, the claim fold,
  and persons' ON DELETE SET NULL). Both triggers are SECURITY DEFINER; retry-safe.
- Worker: both drain branches take an event's own destination (else, for an event logged before the
  migration, the old rule) and read the scope as the person's live links plus `scope_entry_ids`. A
  gone person's row is no longer counted as a moved read. Deploy the migration first: the worker reads
  the new columns.
- Review on #1213, each reproduced first: a name shortened to its own prefix ("Synthetic Kim Lee" to
  "Synthetic Kim") was never renamed, so at each index the longer match now wins. A chain of pending
  renames (Kim, Marlow, Kim Lee) renamed prose that already read the last name, so every later
  destination and the current name are kept. An event whose scope grew between the drain's read and
  its plan (a person deleted in between) was consumed with the old scope: both drain branches now
  check each event's row version under the account lock and plan again. And a merge carrying the
  renamed person's summary to a survivor with none left it unrenamed: `scope_person_ids` records the
  person a mention moves to, and the drain renames that person's summary, plaintext or sealed-only.

## 2026-10-26 — The person-rename drain leaves text that already reads the new name (GOO-1144 PR3b, #1212)

- Copilot P1 on #1212, reproduced: the drain renames a person's prose after other writers may have
  used the new name. Renaming "Synthetic Kim" to "Synthetic Kim Lee", then post-enrichment writing
  "Synthetic Kim Lee called", ended as "Synthetic Kim Lee Lee called". Both drain branches (plaintext
  and sealed-only) now use `renamePersonOccurrences`: at each index an occurrence of the new name is
  kept as it is, and only otherwise is the old name replaced. A case-only rename keeps the plain rule.
  `replaceNameOccurrences`, the port of `replace_name_occurrences`, is unchanged.
- One deliberate difference from SQL, pinned in the parity test: a prompt aimed at the person and at
  a linked part went through SQL's two statements and doubled ("Kai Ren Ren"); the drain renames it
  once. Worker only, no migration.

## 2026-10-25 — SQL leaves name changes to the worker (GOO-1144 PR3b, encryption 10/17)

- Migration `name_propagation_switch`, the propagation switch (Nick: option 2b). Merge only after
  the PR3a worker is deployed.
  - Part renames (`record_part_renames`) log `applied_sync = false`. The old name goes in sealed
    when it was sealed, else in plaintext (`old_name`), never both.
  - Part deletes are logged: the new statement trigger `parts_record_name_events_del` logs a
    `delete` event per part (delete_part, a merge's secondary, the claim fold, the entry-delete
    cleanup). An account delete logs nothing: its user is gone.
  - `parts_expire_insights_on_rename` and `parts_expire_insights_on_delete` are dropped.
  - `rename_person_sealed` (and so `rename_person`) logs its event unapplied and no longer calls
    `propagate_person_rename`. It is an anchored splice of the live body.
  - `delete_app_data_goodparts` purges the message its own parts delete sends, without counting it
    in the receipt.
  - Kept defined: `expire_insights_naming`, `expire_insights_for_departed_part_name` and
    `propagate_person_rename`, for the parity tests and the rollback. `purge_stale_name_events`
    already never deletes an unapplied event; a test now holds that.
- Decision 031 records Nick's amendment to PR3's gate (2026-10-25): CI parity, then the switch,
  then a post-flip watch on `name_propagation_drift` and `name_propagation_async_failed`.
- pgTAP: new `name_propagation_switch_test.sql` (16). Seven suites now assert the switched
  behaviour, and play the worker's step with the SQL function it is held to where their setup
  needs it: expire_stale_insights, name_events, person_rename_events,
  persons_writers_account_lock, rename_person_propagates, sealed_person_name_edits, delete_entry.
- Worker integration: `before-the-switch.ts` plays a pre-switch rename for the suites that hold the
  applied branch (rename-propagation, person-rename-sealed, claim-name-events). The
  insight-revalidation lock test now expires through the drain.
- Rollback is a forward-fix, in the migration header: recreate the two triggers, restore the
  `propagate_person_rename` call, log `applied_sync = true`. Apply or delete the unapplied events
  first.

## 2026-10-24 — The rename drain can apply what SQL leaves to it (GOO-1144 PR3a, encryption 10/17)

- Worker only, no migration. Until the propagation switch (PR3b, Nick decides its shape), every
  name event stays `applied_sync` and SQL stays the authority, so the new branch is dark.
- `name-events-async.ts`: the rename drain's asynchronous branch. After a user's applied events are
  gone, it takes their oldest unapplied `rename` and `delete` events (at most 20 a message), opens
  each old name under the event's `key_user_id` keys (never a new key), plans outside any lock, and
  writes every plan in one transaction under `lock_account_for_write`, each a compare-and-set, then
  deletes the events.
  - Under the lock, before any write, nothing the plan read may have moved: every insight an exact
    expiry scanned (matched or not) by row version, with no unexpired insight added since the scan,
    and every plaintext row the person scopes read (null and unchanged values included, person rows
    too) by row version. A move rolls the pass back and plans it again, at most 3 times
    (`PLAN_ATTEMPTS`), each from a fresh read of the events (one another drain applied is not
    planned again), so a synthesis or summarizePersons write after planning is renamed or expired,
    never skipped with its event deleted. An exact scan that found no insight still counts as a
    scan: an insight added before the lock stops it.
  - A person rename is never deleted with its prose untouched because a name could not be read:
    - a person row a claim moved and its rekey has not resealed yet (`claim_sealed_reowns`; its
      name is still under the source's key) defers the pass with `PersonRenameDeferredError`, as
      the applied branch does;
    - a person whose name has a key that does not open it is set aside alone: its events stay and
      each counts an attempt, the rest of the batch applies, and the drain leaves the message for
      redelivery (`deferred`, reported as `NameEventNameUnopenableError`).
    - `attempts` counts only those deliveries, per event. A shared cause (keys unavailable, a race,
      a claim's pending reseal, a database error) sets `last_error_code` and counts against no
      event, so it cannot spend a rename's budget. An unopenable name is applied as drift
      (`unopenable_name`) only on its own `UNOPENABLE_NAME_ATTEMPTS`th (6th) delivery, so it never
      stalls the queue for ever.
  - Several people's renames compose in event order on one working value per cell, into one
    compare-and-set per cell, as SQL's successive `propagate_person_rename` calls did. Two people
    named in the same prose no longer plan two writes from one first value, the second of which
    raced the first on every retry.
  - A part description rewritten by a person rename keeps its provenance: the parts writes run under
    `app.description_provenance = 'carry'`, as `propagate_person_rename`'s parts update does
    (20261009001000), so `parts_track_description_provenance` does not re-stamp a legacy description
    as model-written, and so deletable with an entry.
  - `readPersonRenameEvents` reads the person renames among the event ids its caller passes. Each
    drain chooses its window once (the applied drain: its oldest `cap` events of any kind; the
    async branch: its batch), plans the renames inside it, and deletes exactly it. So a capped
    backlog of mixed events drains one window at a time, never planning an event it does not
    delete and stalling on `PersonRenameRacedError`.
  - Part rename, delete or merge-away: the insights naming the departed name expire, by
    `names/expire-insights-naming.ts`, the port of `expire_insights_naming` (GOO-1146 B3's
    sealed-only rule kept exactly). Pages of 200, at most 2000 insights an expiry; past that, or
    with an old name no key opens, the event expires coarsely.
  - Person rename: the plaintext prose is renamed by `names/propagate-person-rename.ts`, the port of
    `propagate_person_rename` (mentions set outright, the person's summary, prompts aimed at the
    person and at the parts of the person's entries, the entries' title, summary and cleaned
    transcript, those parts' summary and description), and the sealed-only prose by
    person-rename-sealed.ts, as the applied branch already does.
  - Person delete: nothing, as SQL does nothing. `verify` events are left and reported.
  - Keys that cannot be had now set `last_error_code`, counting no attempt, and the message is
    redelivered.
- `NAME_EXPIRY_MODE` (`exact`, released; or `coarse`, every unexpired insight of the user) in
  `aws/runtime.json`; `deploy.mjs` refuses any other value. It changes insight expiry only.
- Drift codes, once per process and by code only: `name_propagation_drift` (reason `old_name`,
  `insight_cap` or `verify`) and `name_propagation_async_failed` (the failure's code).
  `name_events_async_unhandled` is gone. The stranded-event re-send and the backlog report count
  unapplied renames and deletes too.
- Parity, on the local stack (PostgreSQL 17, ICU en-US, as production):
  - `expire-naming-vectors.json` (172, written by the database through
    `generate-expire-naming-vectors.ts`) and `expire-naming-parity.integration.test.ts`, which also
    compares `lower()` over every code point and 400 random cases. JavaScript's lowering matches
    Postgres's everywhere except the 55 code points Postgres's Unicode 15.1 does not assign, which
    `pgLower` leaves as they are (`unassigned-in-postgres.ts`); final sigma, dotted capital I,
    sharp s and combining marks agree.
  - `propagate-person-rename-parity.integration.test.ts`: two accounts with the same journal, one
    renamed by SQL and one by the port, seven rename shapes, every value in reach and out of it.
- `readPersonRenameEvents` takes an `applied` flag. The sealed-read guard lists the port's plaintext
  reads as `dual`; the decryption allowlist names `name-events-async.ts`.

## 2026-10-24 — Merge snapshots get the nested sealed form, then lose their plaintext (GOO-1036 blocker c)

- New admin route `POST /admin/backfill-merge-snapshots` (`sealing/merge-snapshot-backfill.ts`,
  `merge-snapshot-http.ts`), behind `ADMIN_SECRET`, with a dry run that counts only. Runbook:
  `backend/docs/merge-snapshot-backfill.md`. No migration.
- `seal`: every nested row of a `part_merge_history.snapshot` (the two parts, `entry_parts`,
  `relationships`) that holds plaintext with no sealed copy is resealed whole under the user's
  current key, as a merge writes it today: each `_enc`, `name_bidx`, `alias_bidx`, `key_version`.
  The plaintext stays, so today's `undo_merge` restores exactly what it did, with the sealed forms
  beside it. Safe now.
- `strip`: removes the plaintext content keys (each sealed column's twin, and `canonical_name` on
  parts) once every sealed copy opens to that plaintext. It is refused (409 `strip_disabled`)
  unless the worker runs with `MERGE_SNAPSHOT_STRIP_ENABLED=true`, which `deploy.mjs` accepts only
  as exactly `true` or absent. It waits for M2b's `undo_merge`: today an undo of a stripped
  snapshot fails with 23514 `parts_name_present`, because seal-guard rule A nulls the survivor's
  unchanged `name_bidx` when `canonical_name` goes null. The runbook names what M2b must change.
  A part whose `canonical_name` is not `canonicalizeName(name)` is refused (`canonical_mismatch`).
- Review of #1210:
  - writes apply each nested row's change with jsonb operators under a row lock at the read xmin,
    never the whole document, so untouched values keep their exact jsonb (`-0.50` stays `-0.50`);
  - a json value sealed in another encoding is compared as jsonb, so it is not stuck as `not_sealed`;
  - the claim rekey of a stripped snapshot derives `name_bidx` and `alias_bidx` from the opened name
    (`canonicalizeName`, as sealed-only writers do) and the opened aliases, instead of nulling them.
- The plaintext's bytes are rendered by Postgres from the snapshot's jsonb, as the sealer reads a
  live column, and every value is round-trip checked. Where `snapshot_enc` is set, its nested
  content must equal the snapshot's (`snapshot_enc_mismatch` otherwise). Compare-and-set on `xmin`
  under the account lock and the delete gate. A user with a claim rekey outstanding is skipped.
  snapshot_enc is never written: rule A nulls it on a rewrite and the sealer reseals it.
- The runbook holds the count M3 waits for: no nested row with a plaintext content key.
- Prod on 2026-10-24 (counts only): 14 rows, 1 user, all with `snapshot_enc`; 2 already nested on
  both parts, 12 old-shape (12 with old-shape `entry_parts`, 11 with old-shape `relationships`).
- `claim-snapshots.ts` exports the nested-row helpers it already had, so both passes read a
  snapshot the same way. The decryption allowlist names the new module, with its reason.

## 2026-10-24 — The vault reads the delete review's facts (GOO-1034 PR5a, encryption 13/17)

- New read `GET /vault/v1/review-facts?part_ids=<csv>&person_ids=<csv>`, for the review after a
  single-entry delete (GOO-1041). The app's `entryDeleteReviewReads.ts` read these columns
  straight from PostgREST, the last app select of journal content outside the vault.
  - It answers `{parts: [{id, name, has_description, description_set_by,
    description_model_written_at}], persons: [{id, name, name_aliases, kind,
    relationship_set_by}]}`.
  - Names, the description and aliases go through the sealed codec, so sealed-only rows read
    opened.
  - The description is opened only to answer `has_description`; its text never leaves the vault.
- Each list is up to 100 uuids (`VAULT_LIMITS.reviewIdsMax`), deduplicated and lowercased. Absent
  or empty is none, and asks PostgREST nothing. Any member that is not a uuid, a list named twice,
  or another parameter is 400.
- Scoped like every vault read: the caller's own JWT and `user_id = sub`, so another account's id
  is simply absent from the answer.
- Link counts, relationship verdicts and suggestion links hold no content and stay the app's own
  reads.
- Comments and test names that pointed at app symbols GOO-1034 PR4 removed (`ENTRIES_SELECT`,
  `writtenInFilter`) now say the worker holds the definition.
- No migration. The app port follows once this deploys. Deploying waits for the GOO-1143 watch
  and the SSM drift read first.

## 2026-10-24 — The vault reads the delete review's facts (GOO-1034 PR5a, encryption 13/17)

- New read `GET /vault/v1/review-facts?part_ids=<csv>&person_ids=<csv>`, for the review after a
  single-entry delete (GOO-1041). The app's `entryDeleteReviewReads.ts` read these columns
  straight from PostgREST, the last app select of journal content outside the vault.
  - It answers `{parts: [{id, name, has_description, description_set_by,
    description_model_written_at}], persons: [{id, name, name_aliases, kind,
    relationship_set_by}]}`.
  - Names, the description and aliases go through the sealed codec, so sealed-only rows read
    opened.
  - The description is opened only to answer `has_description`; its text never leaves the vault.
- Each list is up to 100 uuids (`VAULT_LIMITS.reviewIdsMax`), deduplicated and lowercased. Absent
  or empty is none, and asks PostgREST nothing. Any member that is not a uuid, a list named twice,
  or another parameter is 400.
- Scoped like every vault read: the caller's own JWT and `user_id = sub`, so another account's id
  is simply absent from the answer.
- Link counts, relationship verdicts and suggestion links hold no content and stay the app's own
  reads.
- Comments and test names that pointed at app symbols GOO-1034 PR4 removed (`ENTRIES_SELECT`,
  `writtenInFilter`) now say the worker holds the definition.
- No migration. The app port follows once this deploys. Deploying waits for the GOO-1143 watch
  and the SSM drift read first.

## 2026-10-25 — The edge functions reach Bedrock through the worker; no key at the edge (goodparts-2td)

- Worker: a new route, `POST /llm/v1/invoke/<modelId>` (`src/llm-proxy/`), behind
  `LLM_PROXY_ENABLED` (exactly `"true"`, set in `aws/runtime.json`).
  - It verifies the caller's Supabase JWT as the vault does: ES256 and the amr allowlist.
  - It requires the edge's own authorization (review of #1207): `x-goodparts-edge-auth`, an
    HMAC-SHA256 under `LLM_PROXY_EDGE_SECRET` over the caller's `sub`, the model, the exact body
    and an expiry at most 60 s ahead, compared in constant time. A GoodParts session alone no
    longer reaches Bedrock, so nothing goes around the edges' collection and withdrawal gates,
    recall's daily quota or their `llm_calls` rows. Chosen over re-implementing those gates in
    the worker, which would drift from the edges' own (`src/llm-proxy/edge-auth.ts`).
  - It refuses another app's token and the ChatGPT connector's (`client_id`). That also shuts
    connector search out of `embed-query`, deliberately: the connector is shelved and hard-refused
    by the P3 guard; reviving it needs a narrowly authorized embed path.
  - A transport bucket keyed on the connecting address, sized for all the edges' traffic
    together (every call comes from Supabase's egress, so it is shared), and a per-account bucket
    on the verified `sub`. It allows exactly the edges' two models: Titan Text Embeddings V2 and
    DeepSeek V3.2.
  - Bodies are reserved against the vault's `BodyBudget` (8 MB in all, 1 MB per account) before
    a byte is read, read with the vault's idle, rate and total deadlines (`readCappedBody`, now
    exported), and released on every exit once the response has left.
  - A caller that goes away (recall's 22 s deadline) aborts the Bedrock call with it.
  - It rebuilds the body from the fields the edges send, clamps `max_tokens` to 2000, and pins
    Titan at 1024 dimensions, normalised.
  - It signs with the instance role, and returns Bedrock's status, body and error type
    verbatim, so each edge keeps its own retry and failure handling.
  - No `llm_calls` row is written here; the edges still record theirs. Exactly one log line per
    request, on every exit including the early refusals: route, model, status, duration and a
    code. Never content.
  - `aws/deploy.mjs` refuses a misspelt flag, the proxy without the vault, and the proxy without
    `LLM_PROXY_EDGE_SECRET` in `secrets` (or with it in `environment`). The worker refuses to boot
    without it. The SSM parameter `/goodparts-worker/LLM_PROXY_EDGE_SECRET` must exist before the
    next worker release after this merges, or the release stops at its secrets check.
- Edge functions (`embed-query`, `suggest-part-names`, `recall-answer`): `bedrock.ts` (still
  byte-identical) no longer reads `BEDROCK_API_KEY` or `BEDROCK_BASE_URL`.
  - It forwards the caller's own `Authorization` header to `WORKER_LLM_URL`, pinned exactly to
    `https://worker.goodparts.ai/llm/v1`, and fails closed on anything else.
  - `proxyAuthHeaders` signs each call after the function's gates have passed, over exactly the
    body it sends. Without `LLM_PROXY_EDGE_SECRET` (32+ characters) the function fails closed, as
    it did without the Bedrock key. A token that cannot be signed for is a config error, never
    retried as transient.
  - Request bodies, retries, deadlines, quotas, gates and `record_edge_llm_call` are unchanged.
- `gateway-privacy-contract.test.ts` holds the new shape. The edge copies name only the proxy,
  and the proxy allows exactly the edges' models. A new "LLM proxy" block holds the signing
  host, the rebuilt body, and the absence of rows and content logs.
- Runbook: `backend/docs/step16-bedrock-proxy.md`, covering cutover (a)–(g) with the edge key
  provisioned first (a2), the synthetic checks (signed with the edge key), the latency budget,
  the edge key's sensitivity, provisioning and rotation, and rollback. Deploy order: worker, then the edges one at a time (canary:
  embed-query), then deleting the Supabase secret with Nick's approval. That makes the GOO-1141
  rotation moot.
- No migration. No app change.

## 2026-10-25 — The roster-prefilter integration cases get room under load, never a skip

- `roster-prefilter.integration.test.ts`: its `beforeEach` and `afterEach` hooks and all five cases
  get an explicit 120 s timeout. Each case seeds 130 rows and seals the account, and on main the
  hook passed the 30 s default under full-suite load. The sealed-only taint case guards Nick's option
  B privacy rule, so it is never skipped (#1197 closed). About 2 s on an idle machine. Test-only.

## 2026-10-25 — No client writes BecomingOne practice data to the server (goodparts-eg0)

- Migration `becomingone_practice_writes_revoked`, the BecomingOne twin of SAT-138:
  - `authenticated` loses INSERT and UPDATE on `public.reflections` and `public.meditation_sessions`,
    column grants included. SELECT and DELETE stay for export, counts, "Delete my data", the claim
    and retention.
  - Both tables leave `supabase_realtime`. A Supabase-mode client's reflection `body` was being
    published in plaintext (found by goodparts-i7d).
  - The owner and withdrawn policies stay as a second lock.
- Gate, checked 2026-10-25:
  - The only TestFlight group is the internal "Me".
  - Build 30, the Supabase-mode build from before BOI-42, was expired that day by the coordinator,
    with Nick's approval.
  - Build 31 is device-mode.
  - Production holds no row in either table.
- New pgTAP `becomingone_practice_writes_revoked_test.sql`. `client_grant_surface_test.sql` drops the
  BecomingOne column write grants, and check-grant-drift reads it.
- Five tests that wrote these tables as a client now seed rows as the server, or assert the
  refusal: becomingone_rls, app_scope_policies, session_apps_becomingone, withdrawals_by_app and
  connector_tokens_refused_on_meditation_tables. In withdrawals_by_app, the "BecomingOne is
  admitted" controls now read `processing_withdrawn_for_me`, as the Shanks side already does.
- Full pgTAP suite: 244 files, 5977 tests, PASS with CLI 2.113.0.

## 2026-10-25 — Entry deletes find prompts and suggestions by id; names may be sealed-only (GOO-1036, before P4)

- Migration `entry_delete_link_columns`. It adds `prompts.source_entry_id` and
  `part_suggestions.evidence_entry_ids`, ids only. Fill triggers derive them from the plaintext on
  every write, and a backfill covers existing rows; a sealed-only writer (P4) must set them itself.
  The fill triggers are SECURITY DEFINER: the worker writes as service_role, which has no USAGE on
  schema private, where their helpers live. `scrub_entry_artifacts`
  and `entry_delete_residue` match `link OR plaintext`. Until now they found an entry's prompts and
  suggestions only through their payload and evidence JSON, which a sealed-only row does not have, so
  a deleted entry's prompt or suggestion text would have outlived it (GOO-1040). A sealed-only
  suggestion the entry fed is deleted whatever its status. Its evidence cannot be edited in SQL.
  Nick chose this over a worker reseal (2026-10-25): the part stays, and the import screen's kept
  count drops by the suggestion.
- The plaintext columns a sealed-only row leaves null stop being NOT NULL: `parts`, `persons` and
  `part_suggestions` name and canonical_name, `entry_parts` and `entry_persons` name, `prompts.text`, and
  `part_suggestions.evidence`. Each is replaced by a CHECK that the value exists in some form. A sealed
  name carries its blind index, so the name_bidx unique keys still dedupe. `part_merge_history.snapshot`
  stays NOT NULL.
- Worker: the prompt writers (suggest-prompts' quote_back, analyze, detect-rename-candidates,
  detect-duplicates, detect-person-duplicates) send `source_entry_id`, and suggest-parts sends
  `evidence_entry_ids`, beside the payload and evidence, ready for writes that have none.
- Order: this migration, then the worker that writes the links, then P4's sealed-only writes. Those
  wait for M1's adoption gate.

## 2026-10-24 — The worker records an entry's audio delete time and each model call's region (GOO-596 PR3)

- `deleteAudio` now resolves whether Storage confirmed the object gone (still never throws).
  On `true` only, the transcription hand-off calls `recordAudioDeleted`, which sets
  `entries.audio_deleted_at`. It is guarded on the entry's `audio_object_key`, so a take
  re-admitted at another path is never marked; on the provider transcript id this run recorded,
  so a take re-admitted at the SAME key between the delete and the stamp is never marked either
  (the re-admit clears that id); and on a null time, so a redelivery keeps the first. A failed or unconfirmed delete leaves the time null: unknown.
- `AdapterConfig.region` (Bedrock: `BEDROCK_REGION`, `us-east-1`) is written to
  `llm_calls.region` by `recordLlmCall`. An adapter that names no region writes null (Jev).
- No vault change: the app records the phone's route itself with `record_entry_audio_route`
  (PR2).
- After this deploys, re-run PR1's backfill once for the Bedrock rows written in between:
  `update public.llm_calls set region = 'us-east-1' where provider = 'bedrock' and region is null;`
- Tests: unit tests for the confirmed and unconfirmed delete, the row's region, and the Bedrock
  port's region. Integration test `entry-provenance-writes`.

## 2026-10-24 — The phone records how a take was transcribed (GOO-596 PR2)

- `public.record_entry_audio_route(entry_id, route)`: GoodParts only, no connector, own entries,
  under the account write lock. It accepts only `device_whisper` and `assemblyai_eu_direct`;
  the upload route stays server-set, and an entry admitted against an upload is refused,
  including a legacy upload that has only `audio_path` (the same evidence `entry_provenance` reads). It
  writes only while `transcription_route` is null: the same value again returns `unchanged`, a
  different one raises `audio_route_conflict`. An entry being deleted is left alone (`deleting`).
- A separate write, not a submit argument: every text submit funnels into
  `submit_entry_sealed`, so the admit path and the vault stay untouched. The app calls it right
  after a submit returns the id. If that second write is lost, the route stays null, which the
  provenance line reads as unknown.
- `entry_provenance`'s audio object gains `spoken` (`audio_duration is not null`), so the app can
  tell a spoken take with no route from a typed or imported entry.
- pgTAP `record_entry_audio_route_test.sql` (17). The GoodParts RPC matrix (59), client grant
  surface and require_app/refuse_connector coverage list the RPC.

## 2026-10-24 — The facts behind an entry's provenance line (GOO-596 PR1)

- Migration `entry_provenance_facts`, additive:
  - `entries.transcription_route` (`device_whisper` | `assemblyai_eu_direct` |
    `assemblyai_eu_upload`, checked). A trigger sets the upload route when an entry is admitted
    with an `audio_object_key`; the other two are the phone's report (PR2).
  - `entries.audio_handed_off_at`, which the same trigger sets when the worker records the
    hand-off. `entries.audio_deleted_at`, which the worker writes (PR3). A failed take that is
    re-admitted (status leaves `failed` with a new upload key) has both cleared, so the failed
    attempt's hand-off time never sits beside an in-flight take. A failed take a late webhook
    recovers keeps them: same upload, no re-admit.
  - `llm_calls.region`, backfilled `us-east-1` for `bedrock`. The Bedrock host, region and
    in-region model ids have been constant since the route landed (85963d514, 2026-10-01).
    Older providers' rows stay null: unknown. Re-run the backfill statement once after PR3
    deploys, for rows written in between.
- `public.entry_provenance(id)`: GoodParts only, no connector, own entries. It re-reads the
  transcript (stored, sealed), the audio route and times, whether `entry-audio` holds an object
  for the entry now (`storage.objects`), and the distinct analysis providers and regions. Ids,
  booleans and times only, over PostgREST: no vault route, so the app is independent of the
  vault's version. Anything else reads as not found, never as removed.
  - A take admitted before `audio_object_key` existed has only `audio_path`; either key counts
    as an upload and either is looked up.
  - With neither key (a legacy upload the worker cleared at hand-off) there is nothing to look
    up, so `in_bucket` is null: unknown, never "not in our store".
- pgTAP `entry_provenance_test.sql` (23). The GoodParts RPC matrix (58), client grant surface
  and require_app/refuse_connector coverage list the RPC.

## 2026-10-24 — The claim rekey folds from opened names (GOO-1132, encryption 14b/17)

- `sealing/claim-fold.ts` runs first in `rekeyClaim`, before `claim-reseal` (fold, reseal rows,
  reseal snapshots). For a claim made with `claim_fold_after_rekey` on, it reads the
  destination's parts, persons and open suggestions. It opens them through `openRows`, with the
  claimed source's key as claim source and no taint, and builds the three maps in
  `sealing/claim-fold-maps.ts`. Then it seals the part fold's carry under each target's key
  version and applies everything in one `private.claim_fold_after_rekey` call.
- The rules are today's, ported from the SQL builders: parts match on the canonical name or an
  alias in either direction (canonical first, then the oldest target); persons on the canonical
  name plus kind only; the refill on the parts as the folds leave them. The carry merges
  aliases, description, triggers and beliefs the way `claim_fold_parts` does. A list that took
  any sealed-only input stays sealed-only.
- It tolerates the migration live with the switch off: a claim with no pending row is complete
  at once, and so is a database without the table. The switch steers only new claims: a fold
  already pending runs even after the switch goes off, so its source's key can still be shredded
  (Nick, GOO-1132). A
  value that neither key opens is refused (`claim_fold_refused`, by table), and the rekey is
  charged. A lock held by the destination's own write, or a row changed since the read
  (40001), skips the pass. The read set it sends is every part, person and open "new part"
  suggestion of the destination's, by xmin, so a suggestion added or changed since the read is
  stale too.
- Review of #1196: the read tries every source with rows in the destination still under its own
  key (this claim's, any other pending fold's, any listed for a reseal), so two pending claims
  into one account no longer refuse each other. Keys load strictly: a failure that may pass is
  `SealingKeysUnavailableError`, which `isTransientKeyError` reads as transient, so the drain pauses
  the rekey without charging it; a value no key opens is still a refusal. The carries of each key
  version are sealed as soon as its keys load, before the next version's load can evict them.
- Integration `claim-fold.integration.test.ts` claims into an account with colliding parts (by
  name and by alias) and persons (same kind folds, a pet moves), rekeys, then undoes a merge
  made before sign-in. It drops the two plaintext unique keys for step 15 and restores them in
  `afterAll` with `try`/`finally`.
- Needs a worker deploy after the migration. Inert until step 15 turns the switch on. While the
  GOO-1143 shadow runs, take the SSM drift read first.

## 2026-10-24 — Opened reads match the SQL they replaced (GOO-1131, encryption)

- forecast: `loadMoodHistory` normalizes `mood_score` to a number (`moodScoreOf`). An opened score
  is a JSON number and a plaintext one is postgres.js' numeric string, so a stored `7.0` rendered
  as `7.0/10` from the plaintext and `7/10` from the sealed copy. Both now give `7/10`.
- reflect-entry: `rosterKey` lowers the whole string with `String#toLowerCase`, as the database's
  `lower()` does on the ICU provider, final sigma included (prod checked: `lower('ΦΥΛΑΚΑΣ')` is
  `φυλακας`). Lowering per code point would miss an exile's roster name on a typed final sigma,
  and the exile's name would then escape `letterNameWithheld`.
  - Accepted, unchanged: a tie at the same rank takes the first row returned. The old SQL had no
    tiebreak either, and parts with the same rank are alike in what the depth gate reads:
    whether the part is an exile, and whether its consent is granted.
- detect-duplicates: `replaceOpenPartDisambiguations` deletes its open slice in one statement on
  `prompts.source` again, not a read and then a delete by id. It already ran under the account
  lock (`stageWriteFence`), and every writer of part disambiguation prompts takes that lock, so
  this changes nothing today. It no longer depends on the caller holding the lock.
- The suggest-prompts quote-back window is open for a decision (GOO-1131 item 3).

## 2026-10-24 — The claim's folds can run after the rekey, behind a switch (GOO-1132, encryption 14b/17)

- Migration `claim_fold_after_rekey`, inert as merged: kill switch `goodparts/claim_fold_after_rekey`
  is seeded off, and a missing row reads as off. With it off the claim folds in SQL exactly as
  before. **On only with step 15 (GOO-1036)**, in the rollout that drops
  `parts_user_id_canonical_name_key` and `persons_user_id_canonical_name_kind_key`: with those keys
  live, a claim that skips the fold fails on 23505 whenever both accounts share a part or a
  same-kind person.
- With it on, `claim_anonymous_data` records the source's part and person ids in
  `private.claim_folds_pending` and re-owns without folding or refilling. It reads the switch once,
  into a local, so a toggle committed mid-claim cannot split it across both paths. The worker (PR2) builds
  the maps from opened names and calls `private.claim_fold_after_rekey`, which locks the
  destination, checks the delete gate, the whole read set (every part, person and open
  suggestion, by xmin: 40001 `claim_fold_stale` on any change, addition or removal) and the
  provenance list (`claim_fold_map_invalid`), then applies `claim_fold_parts_sealed`, the existing
  `claim_fold_persons` and `claim_refill_suggestions`, and deletes the pending row.
- Provenance lives outside `private.claim_sealed_reowns`: that list holds only rows that already
  had a sealed value (a part the sealer had not reached would never fold), and the reseal deletes
  each listing as it writes. The worker folds before it reseals: folded sources are deleted rather
  than resealed, and duplicates go as early as possible.
- `claim_fold_parts_sealed` is the live `claim_fold_parts`, spliced: every row is the
  destination's, the carry (aliases, description, triggers, beliefs) arrives from the worker sealed
  under the target's key version with its plaintext (dual shape) and is checked complete
  (22023 `sealed_form_incomplete`, 40001 `stale_key_version`). An edge whose ends fold onto one
  part is deleted, whichever end was the source's. A collision keeps the oldest edge, the same
  survivor the evidence and verdict triggers pick. Only snapshots naming a folded part are
  rewritten: with the switch on, the claim itself moves every claimed snapshot's owner
  (`private.claim_snapshot_reown`), so an undo works whether or not anything folds. The plaintext
  `claim_fold_parts` is untouched.
- A `claim_rekey` stays outstanding while its fold is pending, so the source's key outlives it.
  `delete_app_data_goodparts` deletes the destination's pending rows; the claim, delete, export
  and retention coverage suites and the deletion-scope manifest (and its generated app copy) list
  the table. pgTAP `claim_fold_after_rekey_test.sql` (39) covers both switch states; it drops the
  two unique keys inside its transaction to stand in for step 15. It also covers a claim with
  nothing to fold then an undo, an edge to its own fold target, colliding edges with evidence,
  and stale read sets.

## 2026-10-24 — Decision 036: on-device pipeline, not now (GOO-1103, GOO-1104, GOO-1107)

- `decisions/036-on-device-pipeline.md`, Accepted by Nick on 2026-10-24. It compares iOS tiered routing
  on Foundation Models, Android tiered routing on Gemini Nano (ML Kit Prompt API), and an opt-in
  on-device mode. It recommends none of them, and keeps the server pipeline.
- Tiered routing buys almost no privacy: AssemblyAI still transcribes the audio by default, and
  Postgres still stores the entry. Only a local mode with on-device transcription and a local store
  keeps content off our servers, and that is a second product.
- The app already transcribes on the phone with whisper.rn, as the fallback. Making that the
  default is the larger privacy lever, and a separate question.
- The window size decides which stages fit. detect-persons and short summaries could move.
  Analyze (a 1,800-token prompt plus a 4,096 output) leaves about 2,300 tokens for roster and entry
  on 8,192, so only short entries fit; embed has no on-device equivalent.
- `expo-ai` cannot be installed: npm has only `0.0.0`, and its docs are next-SDK alpha.
  Device coverage cannot be measured: PostHog and Sentry carry no device model or OS version.
- Docs only. No code, migration or config change.

## 2026-10-24 — deletion-register integration tests survive leftover rows

- Two tests in `deletion-register.integration.test.ts` read the 10 oldest outstanding rows and
  expected their own row among them. CI's Worker Integration job runs the suite twice on one
  stack, and the first pass leaves vendor-erasure rows from user teardowns. Once 10 of those sat
  ahead, the tests failed (main went red at 3eac3b2da). Their rows are now recorded on
  2000-01-01, as the claim-rekey ordering test already does, so they lead the batch. Test only.

## 2026-10-24 — Roster reads skip rows that cannot be corrections (GOO-1130, encryption)

- `loadPartsRoster` and `loadPersonsRoster` no longer read every row of the user. Their SQL keeps a
  superset that reads no content: a `set_by = 'user'` flag (parts only), aliases not sealed yet,
  a sealed alias list of any length but a sealed `[]`'s, or a field written sealed-only.
- `<>`, not `>`: a malformed copy shorter than a sealed `[]` (31 or 32 bytes pass the CHECK) still
  reaches the opener and its plaintext fallback.
- A field written sealed-only (plaintext null, sealed copy set) keeps its row in the read, though it
  is no correction (Nick, 2026-10-24, option B). That is the shape a production write leaves
  divergent, and opening it is what taints the run: `sealing/taint.ts` counts every read, shown or
  not, and stays as it is. Only `parts.description` can be sealed-only today. The name and alias
  arms wait for a migration that drops their NOT NULL.
- `tainted-answers-seal-only` seeds its map-relationships taint in that sealed-only shape. Its old
  decoy kept the plaintext beside a different sealed copy, a shape no production write makes, and
  only tainted because the old roster opened every row.
- `sealing/sealed-length.ts`: `SEALED_EMPTY_ARRAY_BYTES`. AES-GCM keeps the plaintext's length,
  so a sealed `[]` is the field overhead plus 2 bytes, and any non-empty list seals longer.
- The alias test, both caps and the order still run on the opened rows, so the rosters are
  unchanged. With sealing off the plaintext decides, so a flag lets every row through, as before.
- One case reads differently: a sealed `[]` that does not open, beside a non-empty plaintext list.
  The old read fell back to that plaintext; the new one skips the row. Aliases are never pruned,
  so a sealed empty list beside a non-empty plaintext one needs a sealed-only write that cleared
  them, which no write path makes.
- Measured (integration test, 100 parts with 11 corrections, 30 people with 4 renamed, all
  sealed and in sync; each part with a sealed-only description adds one row): parts 100 rows and 25,014 bytes per read down to 11 rows and 2,885 bytes; persons 30
  rows and 2,618 bytes down to 4 rows and 452 bytes. withPartsRoster runs in about 12 stages per
  entry, so about 1,200 part rows per entry become about 130.
- Worker-only. No migration.
## 2026-10-24 — A rights request can be filed from goodparts-web (GOO-900 PR-A)

- `submit_rights_request(p_kind, p_channel)` files a request for the caller from `in_app` or
  `web`. It is the in-app body with the channel as an argument; `email` stays the operator's to
  record. The one-argument form that old bundles call is untouched. Both share the five-a-day
  `rights_requests` bucket. The channel is `web`, the CHECK's existing value (the bead's
  `web_form` does not exist).
- `complete_web_export(p_ref, p_complete)` marks the caller's own pending web export answered:
  `fulfilled`, or `partially_fulfilled` when the vault listed values it could not open. It matches
  nothing for another account, another kind or channel, or a request already answered.
- Both functions sit in the client-callable lists: `submit_rights_request(text,text)` is
  account-wide, `complete_web_export` GoodParts-only. Both refuse connector tokens.
- No client calls either yet; goodparts-web's export page (PR-B) does.

## 2026-10-24 — Decision 035: Russia stays out (GOO-1167 spike)

- `decisions/035-russia-reachability.md`, accepted by Nick on 2026-10-24. It is a no-go: keep
  Russia out of the App Store and Play, and build no route around the Cloudflare throttle.
- It compares six options: the worker host as an API front, a relay in Russia, chunked or small
  responses, a Supabase custom domain, EAS Update delivery, and picking a route per network.
- Findings: the throttle also covers foreign data-centre ranges, so AWS is probably throttled
  too. EAS Update (`u.expo.dev`, `assets.eascdn.net`) is on Cloudflare as well, so users in
  Russia get no OTA. A custom domain is still Cloudflare. The quota is per TCP connection, so
  smaller responses do not help.
- Also outside the network: no payment route (Play billing suspended, Apple ID top-up blocked
  since 2026-04-01), and Russia's data-localisation law.
- The spike's measurement criterion was closed unmeasured: AWS has not been tested from a
  Russian consumer network, and there is no tester. The recommendation holds without it.
- Docs only. No code, migration or config change.

## 2026-10-24 — Roster reads skip rows that cannot be corrections (GOO-1130, encryption)

- `loadPartsRoster` and `loadPersonsRoster` no longer read every row of the user. Their SQL keeps a
  superset that reads no content: a `set_by = 'user'` flag (parts only), aliases not sealed yet,
  a sealed alias list of any length but a sealed `[]`'s, or a field written sealed-only.
- `<>`, not `>`: a malformed copy shorter than a sealed `[]` (31 or 32 bytes pass the CHECK) still
  reaches the opener and its plaintext fallback.
- A field written sealed-only (plaintext null, sealed copy set) keeps its row in the read, though it
  is no correction (Nick, 2026-10-24, option B). That is the shape a production write leaves
  divergent, and opening it is what taints the run: `sealing/taint.ts` counts every read, shown or
  not, and stays as it is. Only `parts.description` can be sealed-only today. The name and alias
  arms wait for a migration that drops their NOT NULL.
- `tainted-answers-seal-only` seeds its map-relationships taint in that sealed-only shape. Its old
  decoy kept the plaintext beside a different sealed copy, a shape no production write makes, and
  only tainted because the old roster opened every row.
- `sealing/sealed-length.ts`: `SEALED_EMPTY_ARRAY_BYTES`. AES-GCM keeps the plaintext's length,
  so a sealed `[]` is the field overhead plus 2 bytes, and any non-empty list seals longer.
- The alias test, both caps and the order still run on the opened rows, so the rosters are
  unchanged. With sealing off the plaintext decides, so a flag lets every row through, as before.
- One case reads differently: a sealed `[]` that does not open, beside a non-empty plaintext list.
  The old read fell back to that plaintext; the new one skips the row. Aliases are never pruned,
  so a sealed empty list beside a non-empty plaintext one needs a sealed-only write that cleared
  them, which no write path makes.
- Measured (integration test, 100 parts with 11 corrections, 30 people with 4 renamed, all
  sealed and in sync; each part with a sealed-only description adds one row): parts 100 rows and 25,014 bytes per read down to 11 rows and 2,885 bytes; persons 30
  rows and 2,618 bytes down to 4 rows and 452 bytes. withPartsRoster runs in about 12 stages per
  entry, so about 1,200 part rows per entry become about 130.
- Worker-only. No migration.

## 2026-10-24 — Person reconcile moves to apply (GOO-1143, encryption 10/17)

- `runtime.json` sets `PERSON_RECONCILE_MODE` to `apply`: the worker's own decision, made on the
  opened names, now writes each mention through `reconcile_person_sealed`, and v1
  `reconcile_person` is the fallback after one stale retry.
- Evidence (GOO-1143 comments): six drift reads from 2026-10-21 to 10-23, all zero
  `person_reconcile_*` codes, over about 66 synthetic reconciles on two prod test accounts,
  including the relationship guard, role-to-name, rename, delete and pet-versus-person cases.
  Real prod volume in the window was near zero. Nick approved the flip after 2026-10-24 08:10Z.
- Watch `person_reconcile_stale` and `person_reconcile_fallback` for 48 hours with the SSM read.
  A steady fallback rate means switch back: set `shadow` and release again; both modes write the
  same rows.

## 2026-10-23 — The vault passes on collection_grant_missing (GOO-1020)

- `worker/src/vault/refusals.ts` lists `collection_grant_missing` at 409, beside
  `processing_withdrawn`. The admit RPCs raise it while the `collection_grant_gate` switch is on
  and the account holds no live collection grant of its own. Unlisted, the vault answered it as
  `upstream_rejected` (502), so on the vault write path the app could not tell it apart from any
  other upstream failure: its keep-and-retry handling and the fresh-grant ask (GOO-1020 B1, B2)
  never ran. The app rethrows `{error: "collection_grant_missing"}` as
  `collection_grant_missing [code=409]`, which B1's `asServerGrantRefusal` (#1181) matches.
- Needs a worker deploy. While the GOO-1143 shadow runs, take the SSM drift read first: a release
  deletes the only drift log.

## 2026-10-23 — Auth drift manifest follows production: goodparts.ai and the live hook (goodparts-t54)

- `supabase/manifests/auth-config-drift.json` catches up with four changes production made without
  it, which had `backend-migration-drift.yml` red on every daily run since 2026-10-08. The two
  `auth.hook.custom_access_token.*` entries are deleted: the GOO-855 hook was enabled in production
  on 2026-10-08 00:29Z, so local and prod agree. `auth.site_url` is `https://goodparts.ai` and
  `auth.additional_redirect_urls` is `https://goodparts.ai/auth/callback**` plus the Vercel
  callback: goodparts-web has served goodparts.ai since #415/#417 (app.feelingmindful.com 404s),
  and production's Auth URL configuration followed in the dashboard between the drift runs of
  2026-10-11T18:36Z and 2026-10-12T21:58Z. No commit or bead records that owner step; the daily
  runs do. `verified_at` moves to 2026-10-23 (run 39919633067's read-only GET).
- `scripts/check-auth-drift.test.mjs`: the GOO-855 test now pins the hook as on locally with no
  manifest entry, and a new test pins the two URL values. The fifth stale entry, Apple's
  `client_id` with `com.feelingmindful.simpleritual`, is SIM-236's and is left alone here.

## 2026-10-23 — Simple Rituals sessions bind to app=simplerituals (SIM-236)

- bind-session now accepts `app=simplerituals` (ADR 022 D12): an asserted bind for an anonymous
  session, or an Apple id_token whose aud is Simple Rituals' bundle id
  `com.feelingmindful.simplerituals`. Simple Rituals is Apple-only for binding (GOO-822), so no
  Google client maps to it: its iOS client `…i35bukia4je0e2ab6chsbki9lj99lool` stays refused
  (`token_wrong_azp`), for every app. No app's token binds another app's session (`app_mismatch`).
- No migration: the `session_apps` CHECK, `bind_session_app`'s argument check and the access-token
  hook already list `simplerituals`, and GOO-854's app_scope policies already scope
  `app_simplerituals.rituals`, `.completions` and `.profile` to it. New
  `tests/session_apps_simplerituals_test.sql` (32 checks) pins that end to end, including RLS
  under the hook's own claims.
- Production's Apple provider lists `com.feelingmindful.simplerituals` since 2026-10-23 (Nick added
  it in the Supabase dashboard), so GoTrue accepts a Simple Rituals Apple id_token; the auth drift manifest
  and its test now expect it. The function is deployed by hand after merge.

## 2026-10-23 — Seeding prompts checks the collection grant when the gate is on (GOO-1020 C3)

- New migration `…_collection_grant_gate_seed_prompts.sql` restates `seed_prompts` from
  `pg_get_functiondef` with C1's block added after the withdrawal check and before any write.
  When `collection_grant_gate` is on and the account has no live own grant, it refuses with
  `collection_grant_missing` (P0001). The first part's name and the focus are text the person
  wrote (Nick, 2026-10-23).
- New pgTAP test `tests/collection_grant_gate_seed_prompts_test.sql` covers: switch off seeds;
  refusing with no grant claims nothing; a carried grant is refused; an own grant seeds; a
  withdrawal still answers first. Inert on merge: the switch is seeded off.

## 2026-10-23 — The GoodParts edge functions check the collection grant (GOO-1020 D)

- New migration `…_collection_grant_refused_rpc.sql` adds `public.collection_grant_refused(uid)`:
  the gate switch is on and the account has no live own grant. It is SECURITY DEFINER and
  service_role only, like `has_withdrawn_processing`. An invoker version would need USAGE on
  schema `private` for service_role. It is GoodParts only, with no app argument, because
  `feature_enabled` reads a missing switch row as on.
- `transcribe`, `suggest-part-names`, `recall-answer` and `embed-query` each ask it, with the
  service key, before sending anything to AssemblyAI or Bedrock. All four now require
  `SUPABASE_SERVICE_ROLE_KEY`.
  - Refusals: 403 `collection_grant_missing`. A failed lookup is 503
    `collection_gate_unavailable` (fail closed).
  - `transcribe` and `suggest-part-names` also refuse an account that has withdrawn collection
    (403 `processing_withdrawn`), which neither checked before (Nick, 2026-10-08).
  - The shared code is `collection-gate.ts`, four byte-identical copies. recall-answer's suite
    tests it and fails on drift.
- New pgTAP test `tests/collection_grant_refused_test.sql`. Deploy the four functions by hand,
  and only after the migration has applied in production: they fail closed (503) without the
  RPC. Canary first, then verify each deployed `deno.json` (`docs/kill-switches.md`).

## 2026-10-23 — Import, Visits and reanalysis check the collection grant when the gate is on (GOO-1020 C2)

- New migration `…_collection_grant_gate_import_visit_reanalyze.sql` restates
  `import_entries_sealed`, `create_visit_sealed` and `reanalyze_entry` from `pg_get_functiondef`
  with C1's block added. When `collection_grant_gate` is on and `private.has_live_collection_grant`
  is false, each refuses with `collection_grant_missing` (P0001). The first two check after
  `account_claimed`. `reanalyze_entry` checks after the withdrawal check. An import is refused
  whole.
- New pgTAP test `tests/collection_grant_gate_import_visit_reanalyze_test.sql` covers each path
  with the switch off, refusing without a grant and writing nothing, admitting with one, plus a
  carried grant and ordering. Inert on merge: the switch is seeded off.

## 2026-10-23 — The take admits check the collection grant when the gate is on (GOO-1020 C1)

- New migration `…_collection_grant_gate_submits.sql` restates `submit_entry_sealed` and
  `submit_audio_entry` from `pg_get_functiondef` with one block added. When the switch is on and
  `private.has_live_collection_grant` is false, the block refuses with `collection_grant_missing`.
  It runs after the account lock, the withdrawal check and `account_claimed`, and before the
  replay lookup and any write.
- `manifests/admit-rejection-codes.json` adds the code with the same classification as
  `processing_withdrawn`, for the same reason.
- New pgTAP test `tests/collection_grant_gate_submits_test.sql` covers all five doors with the
  switch off, refusing without a grant, admitting with one, plus carried grants, retired versions
  and ordering. `import_entries_sealed`, `create_visit_sealed` and `reanalyze_entry` follow in C2.

## 2026-10-23 — The collection-grant check exists, behind a switch seeded off (GOO-1020 A)

- New migration `…_collection_grant_gate.sql` adds `private.has_live_collection_grant(uid, app)`.
  It is true only for the account's own collection row for the app that is unrevoked, not carried
  from a claimed anonymous account, not stamped by account deletion, and at a published, unretired
  disclosure version. It is the reading goodparts-web makes for the connector (GOO-1021). No client
  or service role may call it.
- The `kill_switches` key check now admits `collection_grant_gate`, and GoodParts' row is seeded
  with `enabled = false`. On will mean "enforce". It stays off until build 100 (retired consent
  version 2026-10-01) is gone from devices. Never delete the row: `private.feature_enabled` reads
  a missing row as on.
- Inert on merge: nothing calls the helper yet. Part B adds the admit-path refusals and the
  `collection_grant_missing` rejection code together, because migration hygiene fails a manifest
  code that no admit RPC raises.
- New pgTAP test `tests/collection_grant_gate_test.sql` covers every case. `tests/kill_switches_test.sql`
  lists the new row. `docs/kill-switches.md` documents the switch.

## 2026-10-23 — The binary16 vector codec has its own module

- `worker/src/halfvec.ts` now owns pgvector's binary16 conversion and `halfvec_send` encoding.
  `vector-search.ts` keeps cosine distance and ranking, and re-exports the codec functions so
  existing imports keep working. The byte format, rounding, distances and ranking are unchanged.

## 2026-10-22 — A used-up trial still reads everything it recorded (GOO-1149)

- New pgTAP test `tests/trial_exhausted_reads_test.sql`: an account that never subscribed, with
  `trial_entries_used = 5` and the paywall switch on, has its sixth take refused with
  `trial_exhausted`, and can still read its entries and their content, parts, insights (direct and
  `vault_insights()`), `system_edges()`, `system_edges_for_part()` and `vault_system_edges()`.
- It pins the app's "stays yours to read" line on the trial-gate screen (GOO-1150): a read path
  that starts checking the subscription fails this test before the copy goes false. Test only; no
  migration.

## 2026-10-22 — The vault refuses a write that names no account (GOO-1168 follow-up)

- A vault POST without `x-goodparts-expected-uid` is now refused with 409 `account_mismatch`, like
  one that names another account. GETs stay unpinned.
- Safe now: every app build that calls the vault has sent the header on every call since the vault
  client landed (GOO-1034 PR2), and the GOO-1168 OTA that reads the 409 as `session_mismatch` is
  published on both production runtimes (iOS `2f6132dfd40e`, Android `1be4164ec62f`). A client
  that sends no header is no app build.
- The vault tests send the header from every POST helper; `http.test.ts` takes it from the
  bearer token's own `sub`.

## 2026-10-22 — The dead-prefix sweep erases (GOO-1170)

- `runtime.json` no longer sets `DEAD_PREFIX_SWEEP_DRY_RUN`, so the hourly sweep erases what it selects.
- The dry run ran from 06:07Z on image `c633cdde` with no errors. The entry-audio bucket held 0 objects,
  so there were no candidates; the sweep logs a `dead_prefix_sweep` line only when a pass selects objects.
- The selection rule is unchanged: no `auth.users` row for the prefix, no entry naming the object, older than 3 h.

## 2026-10-22 — A token outlives neither its sign-out nor its account delete in Storage (GOO-1170)

- An access token stays valid until `exp`, and the entry-audio policies read only its claims, so after
  delete_account (or a sign-out) it kept uploading to, reading, updating and deleting under its own
  prefix for up to 3600 s. Measured on a local stack for a uid with no auth.users row. Migration:
  `public.app_session_live()` (true only while auth.sessions holds the token's session_id for the
  same uid, inside not_after; a missing or malformed session_id is false, every GoTrue user token
  carries one) and a RESTRICTIVE `objects_session_live` on storage.objects for authenticated, on
  every bucket. The connector's GOO-935 guard stays as it was; service_role bypasses RLS.
- The worker's dead-object sweep (`dead-prefix-sweep.ts`, hourly on the poll loop): an entry-audio
  object whose uid has no auth.users row, which no entries row names (`audio_object_key`,
  `audio_path`), and which is older than the signed upload URL's 2 h plus an hour is erased through
  the Storage API, at most 200 objects and 20 s per pass. Per object, not per prefix: a claimed
  anonymous account's recordings stay under the deleted anonymous uid's prefix while a live entry
  names them (20261011000000). It covers what RLS cannot: a signed upload URL minted before the
  delete runs as Storage's superuser for 2 h. Logs carry codes and counts only. `DEAD_PREFIX_SWEEP_DRY_RUN=true` lists without erasing;
  `scripts/dead-prefix-sweep.ts --dry-run` runs one pass from a shell. This also closes the late-retry
  leak 20260724000008 accepted.
- The first release runs the sweep as a dry run: `runtime.json` sets `DEAD_PREFIX_SWEEP_DRY_RUN` to `"true"`.
  It lists and counts but erases nothing. Remove that line once a prod dry run has been reviewed.

## 2026-10-22 — The vault holds a write to the account it names (GOO-1168)

- Every vault POST (the writes, the name edits, the export) whose `x-goodparts-expected-uid`
  header is not the verified token's `sub` is refused with 409 `account_mismatch`. The check runs
  in `admit` on the head, before any per-`sub` bucket is spent or any body read, and again in the
  handler on the full request. An empty, malformed or repeated header counts as a mismatch. The
  refusal is logged as `vault_account_mismatch` with the caller's uid only.
- This is the server half of the GOO-557 guard on the vault path. The RPCs check the same header,
  but the vault sends them the verified `sub`, so before this a write queued under one account and
  sent with another's session reached the RPC as the new account's.
- A POST without the header is still let through, so nothing changes for a client that sends
  none. Every app build that calls the vault (GOO-1034 PR2 on) already sends the header on every
  call. Make it required (a missing header refused like a wrong one) once the GOO-1168 app OTA is
  published, so that every build reads the 409 as `session_mismatch`.
- GETs are not pinned: a read names no account of its own.

## 2026-10-22 — The vault answers a scope refusal 403 and a shredded account's write 410 (GOO-1169)

- `postgrest.ts`: a PostgREST 401 is still `401 not_authenticated`, and so is a 403 whose RPC raised
  `not_authenticated` (28000). Any other 403 (42501: `app_scope_required`, an RLS or grant refusal)
  is now `403 forbidden`, so the app no longer reads a valid session refused a scope as signed out.
  The GOO-1166 smoke test met this on `/system/edges` with an unbound session.
- `sealed-call.ts`: a write whose keys failed with `KeyShreddedError` (a deleted account, or a
  claimed source, whose token outlives it) is refused `410 gone` instead of going to the plaintext
  twin. The FK on `auth.users` already blocked those writes; this closes the path for any future
  table without one. `NameKeys.failure` exposes the load failure; the pipeline does not read it.
- App readers, checked read-only: they match on the code, not the status. `forbidden` and `gone`
  are unknown codes there, so a take fails as terminal (no retry) and its audio is kept, the
  conservative branch in `audioCleanupPolicy.ts`.

## 2026-10-22 — deploy.test.mjs gets a vault-off runtime fixture (GOO-1166)

- #1154 committed `VAULT_ENABLED: "true"` in `runtime.json`, and nine release-mechanics tests read
  the committed runtime, so they met the vault-on gates (`DecryptVolumeAlarm`, the key list) and
  main's Worker check went red. They now run against a vault-off copy, passed to `deploy()` through
  a new `runtime` dependency; production still releases the committed file.
- The committed state stays pinned: one test expects `VAULT_ENABLED` `"true"` and no key in the
  file, and one releases the committed runtime through `deploy()`, refused without the alarm and
  sent with the publishable key added when the stack has it.

## 2026-10-22 — The worker switches the vault on (GOO-1166)

- `runtime.json` sets `VAULT_ENABLED` to `"true"`, the only change. On the next release `deploy.mjs`
  adds the project's publishable key, and refuses unless the stack outputs `DecryptVolumeAlarm`.
  `/vault/v1/*` answers after that release, and the decrypt-volume publisher starts with it.
- The app still reads and writes nothing through the vault: the `vault_reads` and `vault_writes`
  kill switches stay off until a separate decision. The smoke test uses a fresh anonymous
  account, deleted afterwards.

## 2026-10-21 — The vault's publishable key and decrypt-volume alarm, before it goes on (GOO-1166)

- Worker: the vault's codec counts the sealed values it opens per `sub`
  (`src/vault/decrypt-volume.ts`). Each minute the worker publishes the largest count and the
  total to CloudWatch `GoodParts/Vault`, with no uid dimension (`src/vault/metrics.ts`, SigV4
  query protocol). A `sub` that passes the threshold logs `vault: decrypt_volume_high {uid}`
  once per window. `readVaultConfig` refuses a secret key as `SUPABASE_ANON_KEY`.
- AWS: `DecryptVolumeAlarm` (`MaxDecryptsPerSub` > 10,000 a minute) goes to `SecurityAlerts`.
  The topic admits `cloudwatch.amazonaws.com`, and `GoodPartsWorkerRuntime` gains
  `cloudwatch:PutMetricData` on that namespace only. All three are an administrator update.
- Deploy: with `VAULT_ENABLED` on, `deploy.mjs` refuses to release until the stack outputs
  `DecryptVolumeAlarm`. It adds the project's one `sb_publishable_` key, read from the Supabase
  CLI's key list, to the runtime it sends the host. `runtime.json` may not hold the key, and
  `VAULT_ENABLED` must be exactly `true` or absent.
- Rollout doc (README "Switching the vault on", decision 031): the alarm, the threshold and why,
  the administrator update, and a metric check after release. The smoke test now uses a fresh
  anonymous account, deleted afterwards.

## 2026-10-21 — The vault's findings route sees sealed-only insights (GOO-1165)

- Migration: `vault_entry_insight_refs(p_entry_id)`, an owner-scoped SECURITY DEFINER read of the ids
  and expiry of the caller's insights citing one entry, sealed-only ones included; the
  `insight_entries(insights(id,expires_at))` embed hid those behind `insights_select_own`
  (20261018001100), so Home's completion card could miss an insight the vault-backed Insights tab
  shows. App guard first, connector refused, granted to authenticated; the grant surface, app-guard
  coverage and RPC matrix updated; pgTAP `vault_entry_insight_refs_test.sql` (11).
- Worker: `GET /vault/v1/entries/:id/findings` drops the embed from its select and attaches the RPC's
  rows in the embed's shape, so the app's `entryFindingsMapper` is unchanged. Unit tests and an
  integration test with a sealed-only insight.

## 2026-10-21 — The plan for turning the vault on in production (GOO-1166)

- Docs: `worker/aws/README.md` gains "Switching the vault on", a checklist with a rollback per
  step. It covers each variable `readVaultConfig` needs, how the host gets its environment, and
  which variables are missing today: `VAULT_ENABLED` and `SUPABASE_ANON_KEY`. It records that
  the vault needs no new KMS key, key version or IAM. The order is config and release, a smoke
  test as a test account, `vault_reads`, PR3, then `vault_writes`. Decision 031 records what is
  left to Nick. No production change.

## 2026-10-21 — The vault's write routes send the sealed forms (GOO-1121 11b-4)

- Worker: with the caller's keys, the entry, letter, audio-letter, Visit, relationship and import
  routes call the sealed RPCs 11b-1 to 11b-3 added, sealing the content under the row's key version
  beside the plaintext; keys off, the twins as before. One shared fallback rule
  (`vault/sealed-call.ts`, moved out of name-edits.ts): retry once on a stale code, fall back at
  once on a bug-signal code, report by code alone to Sentry. The roster lookup reads the sealed name
  too. Unit tests (`writes-sealed.test.ts`) and an integration test over the real RPCs
  (`vault-writes.integration.test.ts`, with the stand-in now shared).

## 2026-10-21 — Visits and relationship edits take sealed forms (GOO-1121 11b-3)

- Migration: `create_visit_sealed` and `update_person_relationship_sealed` store the vault's sealed
  label, note and relationship beside the plaintext SQL writes, a copy exactly where a plaintext is
  written, under the Visit's form version or the person's own; the plaintext twins call them with no
  sealed form. pgTAP `sealed_visits_relationships_test.sql` (24); the grant surface, app-guard
  coverage and RPC matrix updated.

## 2026-10-21 — The import takes sealed forms (GOO-1121 11b-2)

- Migration: `import_entries_sealed` stores the vault's sealed transcript for every imported entry
  beside the plaintext SQL parses and writes, under the form's key version, and refuses with
  `22023 sealed_transcript_mismatch` unless the plaintext list the vault sealed is what SQL parsed;
  the plaintext twin calls it with no sealed form. pgTAP `sealed_import_entries_test.sql` (18); the
  grant surface, app-guard coverage, RPC matrix and the two import body pins updated.

## 2026-10-21 — The entry submits take sealed forms (GOO-1121 11b-1)

- Migration: `submit_entry_sealed`, `submit_letter_entry_sealed` and
  `submit_audio_letter_entry_sealed` store the vault's sealed transcript and letter addressee beside
  the plaintext SQL writes, under the take's key version, and refuse with `40001 stale_letter_addressee`
  unless the addressee the vault sealed is the one SQL resolved; the plaintext twins call them with
  no sealed form. pgTAP `sealed_entry_submits_test.sql` (40); the grant surface, app-guard coverage,
  RPC matrix and the withdrawal-order pin updated.

## 2026-10-21 — The vault's reads open sealed values, and the rest of the app's reads (GOO-1034 PR1)

- Worker: every vault read opens with the sealed codec while sealing is on, its select list carrying
  the `_enc` siblings and `key_version`; `/insights` and `/visits` read their vault RPCs; new reads
  for a part, its appearances and undoable merge, an entry's findings, letters, part suggestions and
  runs, system edges (opened into the candidate shape) and a person's related parts (`vault/reads.ts`).
  Per-sub bucket 60 burst and 120 a minute, per-IP 180 and 360, reviewed in decision 031. Unit tests
  (`reads.test.ts`, the routes and limits pins) and `vault-reads.integration.test.ts` over the real
  RPCs.

## 2026-10-21 — Dark vault routes for the name edits (GOO-1145 PR4c)

- Worker: eight vault routes for rename, merge, undo, confirm and delete of parts and persons
  (`vault/name-edits.ts`), dark behind `VAULT_ENABLED`. The five that write a name seal the name,
  aliases, indexes, description or summary and the mentions' name under the row's own key version
  (`NameKeys.at`) and send them to the sealed RPCs with the plaintext; a merge also sends the
  survivor's name as read (`p_survivor_name`, the `stale_name` check of PR4b and #1137). A
  stale refusal is retried once, then the plaintext twin is called and logged by code. `name-forms.ts` mirrors the SQL's
  name and alias rules. The PostgREST client reads a 204 as null. Unit tests (name-forms,
  name-edits, name-keys, the body caps) and an integration test over the real RPCs.

## 2026-10-21 — reconcile_person's 10-argument overload is dropped (GOO-1157)

- Migration `drop_reconcile_person_10arg`: drops `public.reconcile_person(uuid, text, mention_kind,
  text, numeric, numeric, numeric, uuid, text, text[])`, the form the worker deployed before
  GOO-1155 called. The 12-argument overload stays, with no grant to any role (the worker calls it
  as postgres, its owner); the migration refuses to apply without it. Gate: the worker from main
  9e519e969 (`reconcileV1` passes 12 arguments) has been live since 2026-10-21 06:42Z, and no edge
  function, script or SQL body calls the 10-argument form. pgTAP: `model_outputs_sealed_only_test.sql`
  asserts the overload is gone (18); the signature pins in `reconcile_person_sealed_test.sql` and
  `reconcile_person_effective_date_test.sql` move to the 12-argument form, and every test call
  passes the two sealed-context arguments as null.

## 2026-10-21 — The reads the vault needs, and the rollout switches (GOO-1034 PR0)

- Migration: `vault_insights`, `vault_insight`, `vault_system_edges`, `vault_undoable_merge`,
  `vault_related_parts_for_mention` and `vault_list_visits`, SECURITY DEFINER reads for the vault that include sealed-only
  rows and the sealed siblings RLS and the direct RPCs withhold from old bundles, which stay as they
  are; `private.system_relationship_candidates` takes `p_include_sealed_only`; `kill_switches`
  gains `vault_reads` and `vault_writes`, seeded off. pgTAP `vault_read_rpcs_test.sql` (35); the
  grant surface, app-guard coverage, RPC matrix and kill-switch seed pins updated.

## 2026-10-21 — A sealed part merge refuses a survivor name the vault no longer sealed (GOO-1145 PR4a follow-up)

- Migration `sealed_part_merge_stale_name`: `merge_parts_sealed` takes `p_survivor_name`, the
  survivor's name as the vault read it, and refuses with `40001 stale_name` unless it is the
  survivor's name under the account lock. A rename by case alone between the vault's read and the
  lock keeps the key version and the alias list, so a merge that kept the survivor's name wrote
  the current spelling to the part and its moved mentions beside ciphertext of the old one (the
  person merge's hole, Copilot's review of #1136, fixed the same way in PR4b). Part of the sealed
  form; the old signature is dropped (no caller before PR4c) and the body restated; `merge_parts`
  passes null. pgTAP `sealed_part_name_edits_test.sql` (49); the grant surface, name-function
  grants and app-guard coverage pins follow.

## 2026-10-21 — The person name edits take sealed forms (GOO-1145 PR4b)

- Migration: `rename_person_sealed` and `merge_persons_sealed` store the vault's sealed name,
  aliases, blind indexes, given summary and the mentions' name beside the plaintext SQL writes,
  under the rows' key version, and match blind-index probes within the kind; the plaintext twins
  call them with no sealed form, and refuse with `40001 stale_aliases` unless the alias list the
  vault sealed is the one SQL wrote. The merge also takes the survivor's name the vault sealed for
  the moved mentions and refuses with `40001 stale_name` unless it is the survivor's name under
  the lock: a rename by case alone between the vault's read and the lock keeps the key version
  and the aliases, and would otherwise leave the mentions' plaintext and ciphertext disagreeing
  (review of #1136). Both set the seal guard's `app.sealed_write` mark around their alias write,
  as PR4a's part edits do, and revoke `service_role`'s default EXECUTE. The rename keeps
  GOO-1156's applied person event. pgTAP `sealed_person_name_edits_test.sql` (44); the grant
  surface, app-guard coverage, RPC matrix and five body pins updated.

## 2026-10-21 — The part name edits take sealed forms (GOO-1145 PR4a)

- Migration: `rename_part_sealed`, `merge_parts_sealed` and `confirm_part_suggestion_sealed`
  store the vault's sealed name, aliases, blind indexes and description beside the plaintext SQL
  writes, under the row's key version, and match blind-index probes in their collision and
  lookup checks; the plaintext twins call them with no sealed form. A rename or merge refuses
  with `40001 stale_aliases` unless the alias list the vault sealed is the one SQL wrote.
  `undo_merge` restores the survivor's sealed name forms. pgTAP `sealed_part_name_edits_test.sql` (37); the grant surface,
  app-guard coverage, RPC matrix, list-writer and rename pins updated.

## 2026-10-20 — service_role loses EXECUTE on the name functions GOO-1134 left (GOO-1152)

- Migration `name_function_service_role_grants` (grants only): revokes `service_role`'s default
  EXECUTE on `undo_merge`, `rename_part`, `rename_person`, `reconcile_part`, `reconcile_part_v2`,
  and every overload of `reconcile_person` and `reconcile_person_sealed`. Nothing uses it. The worker connects as `postgres`, which owns them
  (production `pg_stat_activity`, 2026-10-20). The app calls the three client RPCs as
  `authenticated`, which keeps its grant. `reconcile_part` v1 is reached only through
  `confirm_part_suggestion`, a definer. The person reconcilers are called only by the worker. No
  edge function, goodparts-web code or script calls any of them.
- Tests: `name_function_grants_test.sql` pins the exact grants of all seven and `service_role`'s
  refusal. `reconcile_part_v2_test.sql` and `reconcile_person_sealed_test.sql` no longer expect a
  `service_role` grant.

## 2026-10-20 — The claim rekey reseals merge snapshots (GOO-1132)

- Worker: `sealing/claim-snapshots.ts`. After the claimed rows are resealed, `rekeyClaim` reads the
  destination's `part_merge_history`. Each nested row (parts, entry_parts, relationships) with a
  value under the claimed source's key is resealed whole under the destination's current key:
  every nested value is opened (source key, or the destination's at its version) and sealed again,
  blind indexes are recomputed, and `key_version` is set. The write is a compare-and-set on xmin
  under the destination's lock. A value neither key opens is refused by table and column
  (`claim_snapshot_refused`) and charges the rekey, holding the source's key. The decrypt allowlist
  names the module, with a guard on its log arguments. Every claim source still outstanding for
  the destination is tried, not only the one whose rekey runs (rows still listed, or a
  `claim_rekey` not yet erased), so two claims pending at once cannot refuse each other's bytes
  in a shared or mixed snapshot; a nested field that is neither absent nor a sealed value is
  refused, never read as absent (review of #1133).
- Migration `undo_merge_lists_restored_rows`: while a claim rekey is outstanding for the account,
  `undo_merge` lists the rows it restores from the snapshot in `private.claim_sealed_reowns` under
  each outstanding source, since they may hold sealed values under that key again; the rekey's
  guard waits for them and its next pass reseals them. An anchored splice (review of #1133).
- Tests: integration covers a snapshot the source took before the claim and one the claimer took
  before the rekey; both reseal, and `undo_merge` restores rows the claimer's key opens. It also
  covers an untouched destination-only snapshot, a tampered nested value, a second source's
  snapshot and a mixed one resealed in the first source's pass, and an undo between the live
  reseal and the snapshot pass. Unit tests cover the rekey's order (rows, then snapshots, then
  sweeps), deferral and refusal, and the rebuild over several sources with a malformed field.
  pgTAP `undo_merge_lists_restored_rows_test.sql` (5).

## 2026-10-20 — A claimed row reads under its source's key before the rekey (GOO-1158)

- Worker: the opener tries each listed claim source's key after the user's own
  (`sealing/claim-sources.ts`), so a claimed row read between the claim and its rekey opens and,
  in sync, marks no taint; a divergent value still marks, and the AAD still refuses any other
  owner's ciphertext. `preloadedOpenerDeps` and `loadNameKeys` copy the sources' keys before the
  lock and destroy them on release; a version that fails leaves the others to load. A source key
  (or the source list) that fails for a reason that may pass is strict like the user's own: a
  `strictKeys` read throws `SealingKeysUnavailableError`, so the echo check retries instead of
  failing closed; a key gone for good still falls back. No migration.
- Tests: `opener-claim-sources.test.ts` (17), `claimed-run-untainted.integration.test.ts` (a full
  run on a claimed account before its rekey marks nothing; 155 marks on the previous opener).

## 2026-10-20 — A claim carries the source's pending name_events (GOO-1132)

- Migration `claim_carries_name_events`: `claim_anonymous_data` re-owns the source's
  `name_events` to the claimer (`key_user_id` stays the source's) and sends the claimer a
  `rename_propagation` message. The `deletion_register` trigger keeps a `claim_rekey` outstanding
  while any event is keyed to its source, so the source's key outlives them. The claim coverage
  test lists `name_events.user_id` as handled. The person fold (`claim_fold_persons`, an anchored
  splice) points a folded person's pending events at the claimer's namesake it folded into, so
  their scope is the entries the fold moved (review of #1131).
- Worker: the person rename drain opens an event's old name under its `key_user_id`'s key, and
  defers (`PersonRenameDeferredError`, redelivered) while a row in its scope, a person's own row
  included, is still listed for the claim reseal. The plan records the version of every row it
  read, rewritten or not, and the write refuses (redelivered) if any moved since: a reseal that
  lands between the read and the write would otherwise leave stale ciphertext refused and the
  event deleted (review of #1131).
- Tests: pgTAP `claim_moves_name_events_test.sql` (9) and
  `claim_folded_person_keeps_rename_event_test.sql` (4); integration
  `claim-name-events.integration.test.ts`: an anonymous rename pending at sign-in waits for the
  reseal, then renames the claimed sealed-only summary under the claimer's key, with the old name
  opened under the source's; a person row still listed defers the drain with its summary in
  plaintext; a rename of a person the claim folds reaches the moved entries' prose. The
  person-rename integration test pins that a scoped row moved under the plan writes nothing.

## 2026-10-20 — A person rename reaches sealed-only prose (GOO-1156)

- Migration `person_rename_events`: `rename_person` logs an applied person rename event to
  `private.name_events` (the old name sealed when it was, else plaintext) and sends `{user_id}` on
  `rename_propagation`. `private.purge_stale_name_events()`, hourly (`purge-stale-name-events`),
  deletes applied events older than a week. Anchored splices; the SQL propagation is unchanged.
- Worker: before deleting an applied person event, the rename drain renames the sealed-only values
  in `propagate_person_rename`'s scope (person summary; entry title, summary, cleaned transcript;
  part summary, description). Each is opened, renamed and resealed under the row's key version,
  seal-only, compare-and-set on xmin, in the transaction that deletes the events
  (`person-rename-sealed.ts`). Keys unavailable or a raced row leave the message for redelivery; a
  value that does not open is logged by table and column only. The decrypt allowlist names the
  module. Events are replayed as SQL applied them: each renames its old name to the next event's
  old name (the current name after the last), in order, and a value two renamed people share takes
  every transition on one opened text and is sealed once; a planned event another drain applied
  first (read before its commit, scope read after) rolls the rewrites back (review of #1129).
- `names/replace-name-occurrences.ts` ports `public.replace_name_occurrences`: exact per-character
  case classes, ICU word characters, and Postgres's Unicode 15.1 (`unassigned-in-postgres.ts`).
- Tests: pgTAP `person_rename_events_test.sql` (14). Parity integration (vectors, a code point
  sweep, case pairings, random strings). Integration `person-rename-sealed.integration.test.ts`:
  sealed-only summary, cleaned transcript and description open under the new name. Unit tests
  for the drain's ordering and redelivery. Coverage reasons and decision 031 updated.

## 2026-10-20 — suggest-parts' drafts follow the taint rule (GOO-1155)

- Worker: in a tainted run suggest-parts writes an open suggestion with no description, lists or
  quote from the draft (`suggest_parts`), keeping its name, role, confidence and the entry in its
  evidence; confirm copies those fields into the part in SQL, so a sealed copy could not follow.
  An entry naming an already-confirmed suggestion is linked with its quote sealed-only, and the
  draft's lists join the part's sealed copies alone; without keys they are left
  (`suggest_parts_lists`). No migration: the quote uses `reconcile_part_v2`'s sealed-only quote from the entry below.
- Tests: `suggest-parts-seal-only.integration.test.ts` (6).

## 2026-10-20 — Model outputs outside GOO-1146's list follow the taint rule (GOO-1155)

- Worker: analyze writes the entry's title, summary, themes and mood through `writeProseAnswer`
  (`analyze_entry`); the mood score stays plaintext. A sealed write that finds the row under
  another key version is withheld and reported, and the run still reconciles its parts. The score
  and a crisis entry's fixed safe summary (its sealed copy cleared) are no model text and are always
  written in plaintext, in their own generation-guarded write first when tainted, so a superseded
  run stops and a crisis rerun never keeps its old summary. A part's description and the mention's quote
  go to `reconcile_part_v2` as their sealed copies alone when the run is tainted. detect-persons withholds
  the relationship and writes the mention's context sealed-only, in shadow (v1) and apply mode.
  suggest-prompts asks the model nothing and writes nothing while tainted (`suggest_prompts`).
  Nick's picks, 2026-10-20: A1, B, C1, D1.
- Migration: `entries.themes` nullable; `reconcile_part_v2` writes a null description with a
  sealed copy sealed-only (rule C, never over a user-set one, a null with no copy still keeps),
  and a null quote with a sealed copy the same way;
  `reconcile_person` gains a 12-argument overload with `p_context_enc`, `p_key_version` (the
  10-argument one stays for the deployed worker and is dropped after the deploy);
  `reconcile_person_sealed` takes a sealed-only context. pgTAP `model_outputs_sealed_only_test.sql`
  (19).
- Tests: `model-outputs-seal-only.integration.test.ts` (12): in sync, tainted and keys-down per
  channel, persons in both reconcile modes.

## 2026-10-21 — Prompt reasons withheld; memory and insights sealed-only (GOO-1146 PR-B3)

- Worker: a tainted run writes the disambiguation prompts without `reason` and no rename prompt;
  synthesize-memory writes a tainted memory, key_insights and insights sealed-only, deciding at
  write time inside its transaction, and rolls back without keys; an insight title that cannot be
  read is left out of the plan.
- Migration: memory's lists and insights' title and body nullable; `insights_select_own` requires a
  title and a body; `insights.ref_entry_ids`, matched by `scrub_entry_artifacts` and
  `entry_delete_residue`; `expire_insights_naming` expires sealed-only insights. pgTAP
  `sealed_only_memory_insights_test.sql` (12).
- Tests: a taint scope holds through `sql.begin` under a saturated pool; decoy suites updated for
  the tainted paths; withhold and unreadable-title cases.

## 2026-10-21 — A part's description and lists can be written sealed-only (GOO-1146 PR-B2b)

- Migration: `parts.triggers`/`beliefs` nullable; `merge_parts`, `undo_merge` and
  `confirm_part_suggestion` keep and carry sealed-only descriptions and lists instead of rebuilding
  them from the plaintext; `private.system_relationship_candidates` offers no edge whose endpoint
  holds a sealed-only description, summary or list. pgTAP `sealed_only_part_profiles_test.sql` (25).
- Worker: rederive-part-profile writes a tainted description and lists sealed-only (withheld for
  want of keys, the resynthesis re-sends it); suggest-parts' `unionLists` keeps a sealed-only list
  and leaves one that does not open.
- Decision 031: B2b notes; suggest-parts' draft lists noted for GOO-1155.

## 2026-10-20 — A claim keeps the source's sealed values; the rekey opens them (GOO-1154)

- Migration `claim_keeps_sealed_values`: `private.claim_sealed_reowns` lists the rows a claim moves
  with sealed values still under the source's key. On a re-own the claim marks (`app.claim_source`
  = the old owner, the new owner the caller), `seal_guard` rule B keeps the sealed values, blind
  indexes and key_version and lists the row; every other re-own nulls them as before. The claim and
  `delete_app_data_goodparts` are anchored splices; `seal_guard` is restated, with rule B the only
  change.
  `parts_track_description_provenance` (GOO-1146 B1) is restated so that a marked re-own keeps a
  sealed-only description's stamp, matching the guard.
  `merge_persons` (GOO-1146 B2) lists a primary that takes a listed row's sealed-only summary,
  under every source the secondary was (the list is keyed by table, row and source), so the rekey
  reseals it. A trigger on `deletion_register` keeps a `claim_rekey` outstanding, uncharged, while
  its source has listed rows, so a worker that predates the list cannot release the source's key.
- Worker: the sealer leaves a listed row alone. The claim rekey first reseals the list
  (`sealing/claim-reseal.ts`): plaintext columns from plaintext, sealed-only ones opened under the
  source's key version (`keysFor`, never creating a key) or, when a write after the claim sealed
  one under the destination's key (GOO-1146 B2), under the destination's at that version
  (`claim_reseal_opened` counts which, per table and column), and the whole row under the
  destination's current key, compare-and-set on xmin under the account lock and `app.seal_only`. A
  value that does not open stays listed, is logged as `claim_reseal_refused` by table and column
  only, and charges the rekey (`ClaimResealRefusedError`), so the source's key is kept.
  The reseal loads every listed source's keys for a row, holds its own clones of every key set, and
  reports complete only after a final read under the destination's lock finds nothing listed but
  the rows it refused.
- Coverage: the claim, delete, export and retention suites list the table; the deletion-scope
  manifest and its app copy assign it to GoodParts. The decrypt allowlist names
  `claim-reseal.ts`, which reports by table and column only.
- Tests: pgTAP `claim_keeps_sealed_values_test.sql` (26). Integration
  `claim-reseal.integration.test.ts`: a sealed-only part description and entry summary claim into
  a signed-in account and open under the claimer's key after the whole rekey. It also covers the
  sealer staying off a listed row, a tampered value, a shredded source key and a gone row. Unit
  tests cover `resealRow` and the rekey's ordering and refusal. Decision 031 records it.
- Deploy: merge, then the worker. GOO-1121 and GOO-1146 PR-B2/B3 wait for that worker.

## 2026-10-20 — Tainted model answers are written sealed-only (GOO-1146 PR-B2)

- Worker: taint tracking (`sealing/taint.ts`): the opener marks the job's AsyncLocalStorage scope
  when a sealed value opens to anything but its plaintext, or does not open; every job run and
  prose stage is a scope. `writeProseAnswer` (`sealing/sealed-only.ts`) writes a tainted answer
  sealed-only in one statement (plaintext null, `_enc` under the owner's key version), today's
  plaintext otherwise, and nothing when the keys cannot be had.
- Sites: cleanup, reflect-entry, summarize-parts, summarize-persons, map-relationships evidence,
  forecast. A clear nulls both copies. rederive writes nothing while tainted (B2b).
- Migration: `forecasts.risk_factors`/`protective_factors` nullable; `merge_persons` keeps a
  sealed-only summary. pgTAP `sealed_only_prose_targets_test.sql` (9).
- Tests: taint and sealed-only unit suites, the run-scope tests (pipeline, resynthesis), and
  `tainted-answers-seal-only.integration.test.ts` (17) with decoys, numeric and list in-sync cases.

## 2026-10-20 — Sealed-only values survive the sealer and verify-and-repair (GOO-1146 PR-B1)

- Worker: the sealer no longer erases a sealed-only column (plaintext null, `_enc` set) when
  another column makes its row pending. It reads which columns are sealed-only and leaves their
  `_enc` out of the write, and seals such a row under its own key version. `verifyAndRepair`
  leaves a sealed-only copy.
- Migration: `parts_track_description_provenance` counts a sealed-only description, keeps its
  stamp across a reseal under `app.seal_only`, and compares the sealed copy when the plaintext is
  null, so `delete_entry` clears a sealed-only model description. A sealed copy the seal guard is
  about to null (a re-own, a stale copy) does not count. pgTAP
  `parts_description_provenance_sealed_only_test.sql` (12).
- Tests: seal-values and dual-verify unit cases; sealer integration cases for a sealed-only value
  kept across a reseal, and under its own key version after a second version becomes current.
- Decision 031: B1 notes, GOO-1154 for the claim, and the taint cascade as an accepted gap.

## 2026-10-20 — seed_prompts sends keys, not text (GOO-1137 PR2)

- Migration `seed_prompts_sends_keys`: `private.seed_archetype_key` and `private.seed_focus_key`
  map an onboarding answer onto its manifest key (exact match; a label or key for the first part,
  a key for the focus), and anything else onto null. `seed_prompts`, restated from its live body,
  writes the keys to `private.seed_prompt_requests` (no row when both are null) and sends
  `{user_id}`.
- The claim moves the source's request to a destination with none; when both asked, the
  destination's is kept and the source's deleted (Nick, 2026-10-19), after the re-send so the
  claim locks the message, then the request, as the worker's retire does (a two-session test
  reproduced the deadlock the other order caused). `export_account_data()`, and
  `export_account_data_sealed()` where it exists, carries the pending request as
  `seed_prompt_request` (Nick, 2026-10-19). Both are anchored splices of the live bodies.
- `private.purge_seed_prompt_requests()`, hourly by pg_cron (`purge-seed-prompt-requests`),
  deletes a request older than a day that no queued message names. No client role can run it.
- Tests: pgTAP `seed_prompts_sends_keys_test.sql` (31), including that no seed_prompts message
  holds anything but a user_id. The claim, export, export-key and retention coverage suites are
  updated. `seed-prompt-hints.test.mjs` pins both maps and the send to the manifest. A worker
  integration test runs the app's call through the drain. Decision 031 and the data map record it.
  Worker: `retireSeedRequest` keeps the request while another message for the user is queued
  (a claim can leave two; review, Sentry), with unit and integration tests. PR1's worker already
  reads both shapes, so the merge needs no deploy first; the deploy brings that retire rule.

## 2026-10-20 — The data export opens sealed values (GOO-1153)

- Migration: `export_account_data_sealed()`, `export_account_data()` with each sealed sibling and
  the row's `key_version` kept (embeddings, blind indexes and the device token still dropped). Its
  body is the live `export_account_data()` body with a new name and drop list; pgTAP holds the two
  equal. `authenticated` and `service_role` may execute it; the app RPC registries list it.
- Vault: `POST /vault/v1/export` calls it and opens every sealed text and json field under the
  caller's key (`vault/export.ts`, by `SEALED_TABLES`), the merge snapshot and the rows inside it
  included, then drops the siblings, so the document keeps `export_account_data()`'s shape. A value
  that does not open falls back to its plaintext; with none it exports as null and is named in
  `unreadable` (reason `does_not_open`). Keys that cannot be had for now fail the export with 503 `upstream_unavailable`
  (the sealed codec now tells them from a value that will not open). The export uses the sealed
  codec while sealing is on (`exportCodecFor`); the reads are unchanged.
- Tests: pgTAP `export_account_data_sealed_test.sql` (13), unit `vault/export.test.ts`, route and
  codec cases, and `export-opens-sealed.integration.test.ts`: a sealed-only summary exports opened,
  in-sync rows across every sealed table export exactly as `export_account_data()`, and an
  unopenable value is named. Merge before the worker deploy: nothing calls the function until then.
- Migration: `export_account_data()`, which old bundles call directly, names each sealed-only value
  it cannot open in a top-level `unreadable` list (reason `sealed_only`, snapshot rows included)
  with a `note` that the app must be updated for the full copy; neither key appears otherwise.
  Both exports are `format_version` 2. pgTAP `export_account_data_sealed_only_test.sql` (12); the
  equality test compares the plaintext export without those two keys. Decision 031 records Nick's
  2026-10-20 choices in place of the OTA-adoption condition.

## 2026-10-19 — The name channels GOO-1139 left: triggered parts, suggestions, descriptions, keys off (GOO-1146 PR-A)

- detect-persons: each triggered part goes through the echo check against the parts;
  `ReconcileArgs.plainTriggeredParts` is the plaintext `p_triggered_parts` of v1 and the sealed
  call. An echo becomes the part's stored name; the sealed copy keeps the model's list.
- suggest-parts: a prompt snapshot of every part (opened beside stored) is read before the
  opened names and kept across the model call. A suggestion that echoes an opened name is
  written as the part's stored name and canonical; the match to the part uses the opened name,
  then the stored one. Without the snapshot the prompt goes without names. When the parts read
  under the lock fails for now, the check uses the snapshot alone instead of failing the entry.
  The snapshot is read before and after the prompt's names, so a name sealed anew between the
  reads is in it. The check reads the model's whole name, not the parser's 60-character cut, and
  skips an echo whose stored name is longer than the column's 60 characters.
- analyze: the echo sources carry each part's description, opened apart from the names. A copied
  opened description (whole or cut at 400 characters, case and spacing aside) that no stored one
  holds is written as that part's stored description, or none (`writtenDescriptionFor`).
  rederive-part-profile, which resynthesis prompts with the same block, reads a snapshot before
  the roster and checks its description the same way, against reads before and after the roster's
  and on the model's whole description, not the parser's 500-unit cut.
- name-keys: keys that could not be had rethrow the load's failure from their `openerDeps`, so a
  strict echo read retries (`SealingKeysUnavailableError`) or fails closed instead of reading the
  locked rows as opened = stored. Plain reads still fall back to their plaintext. The person
  roster's names open strictly, as the other echo sources do.
- Decision 031: GOO-1139's notes record the outage retry and mark the closed channels; a
  GOO-1146 PR-A section explains each. Tests: unit tests per channel, integration tests with
  seal-only decoys (detect-persons triggered parts, suggest-parts including a part deleted while
  the model answers and a key outage under the lock, analyze descriptions). No migration; worker
  deploy only.

## 2026-10-19 — The claim rekey moves embedding hashes to the claimer's key (GOO-1132 PR2, GOO-1123)

- Worker: when a `claim_rekey` finishes, `rekeyClaim` rewrites each of the destination's parts and
  persons whose `embedding_1024_hash` is HMAC(source k_hash, embed text), under any of the source's
  live key versions, to HMAC(destination k_hash, text) (`sealing/claim-rehash.ts`). A claim's
  re-owned rows kept the anonymous source's keyed hash, against decision 031's rule, and each cost
  one re-embed on the claimer's next duplicate run. The destination's own hashes, legacy sha256
  ones and hashes of since-edited text are left alone; the update matches the hash it read.
- The source's keys come from `liveVersions` and `keysFor`, which never create a key for the
  source. The rehash runs while the `claim_rekey` row still holds back the source's `content_key`
  shred, so the source's key is there to check against. It shares the drain pass's deadline: rows
  go in id-ordered chunks of 100, each read and each batched UPDATE in a short transaction under the
  sealer's lock and statement timeouts, with no KMS call inside one. A rehash out of time leaves the
  rekey `skipped`, uncharged and still holding the key, for the next pass. A table that fails logs
  `claim_rehash_failed` with the table and a sanitized cause, and the rekey still completes, since a
  stale hash only costs a re-embed.
- `rekeyClaim` takes `{ sourceId, destinationId }`; the drain passes the row's ref as the source.
  The hash stays out of `seal_guard`'s arguments: rule C would raise on the first seal of a row that
  already holds one.

## 2026-10-18 — Model output that echoes an opened name is written as the stored name (GOO-1139)

- `names/echo.ts`: a model name that canonically equals an opened part or person name or alias,
  held by no stored name or alias, is an echo. The plaintext write takes the matching row's stored
  name, or nothing when the row stores none. Elsewhere the model's text stands.
- Applied in four places:
  - analyze: `reconcile_part_v2`'s `p_name`;
  - the part duplicate stage: `suggestedName`, kept only when it is the pair's own stored name
    (the person stage writes none since GOO-1134);
  - detect-rename-candidates: an echoed suggestion is dropped;
  - detect-persons: `ReconcileArgs.plainName`, for v1's `p_name` and `reconcile_person_sealed`'s
    plaintext `p_name`, while `decide()` and the sealed values keep the echo.
- The identity on every row whose sealed copy opens to its stored plaintext, which the seal guard
  and the sealer's verify-before-write make every stored row today. So GOO-1031's shadow sees no
  new drift. Decision 031 lists what is left: free-text `reason`, `triggered_parts`, suggest-parts,
  memory lists and prose.
- Tests: `echo.test.ts`, unit tests per stage, and integration tests for each site with seal-only
  decoys (opened-not-plaintext suites, step10-persons). Where a prompt shows parts and persons,
  both are checked, and an echo of the other kind is written as nothing. An in-sync, case-shifted echo shows no
  drift and writes what main writes. No migration; worker deploy only.
- Review fixes: the check fails closed when its own load cannot open a sealed value (`openRows`
  marks the row `unopened`; a name no stored value holds is then `unverified`, written as
  nothing). Each site logs `name_echo_out_of_sync` with site and outcome, never a name, when it
  writes anything but the model's text. The shadow test now asserts the `written_name` drift a
  decoy produces, instead of claiming none.
- Second review: a `userLabel` that names no roster part is model output too, so the label (as
  written, its core words and the part name made from it) goes through the echo check: another
  part's opened alias outside the top-40 roster maps to that part's stored name, and a person's
  opened name writes nothing. Each stage also reads every part and person (`loadPromptEchoes`)
  before its prompt reads and keeps them across the model call: `delete_part` and `delete_person`
  take the account lock but do not advance the content epoch, so a row the model was shown and
  that is deleted meanwhile must still explain its echo. The check lists the current rows first,
  then that snapshot; the matching and collision rosters stay current. analyze hands its snapshot
  to detect-persons on the stage context (`ctx.promptEchoes`), because DETECTED PARTS shows the
  part names analyze opened before detect-persons takes its own. Integration tests delete the
  echoed row, or a third part or person, while the model call is pending, and a part between
  analyze and detect-persons.
- Third review: failing closed is kept for a value that can never open, but not through an outage.
  The echo loads open with `strictKeys`: a key that could not be loaded for a reason that may
  pass (KMS or DynamoDB refused, a network fault) throws `SealingKeysUnavailableError`, which
  carries the failure's code only. `processEntry` hands the entry to a fresh message under the
  generation its claim took (`key_retries` in the payload), held back 30 s doubling to 300 s, and
  fails it after `KEY_RETRY_LIMIT` (6) hand-offs. Leaving the leased message for redelivery would
  not work: it carries the generation before the claim, which the next claim refuses. Before the
  first stage, `preflightEchoKeys` loads the key versions the user's parts and persons are sealed
  under, so an outage hands the entry off before any model call. A malformed key record and an
  AWS 4xx other than throttling, stale credentials or a timeout count as permanent
  (`isPermanentKeyFailure`) and fail closed. A crisis entry skips the preflight, and its
  detect-persons skips detection rather than wait on keys: the crisis flow finishes without them.
  Before, every new part and person name of a user with sealed rows was dropped for good. A key
  that is missing, shredded or not preloaded still falls back (`KeyNotPreloadedError` now lives
  in `opener.ts`, and name-keys throws it too). In the three post-enrichment stages the throw is
  an ordinary stage failure, reported and skipped: the transaction rolls back, so the open
  proposals stay, and each run rebuilds them from the whole roster on the next entry.
  The person roster also opens `relationship` apart from the names, so a relationship that does
  not open no longer marks the row's names unopened.

## 2026-10-19 — The claim folds through an explicit map (GOO-1132, encryption 14b/17 PR1)

- Migration `claim_folds_through_a_map`: the part fold, the person fold and the "adds to"
  suggestion refill move out of `claim_anonymous_data` into private functions that take the map
  they apply (`claim_fold_parts`, `claim_fold_persons`, `claim_refill_suggestions`). Three
  builders (`claim_part_fold_map`, `claim_person_fold_map`, `claim_suggestion_refill_map`) compute
  today's matches in SQL, and the claim passes their result straight through, so nothing changes
  for a user. The apply bodies are the claim's own, moved verbatim. Each apply function refuses a
  map that does not describe the two accounts (`claim_fold_map_invalid`). No API role can execute
  any of them. The claim is spliced in place from its live definition; each region must occur
  exactly once, and a re-run is a no-op.
- Why: per-user blind indexes cannot match one account's names against another's. After step 15
  the worker builds the same maps from opened names after the rekey, and reuses these functions
  (Nick's decision, 2026-10-18).
- Decision 031: a GOO-1132 note with the step-14b sequence. It corrects two stale lines: a blocked
  `claim_rekey` still holds the source's shred, and the reseal lands after the re-own. It also
  records that the source's `name_events` need carrying once PR3 queues them.
- Test: `claim_map_driven_fold_test.sql` (pgTAP, 21). It covers the functions and their grants,
  each builder's matches, the map checks, and a claim with parts colliding by canonical name and
  by alias and persons colliding same-kind and cross-kind, then an undo of a merge made before
  sign-in. Two inventories now name the new writers: `delete_entry_review_test.sql` (the definers
  that write a part's lists) and `persons_writers_account_lock_test.sql` (a persons writer reached
  only from the claim, after it locks both accounts).

## 2026-10-18 — Onboarding hints become keys, not text (GOO-1137, PR1)

- New `supabase/manifests/seed-prompt-hints.json`: the four archetype keys and four focus keys the
  app offers. It generates the app's copy and the worker's `seed-prompt-hints.ts`. The required
  `ci` job pins `private.seed_prompt_requests`' CHECKs to it.
- Migration (its own commit): `private.seed_prompt_requests (user_id, archetype_key, focus_key)`.
  RLS is on and no client role has access. `delete_app_data_goodparts` deletes the row, and an
  account delete cascades. Nothing writes the table yet.
- Worker: reads both seed_prompts shapes. A `{user_id}` message takes its hints from the row; the
  row is deleted in the retire transaction, only when that transaction's `pgmq.delete` removed the
  message. A stale delivery whose message is already gone leaves the hints for the replacement.
- Merge and deploy order: merge this PR (the migration applies, the old worker ignores the table),
  then deploy the worker, then PR2 switches seed_prompts to write the row.

## 2026-10-18 — Visits and relationships are sealed after the write (GOO-1122, encryption 11c/17)

- Migration `seal_requests_visits_relationships`: statement-level AFTER triggers on `part_visits`
  (insert with a label or note) and `persons` (relationship set to a new value) send `{user_id}` on
  `rename_propagation`. That drain seals the user after every message, so the row is sealed in one
  job cycle instead of on the user's next job or the step-8 backfill.
- Only JWT callers send (the app's RPCs, the vault, `merge_persons`); the worker seals after its
  own writes. A failed send is a warning and never fails the write.
- Safe before any worker deploy: the drain is live (GOO-1031) and needs no change. Decision 031
  records the choice of trigger and queue.
- Tests: `seal_requests_visits_relationships_test.sql` (pgTAP) and
  `seal-requests.integration.test.ts`: one drain leaves `label_enc` and `relationship_enc` sealed.

## 2026-10-18 — A claim keeps a merge snapshot's Visits (GOO-1135)

- Migration `claim_keeps_merge_snapshot_keys`: `claim_anonymous_data` merges its rewritten
  `primary`, `secondary`, `entry_parts` and `relationships` onto the original snapshot instead of
  rebuilding the snapshot from those four keys. Before, every other key was dropped. `visits` was
  lost, so undoing after sign-in a merge made before it left the secondary's Visits on the survivor.
  Visit ids need no remapping, because the claim keeps them. Spliced into the live body with an
  anchor that must match exactly once, as `export_account_data` was in 20261009012000. Snapshots
  claimed before this stay without `visits`.
- Test: `claim_keeps_merge_visits_test.sql` (pgTAP). Merge before sign-in, claim with the primary
  folding into the account's part, then undo: the recreated secondary gets its two Visits back, and
  the primary's own Visit stays on the survivor.

## 2026-10-18 — Name-function grants and small defects from the GOO-1031 mapping (GOO-1134)

- Migration `name_function_grants`: `service_role` loses its default EXECUTE on the name helpers
  (`replace_name_occurrences`, `regex_quote`, `union_capped_text`, the `relationship_*` helpers,
  `person_merge_relationship_aliases`) and on `merge_parts`, `merge_persons` and
  `confirm_part_suggestion`. `canonicalize_part_name` loses `authenticated` and `service_role`,
  which its 2026-07 migration meant it never to have had. Grants only: every caller is the worker
  (as `postgres`) or a definer function (as its owner), so nothing behaves differently.
  `supabase/tests/name_function_grants_test.sql` pins the grants, the refusals and the callers.
- Worker: `upsertParts` bounds the part name it reconciles to 200 characters (`PART_NAME_MAX`),
  the bound `rename_part` and `confirm_part_suggestion` apply. `reconcile_part_v2` inserts the name
  unbounded, and the worker seals and indexes the same string, so the bound sits before both. It
  applies after the role suffix is stripped and after a label becomes a name ("The " added), so a
  long name never loses half a suffix and a label never passes the bound; a roster name is never cut.
- Migration: `set lock_timeout` and `statement_timeout` around the grants, for Squawk.
- Worker: detect-person-duplicates no longer asks the model for a `suggestedName` or writes one
  into the prompt payload. `merge_persons` takes no name, so the app never applied it.
- Noted, unchanged: `undo_merge`'s `coalesce(s.triggers, p.triggers)` is intended (a snapshot
  without the key predates the column, so no union happened at that merge); `lock_account_for_write`
  holds no client grant since 20260917000004, pinned by `service_role_internal_helpers_test.sql`.
  `rename_person`'s missing `assert_expected_caller` is left to GOO-1031 PR4's sealed form.

## 2026-10-18 — The vault holds imports to a higher upload floor (GOO-1124)

- `VAULT_LIMITS.importBodyMinBytesPerSecond` (32 KB/s) is an import body's minimum average rate;
  write and read bodies keep `bodyMinBytesPerSecond` (8 KB/s). `bodyRateDeadlineMs` takes the
  body's class, and the HTTP layer passes the class it already reads for the budget.
- Why: at 8 KB/s a sender kept at the floor held a 4.5 MB import reservation until the 120 s cap
  for under 1 MB of upload, so six anonymous accounts at about 48 KB/s in total filled the 24 MB
  import share. At 32 KB/s the same hold costs 3.9 MB, near the upload it reserves.
- Tests: whole imports finish on 3G (384 kbit/s), a weak 800 kbit/s uplink and edge-of-cell LTE,
  each with a start-up stall; whole writes still finish on EDGE and GPRS; an import trickle is cut
  at the grace while a write at the same rate completes. Decision 031 records the reasoning.
- The vault is off in prod (`VAULT_ENABLED` unset); no migration, no client change.

## 2026-10-18 — Separate Sentry field policy from scrub traversal

- Move the worker's content-key and sensitive-parameter policy to `sentry-scrub-policy.ts`,
  kept byte-identical to GoodParts' `sentryScrubPolicy.ts` and checked by the worker parity test.
- `sentry-scrub.ts` retains its public exports and scrubbing behavior, and imports the policy with
  the `.ts` extension required by the worker's direct-source Node development command.
- The worker workflow now detects policy-only changes to the app copy and runs the parity test.

## 2026-10-17 — Relationship edits take the account lock (GOO-1140, GOO-1031 follow-up)

- Migration `person_relationship_edits_lock_the_account`: `update_person_relationship` takes
  `lock_account_for_write` before its UPDATE. Apply mode's class-holder decision ("Mom" mentioned as
  a stepmother goes to the one stepmother, with no guard prompt) rests on rows it does not write; a
  relationship edit could land between the roster read and the write and leave the class ambiguous.
  Now it waits for the worker's write, as every other persons writer the app reaches does.
  `persons_writers_account_lock_test.sql` drops the GOO-1121 exception.
- `reconcile_person_sealed` also refuses a class hit unless the target is still the only holder on
  the stored rows (`stale_probe`, nothing written), the count reconcile_person makes. Spliced into
  the live body; the check reads stored plaintext, like the class check beside it, until step 15.
- Tests: `reconcile_person_class_holder_edit_test.sql` (pgTAP) and
  `person-class-holder-edit.integration.test.ts`: from another session the edit waits on the lock;
  landed between the roster read and the write, the decision ends stale, nothing attaches to the
  holder, and the re-decided split asks the guard prompt.
- Safe before any worker deploy: no signature changes; apply mode stays off by default. Unblocks
  the apply flip (Nick's call, earliest 2026-10-24).

## 2026-10-17 — Cloud Run is gone from the worker's release path (GOO-947)

- `worker/aws/deploy.mjs`: activation no longer lists Cloud Run services and revisions
  (`verifyCloudRun`, `assertNoCloudRunConsumers` removed), so an AWS release needs no Google
  Cloud login. Safe only once the `goodparts-worker` Cloud Run service is deleted: the AWS host is
  then the only queue consumer, and a current image refuses to start on Cloud Run (`K_SERVICE`).
  A test holds activation to zero `gcloud` calls.
- Removed the one-time cutover tooling: `aws/cutover.mjs`, the old-URL relay (`aws/relay/`) and
  `aws/copy-secrets.mjs`, with their tests.
- `worker/aws/README.md` records the cutover and the relay's retirement as history, with the
  checks made before deletion. `CLAUDE.md`, `AGENTS.md`, `README.md` and decision 026 match.
- Before deletion (2026-10-17): every entry enriched, none with a transcript provider id; no
  AssemblyAI transcript queued or processing, the last one submitted before cutover on
  2026-10-06; RevenueCat's only GoodParts webhook on `worker.goodparts.ai`, 22 events processed
  since cutover; Cloud Run served no request after 2026-10-07; the old role last used 2026-10-06.
- Deleted 2026-10-17 on Nick's approval (commands in `worker/aws/README.md`): the Cloud Run
  service, the `goodparts-worker-bedrock` role (the shared `GoodPartsBedrockInvoke` policy stays),
  the `goodparts-worker@` service account, its 11 Secret Manager copies (`REVENUECAT_WEBHOOK_AUTH`
  kept: the default compute account can read it) and the `cloud-run-source-deploy` repository.
  `/health` returned 200 afterwards.

## 2026-10-17 — Persons decide on opened names, in shadow (GOO-1031, encryption 10/17, PR2)

- `supabase/migrations/…_names_persons_step10.sql`:
  - `prompts.source`, filled from the payload by a trigger and backfilled with `updated_at` kept.
  - Blind-index fences from `delete_person` beside the sha256 ones.
  - `reconcile_person_sealed`, service_role only, the apply mode's write. `reconcile_person`
    (v1) is unchanged.
- `worker/src/names/`:
  - `relationships.ts` ports the SQL relationship helpers.
  - `reconcile-person/decide.ts` ports reconcile_person's decision.
  - Both are held to goldens the local database wrote (`scripts/relationship-goldens.ts`,
    `scripts/person-decision-goldens.ts`), and two integration tests re-ask Postgres.
  - `shadow.ts`, `apply.ts` and `roster.ts` hold the two write modes and the roster read under the
    lock.
- `detect-persons`:
  - It loads the name keys before the lock and reads the roster under it.
  - It writes in the mode `PERSON_RECONCILE_MODE` names (`aws/runtime.json`, `shadow`).
  - In shadow, v1 writes and `person_reconcile_drift` reports a disagreement by code, over the
    row, its kind and relationship, the GOO-938 guard prompt and the mention's name. In apply,
    `reconcile_person_sealed` writes; a stale decision is retried once, then left to v1.
  - Its part-name guard and KNOWN SUBJECTS match opened names in memory (GOO-1129).
- `detect-person-duplicates` derives `canonical_name` from the opened name.
- The prompt readers filter on `prompts.source`, and analyze and suggest-prompts write it. The
  payload keeps its `source`.
- The rename drain counts applied person events and reseals the person.
- Deploy order: the PR1 worker is deployed, then the migration is merged and applies, then the
  worker is deployed in shadow. Watch `person_reconcile_drift` before any apply flip.

## 2026-10-17 — Part renames are logged for the worker's rename drain (GOO-1031, encryption 10/17, PR1b)

- `supabase/migrations/…_name_events.sql`:
  - `private.name_events`: no client grant, and RLS on.
  - The `rename_propagation` queue; messages hold only `{user_id}`. `worker_job_runs` accepts the
    queue.
  - A statement-level trigger on `parts` logs each rename and sends one message per user. Each
    event holds the old name's sealed copy and its key version, verbatim, with no plaintext. Every
    event is `applied_sync` until the propagation switch.
  - The trigger skips seal-only writes and catches every error, so a rename never fails. Each send
    has its own block, so a failed send keeps the events for the sweep below.
    `delete_app_data_goodparts` deletes the user's events (by owner and by the key that sealed the
    old name); an account delete cascades.
  - The account-table guards list the table, and so does `account-deletion-scope.json` (with the
    app's generated copy).
- `worker/src/rename-propagation.ts`:
  - `drainRenamePropagation` runs after the resynthesis drain. Under the account lock it deletes the
    user's applied events, then reseals the renamed rows (`sealAfterWork`). It leaves async events
    alone and reports `name_events_async_unhandled` (for PR3's worker).
  - It re-sends over its 100-event cap, defers while a delete has begun, and retires poison and
    malformed messages with a code.
  - `sweepStrandedNameEvents` re-sends for users whose events have waited over 5 minutes, and
    reports `name_events_backlog` past 15 minutes, at most hourly. Each re-send takes the account
    lock and asks again, so a deletion between the selection and the send leaves no message.
- Deploy order: the migration is additive and safe under the deployed worker, whose messages and
  events wait. Merge it, confirm it applied, then deploy the worker.

## 2026-10-17 — Parts match and write by blind index (GOO-1031, encryption 10/17, PR1a)

- `supabase/migrations/…_reconcile_part_v2.sql`:
  - `reconcile_part_v2` (service_role only) matches a mentioned part by `name_bidx = any(...)` and
    `alias_bidx && ...` under every live key version, or, until step 15, by the plaintext canonical
    name. A canonical hit ranks first, and `matched_by` reports which arm matched.
  - It writes the worker's `name_enc`, `name_bidx`, `description_enc` and `entry_parts.quote_enc` in
    the same statement as the plaintext, under the row's own key version only. Otherwise it writes
    plaintext and the sealer reseals.
  - `reconcile_part` is unchanged for the deployed worker.
  - `part_suggestions (run_id, name_bidx)` is now unique (deferred from step 5).
- `crypto/keyring.ts`: `liveVersions`.
- `sealing/name-keys.ts`: a name write's keys, loaded before the account lock. It holds its own
  copies (`KeySet.clone`), released in a `finally`. It computes blind indexes under every live
  version, seals under the current one, and serves an opener that never calls out.
- analyze and suggest-parts call v2:
  - they use the opened name and description it returns (GOO-1126, parts);
  - they seal `entry_parts.name` from the opened part name;
  - a bidx-only match logs `reconcile_part_bidx_only`.
- suggest-parts:
  - The triggers/beliefs union writes the SQL plaintext arm and a sealed arm over the opened
    lists (`names/union-capped.ts`, an exact `union_capped_text` twin) in one statement.
    `sealing/dual-verify.ts` then nulls a sealed copy that disagrees with its plaintext, under
    `app.seal_only`, and clears the mark (GOO-1127).
  - The run's draft is found by `name_bidx` or the canonical name.
  - Plaintext merges start from stored plaintext only.
- `embedParts`' cache write is fenced on the `description_enc` it read, or on both copies being
  null for a part with no description. There is no plaintext comparison (GOO-1128), and
  sealed-reads-guard has no step-10 entry left.
- The parts canonical-name sites match in memory over opened names with the SQL-parity
  canonicalizer (GOO-1129, parts):
  - map-relationships;
  - the detect-rename-candidates collision set;
  - detect-duplicates' tokens and merge-name collision;
  - analyze's label checks;
  - part_suggestions.canonical_name.
- The guard counts `canonical_name` matches as name data. The persons sites stay listed for PR2,
  and suggest-parts' canonical arm is listed as `dual` until step 15.
- Decision 031 records Nick's 2026-10-17 decisions (Q1–Q5) and the five-PR plan.
- Deploy order: the migration is additive and safe under the deployed worker. Merge it, confirm it
  applied, then deploy the worker by hand.

## 2026-10-17 — An account's deletion residue leaves out the content-key kinds (GOO-1125)

- `supabase/migrations/…_delete_account_residue_key_kinds.sql`: `delete_account_core` no longer
  counts `content_key` or `claim_rekey` rows in the residue that `delete_account()` returns and
  `operator_delete_account`'s receipt reports. Content-key shredding does not gate a delete's
  fulfilment (2026-10-16). The rows stay registered for the worker. The filter names the two kinds
  it leaves out, so a provider kind added later is still counted.
- `supabase/tests/delete_account_residue_key_kinds_test.sql`: a claim destination with pending
  `claim_rekey` and `content_key` rows reports only the storage object it is still owed.
- Merge before `CONTENT_SEALING_ENABLED` is turned on in production. Until a worker admits the key
  kinds, no such row reaches the register, so no count changes.

## 2026-10-16 — Worker reads open every sealed column (GOO-1120, encryption 9b/17)

- `worker/src/sealing/open-rows.ts`: `openRows(userId, rows, fields)` opens a query's sealed
  text and json fields from `<key>_enc` through GOO-1030's opener and drops the `_enc` keys. A
  value not sealed yet, or one that does not open, reads as its plaintext until step 15.
- `__tests__/sealed-reads-guard.test.ts`: a static guard over every `sql`, `tx` and `db`
  template outside `sealing/`. A sealed column in a select list needs its `_enc` beside it; in a
  predicate it must be the enc-aware null test. Every other site is listed with its reason, and
  the list must match exactly.
- `db.ts`: `getEntry` opens `transcript` and `cleaned_transcript` (the opener is imported on first
  use, so `jev/` still loads no keyring). The transcription write guards in `db.ts` and
  `withdrawalGate.ts` test both copies: `transcript is null and transcript_enc is null`.
- The name, roster and profile stages read opened values: `parts-roster`, `persons-roster`,
  `analyze`, `map-relationships`, `detect-rename-candidates`, `detect-persons`,
  `detect-duplicates`, `detect-person-duplicates`, `rederive-part-profile`, `summarize-parts`,
  `summarize-persons` and `suggest-parts`. Content SQL computed on a sealed column (alias counts
  and slices, `left(description, n)`, payload matches) now runs in TypeScript on the opened rows,
  with the same order, caps and nulls. The rosters read every part or person of the user and filter
  in memory, since an empty alias list seals as non-null. Cached part and person embeddings open
  from `embedding_1024_enc`. The guard also reads type arguments holding `;` and ignores `::text`
  casts. One site waits for step 10: `embedParts`' cache write keeps its plaintext
  `description is not distinct from` compare-and-set until GOO-1031 gives it a sealed fence.
- The prompt-building stages read opened values: `suggest-prompts`, `reflect-entry`,
  `synthesize-memory` (its non-echo reads), `forecast` and `insight-evidence`. The quote-back and
  category-gap history matches, and a typed letter addressee's roster match, run in memory on the
  opened rows. A row whose sealed name, transcript or anchor does not open and has no plaintext is
  left out, as the old `is not null` filters left it out.
- No key fetch under a lock (review): `sealing/preload.ts` `preloadedOpenerDeps` reads which key
  versions the user's rows carry and loads those keys before a locked write transaction, and the
  reads inside it may use only those. `writeInsightTransaction` (insight titles, under the account
  and insights locks), the part and person disambiguation replaces (prompt payloads, required
  `openerDeps`) and suggest-parts' `settle` (parts and suggestions, under `writeUnderEntryOwner`)
  use it, so a cold DynamoDB or KMS fetch (5 s timeout each) never holds `lock_account_for_write`
  past the app RPCs' 8 s lock wait. A value sealed after the probe falls back to its plaintext.
  The preloaded keys are the caller's own copies (`KeySet.clone`), released in a `finally` around the
  transaction: the keyring's LRU zeroes its own sets on eviction, which another job's load could
  trigger while the transaction waits on its lock.
- suggest-parts writes the suggestion's plaintext columns from the stored plaintext only: the
  draft merge in `writeDraft` and the evidence in `linkToConfirmed` no longer start from opened
  values, and `linkToConfirmed` passes `reconcile_part` the part's stored name (it may insert it into
  `parts.name`). Both updates match `user_id`. The sealer reseals from that plaintext.
- `reclassify-parts` and `resynthesis` read opened values. The crisis check on the latest take
  reads its opened transcript and summary.
- An opened value never reaches a plaintext column (decision 031's GOO-1120 note). Opened values
  still drive decisions, ranking and prompts, but each write below now copies only stored
  plaintext, user input or new model output:
  - `synthesize-memory`: `upsertMemory` keeps the stored summary in SQL when the model's summary is
    empty, and no longer takes the opened prior summary.
  - `insight-write` / `insight-carry-forward`: survivors carry `storedTitle`; the active-title list
    and the zero-pass branch write it, not the opened title.
  - `analyze`: `reconcile_part`'s `p_name` and the label-disambiguation prompt text use the part's
    stored name.
  - `detect-duplicates`, `detect-person-duplicates`, `detect-rename-candidates`: prompt text and
    the `suggestedName` fallback use stored names. A name the model writes itself stays.
  - `suggest-prompts`: the quote-back snippet is cut from the stored transcript or anchor. With no
    stored text, no prompt is written for that subject.
  - `cleanup`: the empty or truncated fallback calls `copyTranscriptToCleaned`, which copies
    `transcript` to `cleaned_transcript` in SQL under the same generation guard.
  Model output that echoes an opened name back is the one channel left (GOO-1139).
- Done: outside `sealing/`, the only plaintext read of a sealed column is the step-10 site above.
  Still plaintext, and outside this guard (writes, or SQL functions): `reconcile_part` returns the
  plaintext name and description `analyze` passes on; `suggest-parts`' `linkToConfirmed` merges
  triggers and beliefs with `union_capped_text` in an UPDATE; and `canonical_name` matches. Each
  needs step 10 or a sealed-form RPC before step 15 (GOO-1036).

## 2026-10-16 — The security notice push (GOO-920)

- `worker/src/push.ts` adds `PUSH_COPY.notice` (breach-notice template 3) and `NoticePushData`.
  `PushOutcome` is now the entry outcomes only, and `ExpoPushMessage` is generic over its data.
- `worker/src/notice-push.ts`, new and pure: the notice messages, whose data is
  `{ kind: 'security_notice' }` (no `outcome`, `entryId` or `type`, so no shipped app bundle routes
  the tap), Expo ticket counts and receipt counts.
- `worker/src/notice-push-sender.ts`, new: once a minute the worker claims each live GoodParts
  notice with no push row, sends to every push token, prunes dead tokens and records the counts.
  A batch Expo does not answer (timeout, socket error, 429 or 5xx) is tried again in the same pass
  after 2 s and 10 s, then counts as failed; only that batch goes again, and the send is recorded
  either way. A failed dead-token prune is reported and does not cost the record. 15 minutes after
  the send it reads Expo's receipts and drops the ids once every request is answered; a failed
  read keeps them for the next pass until 23 hours, then the rest count unknown, and a send past a
  day is recorded as all unknown without a request. A claim no send finished (the worker died) is
  retried after ten minutes, at most three attempts. Never throws.
  From review: a send Expo accepted none of (Expo down) stays unrecorded so the next attempt tries
  again, and the third attempt is recorded whatever happened. A long send renews its claim between
  batches and records only while the claim is still its own (same attempts, no sent_at); a pass
  that finds its claim taken stops. A batch mixing Expo projects (PUSH_TOO_MANY_EXPERIENCE_IDS) is
  split and each project sent alone. A receipt id Expo leaves out (not ready) keeps the ids until
  23 hours. A receipt-level DeviceNotRegistered prunes the token, through a receipt-to-token map in
  the worker's memory only (at most a day, gone on restart; no token is stored in the table).
  The migration resets its lock and statement timeouts at the end.
- `index.ts` starts the poller beside the host sampler and stops it on shutdown.
- Migration `*_security_notice_pushes.sql`: one row per notice, counts only, server-only
  (service_role reads). New pgTAP `security_notice_pushes_test.sql`; a worker integration test
  runs the claim, send, receipts and retry SQL against the table.
- `scripts/provider-disclosure.test.mjs` now expects three `PUSH_COPY` strings and pins both push
  data shapes.

## 2026-10-16 — The worker shreds deleted users' content keys, after any claim rekey (GOO-1035, decision 031 step 14)

- `worker/src/content-key-erasure.ts`: `content_key` tombstones the user's DynamoDB key item
  through `Keyring.shred` (`UpdateItem`, never `DeleteItem`), and waits while a `claim_rekey` for
  that user is open. `claim_rekey` sweeps `sealUser(destination)` until nothing is pending,
  resealing what a claim re-owned under the destination's keys, after the re-own (the seal guard
  nulled it). The rows a claim re-owned carry no mark, so the rekey is done when the only rows left
  are ones the sealer refuses on every sweep; it logs their codes. That is safe while those rows
  keep plaintext; GOO-1036's rekey must pick the claim's rows by the key that sealed them. A sweep
  that seals nothing while unread rows may remain is charged. A rekey blocked past the attempts
  ceiling still holds the shred until an operator resets its attempts or confirms it; it is
  counted with the other blocked rows.
- `worker/src/deletion-register.ts`: the drain admits and reads the two kinds only while content
  sealing is on; otherwise they wait, uncharged, outside the work query. `db.ts`: `claimRekeyState`
  (none, open or blocked), and `readOutstandingDeletions` leaves out a `content_key` while any
  `claim_rekey` for its user is unerased. The drain would only skip it, uncharged, so a batch's
  worth of held keys would sit at the head of every oldest-first batch and starve newer rows.
- Merges after the content-key registration migration (same issue): its integration tests write
  the new kinds. The migration is safe under the worker deployed before this one, which admits only
  the vendor kinds it names and so leaves the new rows in the inbox.
- Review (#1077):
  - A transient failure of a key erasure no longer charges the row. That means AWS throttling, a 429 or 5xx, a call timeout, a dropped network call, or the database under load (`isTransientKeyError`).
  - Such a failure pauses both key kinds with the vendor backoff (30 s, doubling, capped at 15 min). It leaves them out of the work query until the pause ends, so a throttled KMS cannot spend a row's ten attempts in twenty seconds.
  - A rekey takes the drain pass's deadline. It stops before a sweep, and `sealUser` stops between committed chunks, once the deadline passes. It answers 'skipped', uncharged and still outstanding, so ten sweeps cannot hold the polling loop that transcription and the entry pipeline share.

## 2026-10-16 — Vault entry writes and import (GOO-1032, decision 031 step 11)

- `worker/src/vault/writes.ts`: six write routes, off with the rest of the vault and wired to no
  client until step 13. `POST /vault/v1/entries` (submit_entry / submit_letter_entry),
  `/entries/audio` (the audio pair), `/visits` (create_visit), `/prompts/:id/resolve`
  (resolve_prompt), `/persons/:id/relationship` (update_person_relationship) and `/imports`
  (import_entries). Each body takes only its named keys. The route runs, in TypeScript, the
  checks its RPC computes on plaintext (data map §4 items 4, 5, 6, 10, 13), then calls the RPC
  with the caller's JWT and expected-caller header. The RPCs are unchanged and still run their
  own checks; the step-6 sealer seals what they store. No migration.
- Ports: `letters.ts` (`assert_letter_addressee`; the roster name is read under RLS through the
  codec), `import-entry.ts` (`parse_import_entry` and import_entries' batch caps), and
  `pg-text.ts` (`btrim`, `char_length`, `left`, and the `\S+` word count, with `[[:space:]]`
  measured on PG 17 en_US.UTF-8). The pgTAP cases in `entry_letter_addressee_test.sql`,
  `import_entries_test.sql` and `import_journal_export_test.sql` are mirrored as vitest cases.
- `refusals.ts`: an RPC refusal whose message is a listed code (`trial_exhausted`,
  `letter_part_not_owned`, ...) now reaches the client as `{error: code}` with a fixed status,
  plus `detail: "entry <n>"` for an import entry. The message is matched against the list, never
  copied. Anything else stays `upstream_rejected`.
- Limits: write bodies up to 256 KB and imports up to 4.5 MB, the cap chosen per path. The
  token is verified before any body is read (`admit` in `routes.ts`, called by `http.ts`). A
  refused request's body is never buffered. An import bucket allows 3 per `sub`, refilling 6 an
  hour.
- All vault bodies share a 32 MB in-flight budget. It is reserved from the declared length before
  reading and held until the response has left (its 'finish' or 'close'), so a backpressured
  response's buffers stay counted. Imports may hold at most 24 MB of it, so writes
  always have room, and one `sub` at most 5 MB (429 past it; 503 `busy` past the pool).
- The token is verified and the per-`sub` bucket spent before any body is read. The import bucket
  is spent only once the bytes are reserved, so retrying `busy` never costs the import allowance.
  It is given back only for a body refused as too large; a body that times out or is abandoned
  keeps it spent, so stalling a reservation is not free.
- A body with no bytes for 10 s, or whose average rate since its first byte is below 8 KB/s once
  5 s have passed, is cut off with 408 `request_timeout`, and no body may run past 120 s from its
  first byte, so one that sends most of its bytes at once cannot then drip for minutes. A trickle
  cannot hold a 4.5 MB reservation for minutes, and a 4.5 MB import on a slow uplink (800 kbit/s,
  about 45 s) still finishes.
- Body caps and the import share read the path the router matches (`vaultPathname`, dot segments
  resolved), so `/vault/v1/x/../imports` is capped and counted as the import it is served as.
- A letter's addressee is checked only when the RPC would check it. The vault reads the entry
  under the client key or audio path (`status`, `letter_kind`), and skips the check for a
  replay the RPC returns untouched, so a retry is not refused because its part was deleted since.
  A connector's `mcp:` client key is never admitted again, so its failed entry skips the check too.
- An import replay is answered key-first, as import_entries does: when the payload is refused,
  the RPC is asked with a null kind and no entries, and returns the landed batch or refuses the
  kind before writing anything. A retry need not resend its payload.
- An `occurred_at` in years 1-99 is refused before `Date.UTC` reads it as 1900-1999, so
  `0099-12-31T24:00:00Z` no longer rolls into 2000.
- A JSON null reaches the RPC's own code (`empty_transcript`, `invalid_visit_prompt`, ...); a
  PostgREST data exception (SQLSTATE 22xxx) is 400 `invalid_request`, not 502.
- Known difference from the RPC alone: content checks run before state checks, so a request
  wrong on both counts gets the content code.

## 2026-10-16 — Separate pgmq payload mapping from database access

- `worker/src/queue-messages.ts` owns normalization and mapping for pipeline, resynthesis, and
  seed-prompts messages. `db.ts` keeps the SQL reads and delegates each row to its mapper; it
  re-exports the same message types. Parsed objects, legacy JSON strings, defaults, UUID filtering,
  generation handling, and retry counters are unchanged.
- Added focused mapper tests with 100% statement, branch, function, and line coverage.

## 2026-10-16 — Worker Sentry 11.8.0 (GOO-801)

- `worker/package.json`: `@sentry/node` is pinned at exactly `11.8.0`, the latest 11.x on
  2026-10-16, up from 10.75.3.
  - The lockfile was regenerated with npm 11.11.0: 116 to 135 entries, no `libc` selector
    removed, and `npm audit` reports 0.
  - v11 drops the OpenTelemetry instrumentation stack and @sentry/node-core.
  - It adds @sentry/bundler-plugins, oxc-parser (with optional native bindings) and the `sentry`
    CLI.
- `scripts/check-licenses.mjs`: a reviewed exception for `sentry` (FSL-1.1-Apache-2.0), scoped to
  the worker lockfile only.
  - It is a hard dependency of @sentry/bundler-plugins, which @sentry/node 11 lists as a runtime
    dependency.
  - The worker imports only the root `@sentry/node` entry, which never loads the bundler plugins.
    Only the `./vite`, `./rollup`, `./webpack` and `./esbuild` subpaths do.
  - It has no install script.
- `src/sentry.ts`: v11 adds a data-collection category, `queues` (arguments passed to queue
  tasks), which defaults to on. `WORKER_DATA_COLLECTION` now sets `queues: false`, so every
  category stays named and the v10 baseline holds. The unhandled-rejection comment no longer
  names @sentry/node-core.
- `sentry-data-collection.test.ts`: under v11 an unset option resolves permissively, so the test
  now pins the resolved v10 baseline as a literal. A new case shows how v11's unset defaults
  differ.
- Three span fixtures gain `status`, which v11's `SpanJSON` requires.
- `attachStacktrace` now defaults to true. The worker sends no `captureMessage`, and its
  escalations set explicit fingerprints, so grouping is unchanged.
- Ship: a manual worker deploy (`deploy.sh`). No app fingerprint changes. After the deploy,
  confirm in Sentry that one worker error event carries no request body, cookies or user IP.

## 2026-10-16 — Deleted accounts' content keys are registered for shredding (GOO-1035, decision 031 step 14, migration)

- `supabase/migrations/…_content_key_shred_registration.sql`: two new `deletion_register` and
  `vendor_erasure_inbox` kinds. `content_key` is registered by a BEFORE DELETE trigger on
  `auth.users` for every deleted account, by any path. `claim_rekey` (ref = the anonymous source,
  `user_id` = the destination) is registered by an AFTER UPDATE trigger when a claim is first
  consumed. Both wait in the inbox until a worker that knows them admits them. Registration never
  blocks a deletion.
- `supabase/tests/content_key_shred_registration_test.sql` (16). Four existing suites now scope
  their inbox assertions to vendor kinds (`vendor_erasure_on_user_delete`,
  `operator_delete_account`, `retention_sweep`, `in_app_rights_requests`), and the
  `rights_requests` trigger list includes the new trigger.
- Applies on merge. Harmless before the worker change: no worker admits the new kinds yet.

## 2026-10-16 — Worker vector search runs in memory over opened values (GOO-1030, encryption 9a/17)

- `worker/src/vector-search.ts`: brute-force cosine search in worker memory. It decodes pgvector's
  `halfvec_send` format, rounds the query to binary16 as the halfvec cast did, and computes `<=>`'s
  cosine distance, so the measured thresholds (recall ceiling, archetype floor, echo ceiling) keep
  their meaning.
- `worker/src/sealing/opener.ts`: the worker's read side of sealing. `openerFor(userId, fields)`
  loads the keys for every key version the values name, then opens text, json and halfvec values
  synchronously. A value not sealed yet reads as its plaintext. A sealed value that does not open
  (keys refused, another owner or column, a damaged byte) falls back to its plaintext. With no
  plaintext either, it reads as null and counts in `unreadable`. Failures are reported once per
  code, never by value. Added to the decryption allowlist in `no-plaintext-derived-output.test.ts`.
- `retrieval.ts`, `recallEvidence.ts`, `archetype-match.ts`: no `<=>` remains in the worker.
  Postgres filters candidates. The worker opens their vectors and ranks them, then opens summaries
  and themes only for the rows it returns. A user's query vector is no longer a SQL parameter.
  `readRecallEvidence` answers `lookup_failed`, never `thin`, when a candidate's sealed value
  cannot be read. The 22-row archetype corpus stays plaintext and is ranked in memory too, so a
  part's vector never reaches Postgres. `hnsw.iterative_scan` is no longer set: nothing uses the
  HNSW indexes on user tables now (step 15 drops them).
- `sealing/shared-keyring.ts`, `sealing/enabled.ts`: the process keyring and the sealing switch,
  split out of `hook.ts` so the read side (and the vault, GOO-1032) can use them without the DB
  client. `hook.ts` re-exports `isSealingEnabled` unchanged.
- Tests: unit tests for the codec, rounding, distance, opener and each reader. A new
  `sealed-reads.integration.test.ts` rewrites one sealed summary under `app.seal_only` and checks
  that the readers return the sealed copy. Worker unit suite 3757/3757; integration suite 347/347.
- Still to do (step 9b): every other worker read of a sealed column (the stages, `db.ts`,
  `withdrawalGate.ts`, resynthesis). These must move to the opener before the step 15 contract
  migration drops plaintext. The plaintext fallback here goes with it. Worker deploy is manual,
  after merge.

## 2026-10-16 — No client writes Shanks practice data to the server (SAT-138)

- `supabase/migrations/…_shanks_practice_writes_revoked.sql`: authenticated (and anon) lose
  INSERT and UPDATE on `shanks_reflections` and `shanks_meditation_sessions`, column grants
  included. SELECT and DELETE stay, for export, counts, "Delete my data", the anonymous claim and
  the retention sweep. Both tables leave the `supabase_realtime` publication. The owner and
  `*_collection_withdrawn` policies stay as a second lock.
- Gate (SAT-138, critic #16), checked 2026-10-16:
  - App code: no Shanks or BecomingOne path writes either table. `practiceLog/router.ts` sends
    every write to the device store (`practiceStoreFor` returns `'device'`).
  - App Store Connect: the only build in an external TestFlight group is 58, which contains
    SAT-135. Builds 56 and 57 were internal only. Shanks is not on the App Store.
- `supabase/tests/shanks_practice_writes_revoked_test.sql` (new, 12): a Shanks token cannot insert
  or update either table, not even as the old idempotent upsert. The owner still reads and deletes.
  No client column grant remains, and neither table is published.
- Updated to the new surface: `client_grant_surface_test.sql` (the Shanks column rows go, and
  `check-grant-drift.mjs` reads the same rows), `shanks_awareness_rls_test.sql`,
  `connector_tokens_refused_on_meditation_tables_test.sql` and `withdrawals_by_app_test.sql`.
  Shanks rows are now seeded by the server, and client writes expect 42501.
- BecomingOne's `reflections` and `meditation_sessions` are unchanged. BOI-42 put BecomingOne on
  the device too, so a matching revoke needs its own build gate.
- Applies on merge.

## 2026-10-15 — Same-name people stay apart and are asked about (GOO-1063)

- `supabase/migrations/20261015000000_reconcile_person_name_guard.sql`: reconcile_person's GOO-938
  relationship guard now also runs for a named mention. "Sam" stored as friend, mentioned with a
  confident (>= 0.7) coworker relationship, lands on "Sam (coworker)" and queues the existing
  person disambiguate prompt (source `relationship_guard`). For named mentions friend, coworker
  and manager conflict (Nick, option b); relationship words ("Mom", "Boss") keep GOO-938's rule.
  Partner/ex and a specific label against its generic stay compatible. A manager split is named
  "(boss)", because canonicalize_part_name strips "(manager)". A named mention never moves onto a
  differently named person, and the named rule also weighs a classed alias and a candidate reached
  through an alias. A merge sticks whichever person survives: merge_persons (rewritten in place)
  keeps each conflicting person's qualified name, "Sam (friend)", on the survivor as an alias; a
  rename never adds one. Three invoker helpers: relationships_conflict_named,
  relationship_qualified, person_merge_relationship_aliases. Signatures unchanged, so no worker
  change; every shipped app bundle already shows the prompt.
- `supabase/tests/reconcile_person_name_guard_test.sql` (55): the split, routing, no-trigger cases,
  relationship words, merge stickiness in both directions, a rename that is not a merge, dismissal,
  a renamed split row, a user-set label, an alias-reached candidate, a classed alias and the
  GOO-1041 fence edge. `reconcile_person_relationship_guard_test.sql`: its "Linda" case now splits
  instead of being relabelled by GOO-329.
- Applies on merge.

## 2026-10-15 — Server seed prompts follow the approved pool's rules (GOO-1115)

- `worker/src/stages/seed-prompts.ts`: the seed system prompt (now exported as `SEED_SYSTEM`)
  never names the archetype or labels it, stays in the present tense with no origins ("growing up",
  "who taught you", "back then"), asks what a pattern does for the user and never what it fears or
  guards against, invites no secrets, anchors in an everyday moment, and asks one second-person
  question of at most 14 words. The Withdrawer stays present-tense and resource-led. The old "or
  first person" allowance is gone.
- Four few-shot examples (`SEED_EXAMPLES`), verbatim from the pool Nick approved on 2026-10-15.
- `seed-prompts.test.ts` pins each rule and the examples. Needs a worker deploy after the client PR;
  not deployed here.

## 2026-10-15 — BecomingOne on-device, and out of the GoodParts dialog (GOO-1100)

- `manifests/account-deletion-scope.json`: BecomingOne gains `keepsDataOnDeviceOnly` (BOI-42,
  apps/becomingone decision 020), and its `keepsDataElsewhere` no longer describes Firebase. BecomingOne
  and Shanks Awareness Training gain `inGoodPartsDialog: false` and `notInGoodPartsDialogBecause`: both
  are anonymous-only, so the GoodParts dialog does not name them. Their columns stay, because
  delete_account and delete_app_data still clear them; pgTAP and the per-app assignment are unchanged.
- `scripts/account-deletion-scope.test.mjs`: the on-device check expects both apps, and a new check
  allows only on-device apps to be left out of the dialog, each with a reason.

## 2026-10-14 — Analytics disclosure 2026-10-14 (GOO-1102)

- Migration `analytics_disclosure_2026_10_14` seeds the GoodParts analytics disclosure 2026-10-14,
  which adds the onboarding step events, and retires 2026-10-08 for new grants. The manifest row and
  the app's generated copy carry the same hash.
- `disclosure-claims.test.mjs` holds the PostHog subprocessor row and the signed text to the three
  new event phrases.
- pgTAP: `consents_analytics_test.sql` and `consents_analytics_seen_revoke_test.sql` grant the live
  2026-10-14 text, and a new grant of 2026-10-08 is refused as `consent_disclosure_retired`.

## 2026-10-13 — Deletion-scope page guards follow the anonymous-only wording (BOI-42)

- `account-deletion-scope.test.mjs`: the check that each page names every other app now ignores
  line wrapping, and the on-device check matches the app named before "keep(s) your reflections and
  meditation history only on your phone" in one sentence. The goodparts.ai pages now name
  BecomingOne and Shanks together, in wording Nick approved. The manifest is unchanged; whether it
  should mark BecomingOne as on-device is a follow-up.

## 2026-10-13 — Shanks course sessions and talks (SAT-130, PR 1 of 2)

- New migration `*_shanks_course_sessions.sql` (find it by suffix; the slot may be renumbered).
  `shanks_course_sessions` holds a course's ordered sessions: title, description, optional
  `talk_id`, meditation, required non-blank notice, cover, with `status`/`reviewed_by` (SAT-126)
  and `tenant` (SAT-124). Unique `(course_id, order_index)`, deferred so a reorder passes in one
  transaction.
- `shanks_talks` holds talks: one recording played whole, `audio_url` required. Talks are kept out
  of `shanks_meditations` on purpose: shipped Shanks builds list every readable meditation in no
  course as a standalone meditation, so a published talk there would play alone, without its
  session notice.
- Read surface of both mirrors `shanks_courses`: `course_sessions_read` / `talks_read` (published,
  or a listed reviewer), the GOO-834 `_no_oauth_client` refusal and the `_tenant_scope` policy.
  authenticated holds SELECT only; anon nothing. `client_grant_surface_test.sql` and the
  `app_scope_policies_test.sql` allowlist gain both tables, so `check-grant-drift` expects them
  once the migration applies.
- Checked at commit, under the publish-order lock: a session's meditation is in its course's
  `meditation_ids` and a talk never is, so builds that read `meditation_ids` alone keep working;
  teacher matches; a session and its course are published together, with the session's talk and
  meditation published. `shanks_check_course`, `shanks_check_meditation` and
  `shanks_content_rules` are redefined to add these and to count talks in the one-source rule,
  which still holds unchanged.
- `shanks-content` also takes `image/png`; its read policy admits an object named by a readable
  `cover_asset` (course, session, talk or meditation) or a readable talk's `audio_url`. Indexes on
  those columns.
- Gate (migration header, README): old builds play a sessioned course's meditations flat, without
  the notice; do not promote one until the SAT-135 client is the minimum supported build.
- One id, one row: `shanks_catalog_id_guard()`, a BEFORE INSERT OR UPDATE OF id trigger on all
  five catalog tables under a per-id advisory lock, refuses an id another catalog table holds
  (23505, `shanks_catalog_id_taken`), since publish.py promotes and unpublishes by id (Sentry on
  #1033). Production held no row in any of them on 2026-10-13. Revoked from every API role.
- pgTAP: new `shanks_course_sessions_test.sql` (66), including an unfiltered listener read of
  `shanks_meditations` that returns no talk; `shanks_private_audio_test.sql` expects the wider MIME
  list. Client reads of the new tables come in PR 2.

## 2026-10-13 — Deletion-scope test: on-device data in the withdrawal paragraph (SAT-129)

- `scripts/account-deletion-scope.test.mjs` checks that /consumer-health-privacy does not claim a
  withdrawal reaches an on-device app's data, and says where Shanks' practice data is. No schema
  or manifest change.

## 2026-10-13 — Deletion scope: Shanks keeps practice data on the device (SAT-137)

- `manifests/account-deletion-scope.json` gains `keepsDataOnDeviceOnly`, set on Shanks Awareness
  Training: its app keeps reflections and meditation history only on the phone (SAT-135, #1030,
  apps/shanks-awareness decision 023) and never writes `shanks_reflections` or
  `shanks_meditation_sessions`. The columns stay in the manifest, so `delete_account`,
  `delete_app_data('shanks')` and `export_account_data` still cover them and find nothing.
- The flag is a copy contract: the GoodParts delete dialog and every public page describing
  export and deletion must say the app keeps that data only on the phone, never "saved to this
  account". `scripts/account-deletion-scope.test.mjs` checks the pages; the app's copy tests check
  the dialog. Regenerated into the app with `scripts/generate-app-contracts.mjs`.

## 2026-10-13 — The orphaned anonymous account sweep is scheduled (GOO-1099)

- BecomingOne, Shanks and GoodParts tell anonymous users an account unused for 12 months is
  deleted (GOO-934, BOI-32), but production had no job running GOO-898's sweep, so nothing was.
  Migration `20261013000000` adds pg_cron job `sweep-orphaned-anonymous-accounts`: daily at 04:43
  UTC, `sweep_orphaned_anonymous_accounts(p_dry_run => now() <
  anonymous_account_sweep_live_from(), p_limit => 25)` as postgres. Each account goes through
  `delete_account_core`, as a user's own `delete_account` does. The app copy is unchanged.
- GOO-898's notice contract (no live deletion until the window has been published 30 days) is
  enforced by the job: `anonymous_account_sweep_live_from()` is 2026-11-02 00:00 UTC, 30 days
  after the last notice (BOI-32, 2026-10-02 22:30 UTC) rounded up. Runs before it are dry runs;
  from it the same job runs live, with no operator step. On 2026-10-13 nothing was eligible
  anyway (59 orphan-shaped accounts, 0 eligible, 1 held: the demo account's hold).
- `retention_sweep_schedule_test.sql` runs the job's own command with `now()` fixed on each side
  of the date: the day before, a dry run that deletes nothing; from the date, it deletes an anonymous account
  idle 13 months with the same residue `delete_account` registers for its twin, and keeps a
  recent, an email, an identity and a held account. `retention_sweep_test.sql` now allows only
  this job to run the sweep. Pause with `select cron.unschedule('sweep-orphaned-anonymous-accounts')`.

## 2026-10-12 — @supabase/supabase-js 2.116.0 → 2.117.3 (GOO-1080)

- The worker's exact pin and lockfile, and each edge function's `deno.json` + `deno.lock`
  (regenerated with `deno install --entrypoint index.ts`), move to 2.117.3 with the app homes
  (root changelog). Redeploy the six functions after merge.

## 2026-10-12 — Encryption backfill run on prod (GOO-1029, runbook steps 3–10)

- **Purge (step 3):** 28 orphaned anonymous accounts deleted through `delete_account_core`. None held entries. The runbook's 30-day `retention_sweep_assess` list was a subset of the 69 Nick confirmed; ids were only dropped, never added.
- **Sealing (steps 4–6):** sealing was switched on (#1011, worker image `sha256:57a38761…`) once GOO-1024's content-key infrastructure was applied. The backfill sealed **741 rows across 13 tables** in two pages (27 users) with no refused rows and no key failures.
- **Final count (step 7):** 0 pending. Checked directly in the DB as plaintext present with an empty `_enc` twin, table by table, matching the dry run: entries 101, entry_parts 224, entry_persons 72, parts 53, persons 28, insights 22, memory 13, prompts 140, part_relationships 71, part_merge_history 12.
- **`VACUUM FULL` (step 8):** all 13 tables were rewritten (new relfilenodes), with 0 dead tuples left.
- **Logging (step 9):** `auto_explain.log_parameter_max_length` = `0` (source `user`) on `authenticator` and `postgres` (#1008). `log_statement` = `ddl`, `log_min_duration_statement` = `-1`, `log_parameter_max_length_on_error` = `0`. No per-role setting raises logging. Plaintext stays in the live columns until the step-15 contract migration (GOO-1036).

## 2026-10-12 — Content sealing is switched on in prod (GOO-1029)

- `backend/worker/aws/runtime.json` sets `CONTENT_SEALING_ENABLED=true`. This is backfill runbook step 4
  (`backend/docs/encryption-backfill.md`), approved by Nick on 2026-10-12. After the next code release,
  dual-write seals each user after that user's next job. The backfill covers everyone else.
- Step 0's gates passed first:
  - the auto_explain migration (#1008) is applied, with T = 2026-10-12 16:27:24Z;
  - the three pooled backends older than T (two PostgREST, one Supavisor) were terminated and reconnected,
    and a re-check found none left;
  - a new connection reads `0`, source `user`;
  - the purge of orphaned anonymous accounts (step 3) is done.
- To switch it off, remove the line and release again. Values already sealed stay valid
  (`backend/worker/aws/README.md`).

## 2026-10-12 — Slow plans are logged without their parameters (GOO-1029)

- `20261012000000_auto_explain_parameter_length.sql` (Nick, 2026-10-12) sets
  `auto_explain.log_parameter_max_length = 0` as a role setting on `authenticator` (PostgREST) and
  `postgres` (worker, migrations, SQL editor). On prod, a statement slower than 10 s was logged with
  its parameters in full (`-1`), and an RPC that writes content passes plaintext as a parameter.
  Slow plans are still logged, now without parameters.
- Supabase support (SU-502715) confirmed that supautils lets `postgres` set it, so no support
  request is needed. Role settings apply at login, so these are the two roles that log in.
  `authenticated` and `service_role` would do nothing, because `SET ROLE` does not load their
  settings. A session opened before the migration keeps the old value until it reconnects.
- `auto_explain_parameter_length_test.sql` (3) reads `pg_db_role_setting` for both roles. It also
  checks that no per-database setting for either role overrides it.
- Runbook step 0 (`backend/docs/encryption-backfill.md`) now gates on this migration, in four steps:
  1. Confirm the migration and both role settings, and note the time, T. `schema_migrations` has
     no applied-at column, so T stands in for it.
  2. Restart the project, which recycles PostgREST, Supavisor and the worker's pooled backends.
  3. Check that no `authenticator` or `postgres` client backend in `pg_stat_activity` started
     before T.
  4. Read `0` from a new connection.

  A new connection alone proves nothing about the pooled, long-lived backends: they keep `-1`
  until they log in again. Shown locally on 2026-10-12: a session opened before the setting read
  `-1` while a new one read `0`. The step-3 query returned that session while it lived, and no
  rows once it ended. Decision 031 records how the setting is set.

## 2026-10-11 — The person-delete fence is per entry (GOO-1041)

- `20261011002000_person_delete_fence_per_entry.sql` (Nick, 2026-10-11): a name is not a person,
  so the account-wide fence from `20261011001000` also blocked a different "Sam" in an unrelated
  older entry. `person_delete_fences` gains `entry_id` (cascades with the entry) and the key
  (user_id, entry_id, name_key). `delete_person` fences the names on the entries linked to the
  person and on those still being analysed (`private.person_fence_in_flight()`: statuses up to
  `detecting_persons`); the restated `reconcile_person` neither creates nor links a name fenced on
  the entry it reads, and any other entry may create it. Rows from the first version would be
  deleted first; production had none. A `reason` column (`linked` or `in_flight`) sets retention
  (Nick, 2026-10-11): a linked fence lasts as long as its entry (entry and account cascades, no
  purge); an in-flight one is purged after a day by the restated `purge_person_delete_fences`
  (hourly); an entry that is both is fenced linked. Hashing, RLS, no grant and the guard
  classifications are unchanged; their reasons and the account-deletion manifest (with its app
  copy) restate the retention.
- The migration is ordered expand, switch, contract, because the runner applies it statement by
  statement: nullable columns and the new key's index first; the old key dropped and the new
  `delete_person` installed in one DO block; then rows with no entry deleted, NOT NULL set and the
  index promoted to the primary key. It adds an `entry_id` index for the cascade and a partial
  `deleted_at` index for the in-flight purge, and drops the old `deleted_at` index.
- `delete_person_test.sql` (33: also the in-flight purge at a day, a linked fence past 30 days
  and gone with its entry, and the fence on a name the alias redirect resolves to) and `person-delete-fence.integration.test.ts` cover the linked
  entry re-analysed, the entry in flight and the unrelated older entry. Decision 032, the people
  intent.

## 2026-10-11 — delete_person (GOO-1041 PR A)

- `20261011001000_delete_person.sql` adds `public.delete_person(uuid)`: deletes one of the caller's
  people, every `entry_persons` row naming it and the open prompts targeting it. Entries' text,
  insights and closed prompts stay (Nick, 2026-10-11). GoodParts only, no connector, expected
  caller, account lock; `person_not_found` (P0002) otherwise. The app half is PR B.
- The person-delete fence (Nick, 2026-10-11): `delete_person` writes `public.person_delete_fences`
  (sha256 of account and canonical name, per name and alias; kind; `deleted_at`), and the restated
  `reconcile_person` does not create a fenced person from an entry written before the delete, so a
  detect-persons run in flight cannot undo it. Kept 30 days (`purge-person-delete-fences`, hourly).
  The claim, export, per-app delete and retention guards and the account-deletion manifest (and its
  app copy) classify the table. `person-delete-fence.integration.test.ts` runs the interleaving.
- New pgTAP `delete_person_test.sql`; `app_rpc_matrix` (39 GoodParts-only RPCs),
  `client_grant_surface` and `definer_require_app_coverage` list it. Decision 032, *Delete a person*.

## 2026-10-11 — delete_entry records the derived fields it cleared (GOO-1049)

- `20261011000000_entry_delete_cleared_fields.sql` restates `delete_entry` so the tombstone's
  `report.cleared` names, by id, the derived fields it cleared: parts (`summary`, model-written
  `description`, `triggers`, `beliefs`), persons (`summary`, `valence`), the relationships whose
  evidence text went, and whether memory and the forecast were cleared. Ids and field names only.
- Fields are read just before the update that clears them, by its own tests. The client's answer
  is unchanged. The record is an audit trail only: withholding stays the account-wide hold
  (option (b)), as Nick ruled on 2026-10-11. Decision 032, *Cleared fields*.
- New pgTAP `delete_entry_cleared_fields_test.sql`.

## 2026-10-11 — A resynthesis dropped under a withdrawal is re-sent once it is lifted (GOO-1048)

- `20261010005000_resynthesis_owed.sql` adds `public.resynthesis_owed`: per account, the part and
  person ids of resyntheses the worker dropped under a GoodParts collection withdrawal. Ids only,
  worker-only (RLS on, no client grant), cascades with the account.
- The worker's drop (`processResynthesis`, now outcome `parked`) retires the message and owes its
  ids in one transaction (`resynthesisOwed.ts`); the withdrawal confirming pass owes the ids of a
  delayed copy it deletes in its own transaction. The "stays cleared" Sentry warning is gone; a row
  reaching the 200-id cap is reported instead.
- `sweepOwedResynthesis` runs on the poll loop once a minute: for up to 25 accounts whose
  withdrawal has been lifted it sends one resynthesis with every owed id and deletes the row.
- The claim, export, per-app delete and retention guards classify the new table. Decision 032,
  *Owed resyntheses*.

## 2026-10-10 — The app's delete sweep reads each stamp's latest begin (GOO-1052)

- `20261010004000_entry_delete_latest_begins.sql` adds `public.entry_delete_latest_begins()`:
  `(entry_id, begun_at)` for the caller's stamped entries, from `private.entry_delete_begins`. Ids
  and times only. GoodParts only, no connector, expected caller, authenticated only; no lock.
- The app's launch sweep counts its grace from it instead of `deleting_at`, which keeps the first
  begin for the 24 h backstop and its 48 h cap. Re-stamping `deleting_at` on every begin was
  rejected: it would move the backstop's clock. Decision 032 has the reasoning.
- New pgTAP `delete_entry_latest_begins_test.sql`; `app_rpc_matrix` (38 GoodParts-only RPCs),
  `client_grant_surface` and `definer_require_app_coverage` list the new signature.

## 2026-10-11 — AssemblyAI's 1-day retention setting, in the erasure inventory (GOO-1056)

- `context/knowledge/vendor-erasure-coverage.md`: the AssemblyAI row records the Data Controls
  TTL Nick set on 2026-10-11. Deletion of audio and transcripts starts 1 day after each request
  made from that date, and it can lag. The TTL is owner-confirmed and must be re-checked in the
  dashboard before a response cites it. Earlier requests stay on AssemblyAI's unverified defaults.

## 2026-10-10 — The encryption backfill job and runbook (GOO-1029, encryption 8/17)

- `POST /admin/backfill-encrypt` on the worker, behind `ADMIN_SECRET`.
  - It runs the step-6 sweep (`sealUser`) per user until a sweep seals nothing, a page of users
    per call in id order after a cursor. It is idempotent and resumable.
  - `{"dry_run": true}` returns pending counts per table and fetches no key.
  - Sealing answers `409 sealing_disabled` unless `CONTENT_SEALING_ENABLED` is `true`.
  - Results are counts and codes only.
- Every sealed value is now opened again and compared with its plaintext before it is written
  (`sealVerified`). This covers dual-write as well as the backfill. A row that fails is not written
  and stays pending, counted as `verify_failed`.
- `backend/docs/encryption-backfill.md` is the runbook. It puts the purge of the orphaned anonymous
  test accounts first (Nick, 2026-10-10, on GOO-1029):
  1. a read-only candidate list;
  2. Nick confirms it;
  3. `delete_account_core` under the retention sweep's re-check;
  4. the backfill, a dry-run check, `VACUUM FULL`, and the logging check.
- The logging check found `auto_explain.log_min_duration = 10000` with unlimited parameter length
  on prod. Any statement slower than 10 s is logged with its parameters. The runbook leaves that to
  Nick; `log_statement` (`ddl`) and `log_min_duration_statement` (`-1`) are as expected.
- No migration. Nothing runs in prod until Nick approves the run.
- Review fixes (#985):
  - Only key failures are counted per user. Any other error stops the call with a 500, so the
    cursor never passes a user that was never tried.
  - The runbook loop uses `curl --fail-with-body` and stops unless each page is a page with empty
    `failed` and `keyFailures`.
  - The admin handler has boundary tests: 401 without the secret, and 200, 409, 400 and 500, the
    500 logging a code only.
  - Runbook step 0 waits for Supabase to set `auto_explain.log_parameter_max_length = 0` (Nick,
    2026-10-10).

## 2026-10-10 — The kill-switch runbook covers the app half (GOO-1019, app)

- `backend/docs/kill-switches.md` now describes the app half, which ships with the GoodParts OTA
  after its merge. The app reads the switches at launch, on every foreground and on reconnect, and
  keeps the last values it read. `recording` off refuses new starts, and `paywall` off skips the
  app's trial gate. `cloud_voice` off holds cloud takes on the phone as "Transcription paused".
- On the edge function's 503 `cloud_voice_paused` the app holds the take too. The edge function
  also gives that 503 when its own switch read fails, so the app reads the switch again after
  30 s, 2 min and 10 min. Decision 034's consequences say so.
- No server change: the runbook and decision 034 are the only backend files.

## 2026-10-10 — The cloud_voice kill switch on the server (GOO-1019, edge function and worker)

- `transcribe` reads `current_kill_switches('goodparts')` with the caller's own token, after the
  app and expected-caller checks and before any upload.
  - With `cloud_voice` off, it answers 503 `cloud_voice_paused`, and no audio reaches AssemblyAI.
  - A failed read answers the same, because `cloud_voice` is the safety switch.
  - A database without the RPC (PGRST202), or with no row, counts as on.
- The worker's transcription drain reads `private.feature_enabled('goodparts', 'cloud_voice')`
  after the withdrawal gate and before the delivery ceiling.
  - Off: the take is re-sent as a fresh message delayed 300 s, in the same transaction as the
    retire (`handOffMessage`). Nothing is submitted, and a pause of any length never spends
    delivery attempts or fails a take.
  - A failed read leaves the message for redelivery.
- `backend/docs/kill-switches.md` rollout status updated.

## 2026-10-10 — Server-side kill switches (GOO-1019, migration)

- Decision: [034 — Kill switches live in Supabase, not in PostHog flags](../decisions/034-server-side-kill-switches.md)
  (Nick, 2026-10-10). The subscription-and-trial and voice-journaling intents state the
  exceptions.
- New `public.kill_switches (app, key, enabled, reason, updated_at)`, seeded for GoodParts with
  `paywall`, `recording` and `cloud_voice` all on. RLS is on and clients hold nothing.
  `service_role` may only read, so a leaked service key cannot flip a switch. Operators flip a
  switch with an UPDATE as postgres; `backend/docs/kill-switches.md` has the line for each switch.
- `current_kill_switches(p_app)`: the client read, for authenticated users. It is app-bound like
  `current_security_notice`, and registered in the grant, require-app and RPC matrix tests.
  `private.feature_enabled(app, key)` is the server read; a missing row counts as on.
- `submit_entry` and `submit_audio_entry` are restated with one change: the trial check also
  requires `feature_enabled('goodparts', 'paywall')`. With the paywall switch off, every account
  gets past the 5-take trial, old bundles included.
- Owner decisions (Nick, 2026-10-10):
  - recording off blocks only new starts in the app;
  - cloud voice off pauses AssemblyAI in the app, the edge function and the worker; those changes
    ship next;
  - when unread, cloud voice counts as off; the paywall and recording count as on.

## 2026-10-10 — Account deletion reports the provider's copies (GOO-1046)

- `private.account_delete_provider_statuses(uid)`: the account's provider register rows as
  `{provider_transcript, provider_upload}`, each `{status, count}`, in
  `entry_delete_provider_statuses`' shape.
- `public.delete_account(p_with_providers boolean)`: the no-argument form, then `{residue,
  providers}`. Account-wide (all four apps), never a connector, authenticated only; the
  no-argument form is unchanged for older builds.
- New pgTAP `delete_account_provider_status_test.sql`. The account-wide count (28 to 29), the grant
  surface and the require-app coverage list the new signature; three tests that read
  `delete_account`'s body by name now name the no-argument form. Decision 032, *Account delete
  provider status*.

## 2026-10-10 — Worker dual-write, off by default (GOO-1027, encryption 6/17, worker half)

- **Adapters.** `crypto/aws-json.ts` signs KMS and DynamoDB JSON calls with the worker's own
  SigV4, with no AWS SDK. Hosts are pinned to us-east-1, and errors carry type and status, never a
  body. `crypto/aws-adapters.ts` implements the keyring's ports. KMS calls name
  `alias/goodparts-content` and the user-dek encryption context. The `goodparts-user-keys` item is
  `user_id`, `status`, `current_version` and a `wrapped_deks` map. Reads are strongly consistent;
  the create is conditional on `attribute_not_exists`; the tombstone is one UpdateItem that
  REMOVEs the map.
- **Sealer.** `sealing/columns.ts` lists the expand migration's 53 sealed columns, and a unit test
  holds it to the seal guard's trigger arguments. How each column is sealed:
  - text as UTF-8;
  - arrays, jsonb and numeric scores as `to_jsonb()::text`;
  - halfvec as `extensions.halfvec_send` bytes, the stored f16 bits exactly.

  `sealing/sealer.ts` seals one user's pending rows, meaning plaintext with no sealed sibling or a
  name with no blind index. Each row is resealed in full from what Postgres stores. Keys are
  fetched first, outside any lock; every AWS call has a 5s deadline. Rows are then written in
  chunks of 25, one short transaction each, holding the account write lock with 2s lock and 5s
  statement timeouts, so the sealer gives way to the user's own writes. Nothing is sealed once a
  delete is begun. Each write uses `app.seal_only`, an xmin compare-and-set and a savepoint per
  row. Blind indexes come from the stored `canonical_name` and
  the canonicalized aliases.
- **Dual-write.** The five drains call `sealAfterWork` after each user's work. Sealing never
  fails a job, and failures are reported once, by error class and code.
- **Embedding hashes.** With sealing on, `parts`/`persons.embedding_1024_hash` is
  HMAC(k_hash, text). A legacy sha256 still counts as a cache hit, and is rewritten to the keyed
  hash. When the keys are unavailable, a run reuses the stored vectors as they are and embeds
  nothing: a row with no usable vector stays heuristic-only until the keys are back, so no
  plaintext sha256 is stored. A keyed hash is written only while the row still belongs to the
  user whose k_hash made it (`user_id` in the predicate), so a part or person that
  claim_anonymous_data moves mid-stage never gets the anonymous user's HMAC.
- **Guard.** `no-plaintext-derived-output.test.ts` holds three rules:
  - only the vault codec decrypts;
  - the sealer core never logs;
  - the `llm_calls` and `worker_job_runs` inserts write only their pinned, content-free columns.
- **Off unless `CONTENT_SEALING_ENABLED=true`.** Switching it on is an operator step after the
  GOO-1024 stack update (`worker/aws/README.md`).

## 2026-10-10 — Seal-only writes keep updated_at (GOO-1027, encryption 6/17, migration half)

- Migration `*_seal_only_writes.sql` restates `private.seal_guard()` with one rule, S, for a
  transaction that sets `app.seal_only = 'on'` (the worker's sealer, decision 031 step 6):
  an INSERT raises `seal_only_write_inserts`; an UPDATE that changes any column other than the
  sealed values, blind indexes, `key_version` and `updated_at` raises
  `seal_only_write_changed_plaintext`; and `updated_at` keeps its old value. Rules A to D are
  unchanged and still apply.
- Why: the sealer rewrites only sealed siblings of rows that already exist, and the tables'
  `set_updated_at` triggers would otherwise make every sealed row look freshly edited to
  suggest-prompts' follow-up cadence, the stranded-completion sweep and the app.
- Without the mark nothing changes. No grant changes; nothing sets the mark until the worker
  half ships with sealing switched off by default.

## 2026-10-10 — A delete stamp belongs to the begin that set it (GOO-1050)

- `private.entry_delete_begins.stamp`: the latest begin's token. `record_entry_delete_begin`
  writes a fresh one on every begin, so every begin takes the stamp over; `deleting_at` still keeps
  the first begin's time for the 24 h backstop.
- New overloads, authenticated-only and GoodParts-only like their one-argument forms:
  `begin_entry_delete(id, stamp)` records and answers the caller's token;
  `cancel_entry_delete(id, stamp)` clears only under the latest token, otherwise answers
  `cancelled` with `superseded: true`. A null token acts as the one-argument form, and a stamp with
  no token (begun before GOO-1050) is cancelled under any token. Each reads the token under the
  account lock (`private.entry_delete_stamp_owner`) and calls the one-argument form.
- `delete_entry` gets no token form (PR #978 review): the phone removes the recording before it
  calls it, so refusing a taken-over phone could leave a live entry without its recording. A
  delete finishes whichever phone sends it; the other's re-scrubs.
- The one-argument forms and the backstop are unchanged and ignore tokens, for builds before
  GOO-1050. New pgTAP `delete_entry_stamp_ownership_test.sql`, including A removes, B begins, A
  deletes; four surface pins list the two signatures. Decision 032, *Stamp ownership*.

## 2026-10-09 — The PostHog analytics id is per app (GOO-1017)

- New `app_analytics_ids (user_id, app, analytics_id)`: one random PostHog id per account and app
  for BecomingOne, Shanks and Simple Rituals. Server-only. GoodParts keeps
  `profiles.analytics_id`, so no GoodParts person in PostHog changes.
- `analytics_identity()` keeps its signature and returns the id for the token's app claim. A
  goodparts claim, or none (GoodParts builds before the session bind), returns the profile's id,
  so old bundles get exactly what they got before.
- Account deletion registers every per-app id as `posthog_person` beside the GoodParts one (or
  `posthog_person_if_orphan` on an operator sweep). A claimed or erased-on-behalf source's
  per-app ids are kept against the destination in `claimed_analytics_ids`, and
  `analytics_ids_owned` counts live per-app ids. The worker erases each row by its ref, unchanged.
- `export_account_data()` adds `analytics_ids`. `delete_app_data` is unchanged: analytics ids go
  with the account. Disclosure and subprocessor text are unchanged.

## 2026-10-09 — Shanks chunk tags and teacher tenancy (SAT-124, database half)

- Migration `*_shanks_chunk_tags.sql`: `shanks_chunks` gains `source` (recorded|ai_voice), `phase`,
  `themes`, `depth` (standard|deeper), `wrap_group`/`wrap_role`, `stretchable`, `course_only` and
  `health_flag` (claim|topic), with row checks; every theme is a lower-case word
  (`private.shanks_themes_valid`, IMMUTABLE, EXECUTE for service_role only).
  `shanks_meditations` gains `source` as well. All three catalog tables gain `tenant` (default
  `shanks`) and a restrictive `<table>_tenant_scope` policy: a token whose `app` claim is set reads
  only its own teacher's rows (null passes until GOO-857).
- Deferred `*_content_rules` triggers: chunk and course tenancy, a chunk of its meditation's
  source, depth wrapping of published meditations (check_in and permission before a deeper chunk,
  grounding after), and no mixed sources across a published course's meditations and chunks;
  errcode 23514, `shanks_content_rules`.
- `shanks_chunk_tags_test.sql` (41). `app_scope_policies_test` excludes tenant scopes from the
  owner-app checks and admits them on the catalog allowlist; `client_grant_surface_test` lists them.
- The content-rules trigger takes the same advisory lock as the publish-order checks before it
  reads, so concurrent commits are checked in turn; repeatable read is refused (0A000).

## 2026-10-09 — Open single-entry delete to the app (GOO-1040 PR 3, decision 032)

- `*_entry_delete_begin_grant.sql` grants `begin_entry_delete(uuid)` to `authenticated`, and
  nothing else; a repeated grant is a no-op. It is the switch PR 1 held back: merge it only after
  the PR 2 worker is deployed and verified. Rollback is a migration that revokes it.
- Begin is back in `client_grant_surface_test.sql`, the GOO-856 matrix (34 to 35 GoodParts-only
  RPCs) and `definer_require_app_coverage_test.sql` (GoodParts-only class and the
  `refuse_connector()` set). `delete_entry_test.sql` now checks that `authenticated` can execute
  begin and `service_role` cannot; the twelve tests that granted begin inside their transaction
  no longer do.
- `remove_person_runbook_test.sql` runs `GOO-654-LAUNCH.md`'s remove-a-person block as written
  against a synthetic account and checks what the runbook says it does: the person, its linked and
  unlinked mentions and every prompt targeting it gone, the summaries of the parts and persons in
  its entries cleared, memory stamped stale and one resynthesis queued under the next epoch,
  another account untouched. `scripts/remove-person-runbook-copy.test.mjs` holds its copy to the
  runbook's block, and the Scripts workflow filters on `GOO-654-LAUNCH.md`.
- `entry_deleted` flips to `provesNoEntryRow: true` in the admit manifest, as the app adds it to
  its whitelist.

## 2026-10-09 — A Visit records the edge it was opened from; a both-sides note is a Visit (GOO-1045)

- New `part_visits.source_edge_id`: the system edge (a `part_relationships` id) a Visit was opened
  from. Nullable, no default, no backfill, and no foreign key, so no merge, undo, claim, part or
  entry delete ever deletes or rewrites a Visit. Readers join on `(id, user_id)`; no row means the
  edge is gone (decision 033).
- `create_visit` takes an optional last argument, `p_edge_id`. The 9-argument overload is
  dropped, and old bundles keep saving through the default. A part Visit keeps the edge only when
  it is the caller's and touches the part; otherwise it stores null and never refuses.
- New kind `both_sides`: a note on a polarized pair, with no part, its edge required and a
  missing or foreign edge refused with `edge_not_found`. The app does not save it yet.
- A Visit follows its edge when a merge, a claim or single-entry delete removes the edge but the
  pair survives on another row, as evidence and verdicts do. `undo_merge` moves it back.
- Script fixes: `definer-require-app.test.mjs` removes a target a later migration drops, and
  `newestCheckValues` skips a CHECK that names a column only as `is [not] null`.

## 2026-10-09 — Shanks audio is private (SAT-126 PR 2)

- Migration `*_shanks_private_audio.sql` creates `shanks-content` as a private, MP3-only bucket and
  a `storage.objects` SELECT policy for authenticated: an object is readable (and signable) only
  when a `shanks_chunks` or `shanks_meditations` row the reader can read names it as
  `storage://shanks-content/<key>`. The draft stage therefore carries over to audio; a connector
  token and anon read none. `audio_url` is indexed on both tables.
- Production had no such bucket and no Shanks rows on 2026-10-09, so nothing live changes.
- `shanks_private_audio_test.sql` (15), including index use and the service-role bypass;
  `client_grant_surface_test.sql` lists the new policy.

## 2026-10-09 — Shanks content is a draft until reviewed (SAT-126)

- `shanks_meditations`, `shanks_chunks` and `shanks_courses` gain `status` (`draft` or
  `published`; existing rows backfilled `published`, new rows default `draft`) and `reviewed_by`.
- The read policies now return published rows only, plus drafts for accounts in the new
  service-role-only `shanks_content_reviewers`, asked through `private.is_shanks_content_reviewer()`
  (SECURITY DEFINER; EXECUTE for authenticated so the policy can call it). anon still reads nothing.
- The three tables gain GOO-834's restrictive `<table>_no_oauth_client` refusal, since their read
  is no longer a plain `true`: a connector token reads no Shanks content. The reviewer table is
  operator data, named in the claim, export, retention and deletion-scope coverage lists (and
  `account-deletion-scope.json`, with the app copy regenerated).
- Deferred constraint triggers (`private.shanks_publish_order()`) refuse at commit a published
  course with a draft meditation, a published meditation with a draft section, and a meditation
  in a published course going back to draft alone (errcode 23514, `shanks_publish_order`).
- Production held no Shanks catalog rows and no `shanks-content` bucket on 2026-10-09, so no
  published content changes state. A Shanks build that reads `status` falls back to the old
  column list until it is applied.
- Every publish-order check first takes one transaction-level advisory lock, so two concurrent
  commits (say, publishing a course while unpublishing a meditation in it) are checked one after
  the other under read committed, and the second sees the first. Repeatable read is refused.
  `publish.py --live` locks the rows its published-content guard reads before checking them.
- `shanks_draft_stage_test.sql` (22); `shanks_awareness_rls_test.sql` fixtures now publish their
  rows explicitly.

## 2026-10-09 — 24h backstop for leftover entry delete stamps (GOO-1040, decision 032)

- `private.expire_entry_delete_stamps`, on its own pg_cron job every 15 minutes, cancels each
  `entries.deleting_at` stamp older than 24 hours (`private.entry_delete_stamp_backstop_age()`),
  oldest first, at most 50 cancels attempted a run (the scan reads past busy accounts, up to 40
  times that), so PR 2's per-account deferral cannot hold an account forever.
- It cancels through `private.cancel_entry_delete_for`, `cancel_entry_delete`'s body moved
  unchanged; the RPC keeps its checks, signature and grants and calls it.
- Accounts are try-locked (an account another writer holds is skipped, never waited on), the stamp
  is re-read under the lock, and each cancel runs in its own subtransaction with the account lock
  held outside it; a failed one waits an hour before it is tried again, and its marker never
  raises.
- A stamp is also left alone for an hour after its latest begin (`private.entry_delete_begins`,
  written by the trigger `entries_record_delete_begin`), since begin keeps the first stamp, but
  only until 48 hours after the first begin (`private.entry_delete_stamp_backstop_cap()`): an
  account is held at most 48 h plus one 15-minute sweep interval.
- Counts per run go to `entry_delete_backstop_runs` (no ids; `service_role` reads; every run drops rows past 90 days).
  Partial index `entries_deleting_at_idx`. Ships after #961 and before PR 3's `begin_entry_delete`
  grant.

## 2026-10-09 — An analytics grant cannot slip past a revoke its maker had not seen (GOO-1015)

- `grant_consent` takes an optional last argument, `p_seen_revoked_at`. It is the newest server
  revoke instant the device had seen. An analytics grant is refused as `analytics_grant_superseded`
  when an account_holder revoke, either the off marker or a revoked row, is newer at millisecond
  precision. Both sides are server instants, so a fast device clock no longer lets a grant past an
  off made on another device. Null keeps the timestamp check alone.
- The 7-argument overload is dropped, and earlier bundles keep working through the default. The
  body is main's effective definition plus the new check. Migration `*_analytics_grant_seen_revoke.sql`.

## 2026-10-09 — One account-wide gate for a begun delete (GOO-1040 PR 2, decision 032 option b)

- **Worker.** While any entry on an account has `deleting_at` set, `entry_pipeline`,
  `post_enrichment`, `seed_prompts` and `resynthesis` messages for it are deferred at message start
  (`account-delete-gate.ts`): re-sent unchanged and held 60 s in the transaction that retires them,
  at `read_ct` 0, never dropped. A message for the stamped entry itself keeps its own handling.
  Transcription is not gated. The admin reclassify and part-summary backfill skip such accounts.
- **Fence.** The write fence also refuses under any begun delete (`DeleteBegunError`), since begin
  moves no epoch: post-enrichment re-enqueues, resynthesis re-sends, and the entry pipeline releases
  its job and re-sends (the withdrawal park) instead of failing the take.
- **Every model call** made for an account re-checks it (`model-gate.ts`), so a run a begin
  overtakes stops before its next call, not at its next write. Reclassify re-checks each part.
- **Alert.** Past 30 minutes deferred, one Sentry warning per message chain
  (`account-delete-gate-stuck`, queue and message id only); the message stays deferred.
- **Readers.** recall-answer answers `thin`, suggest-part-names sends no description, and the
  connector returns no part prose, insights or targeted prompts while a delete is begun on the
  account. A failed check fails closed.
- **Removed.** `begun-delete-text.ts` and every per-entry withholding of derived text (the prompt
  part description and summary, the suggest-prompts and memory withholding, the memory deferral,
  the insight-title filter), recall's per-record filter, the connector's `begunDeleteIds`.
- **Open.** The app does not yet guarantee a `kept` or interrupted stamp is retried or cancelled on
  next launch, so a stamp can hold an account's model work indefinitely (decision 032). Follow-ups
  GOO-1048 and GOO-1049.

## 2026-10-08 — The worker side of single-entry delete: the epoch fence and resynthesis (GOO-1040 PR 2, decision 032)

- **Content epoch fence.** Every post-enrichment, import, entry-pipeline and resynthesis run reads
  `profiles.content_epoch` before it reads the journal (`startContentEpoch`), and every write of
  text built from more than its own entry re-reads it under `lock_account_for_write` and throws
  `ContentEpochMovedError` when a delete moved it, writing nothing: `writeUnderEntryOwner`
  (analyze, detect-persons, mapping, reflect-entry, suggest-parts), the `stageWriteFence` stages
  (suggest-prompts with its `quote_back`, forecast, the insight and memory transaction with its
  cadence stamp, the detect-* prompt writes) and `writeFenced` (part and person summaries, which
  used to be written with no check at all). The part embedding cache is written only while the
  description it embedded is still the part's.
- **Re-enqueue, never drop.** An aborted post-enrichment run stops its remaining stages and
  re-enqueues the entry through the existing contract (`requeuePostEnrichment`: same owner, same
  generation, retired atomically), carrying `epoch_aborts` and visible at once: a delayed row would
  count as the entry's live message and `begin_entry_delete` would refuse it for the whole delay.
  Sentry gets one warning when a chain reaches three. Each abort needs a delete that committed during the run, so the chain
  ends when the deletes stop. An entry-pipeline stage is run again, with no count bound, while the
  epoch really advanced (re-read for the entry's current owner), so a burst of deletes of other
  entries never fails the take being analysed; an abort no committed change explains fails the stage
  like any other error. `writeUnderEntryOwner` checks the epoch of the account whose lock it holds
  (after the generation fence): an epoch the run read for another account, before a claim re-owned
  the entry, counts as moved.
- **Resynthesis handler** (`resynthesis.ts`, queue `resynthesis`): fenced on the account lock and
  the epoch (`accountScoped`), it re-derives each named part's cleared description (and, on a part
  a confirmed suggestion made, its triggers and beliefs), re-summarises the named parts and
  persons, rebuilds the forecast and runs memory synthesis, which is due while
  `memory.stale_since > synthesized_at` with no new-take check (`content_removed`) and never below
  eligibility. Missing ids are skipped; a moved epoch re-sends the message after a pgmq delay that
  doubles per abort from 30 s to a 300 s cap (`epochAbortDelaySeconds`), never retiring it unrun
  (nothing else re-derives a cleared description, triggers or beliefs). Past the read_ct ceiling it
  is re-sent as a fresh copy up to `RESYNTHESIS_POISON_RESENDS` (3) times, then retired with a
  Sentry warning naming the user, parts and persons. Each part is built on its own, so one part's
  model error costs no other part; a step failure other than a moved epoch re-sends a copy naming
  only what failed (a failed forecast or memory step re-sends one with no ids, which runs both
  again), later each time, up to `RESYNTHESIS_STEP_RETRIES` (3), then retires it with a Sentry
  warning naming what stays unbuilt. The latest take is read after the rebuild,
  and synthesis skips a run whose entry is under a begun delete. Person summaries are written in
  one fenced transaction per stage.
- **A cleared memory stays due until it is rebuilt.** A `content_removed` synthesis run whose
  reply has nothing usable records no run (`synthesized_at` is left, so `stale_since` still makes
  the account due) and throws `MemoryRebuildUnusableError`, which the resynthesis handler retries.
  Before, keep-on-fail stamped the run and the cleared memory stayed blank until the ordinary
  cadence came round.
  Registered in `config.queues`, the poll loop, job telemetry, the withdrawal action (dropped) and
  the confirming pass's queue check.
- **Inputs.** No rebuild reads an entry with `deleting_at` set: retrieval, recall evidence, the
  synthesis stats and pools, the forecast history, part and person summaries, the re-derivation,
  `quote_back`, cited-day verification for a new insight, the rename candidates' quotes and the
  admin reclassify-part-categories pass. Re-validating an existing insight still counts such an
  entry, so a cancelled delete expires nothing. A tombstoned entry has no row left to read. The
  admin part summary backfill reads the epoch, then re-reads the part, writes through the
  account-scoped fence and skips a part whose epoch moved.
- **A begun delete is a stale delivery.** `failEntryAndJob`, `completeTranscription`,
  `failTranscription` and `withholdCompletedTranscription` match nothing under `deleting_at`, so
  the drains retire the message and the webhook acks `ignored` (and still erases the provider copy)
  instead of looping on `entry_deleting`; `reserveTranscriptionSubmission` never sends a stamped
  take's audio; a claim the PR 1 trigger refuses is reported `skipped` and retired. The one
  exception is the withdrawn `unrecoverable` transcription path (no audio, no provider id): its
  message is left for redelivery; `delete_entry` purges it, and after a cancel, which fails such a
  take itself, the next delivery finds it failed and retires it. A post-enrichment delivery
  skipped under a begun delete is retired only under the account lock while the stamp still
  stands (`retireHeldPostEnrichment`), since `cancel_entry_delete` re-sends it from
  `post_enrichment_held_at` unless a delivery is still queued; Sentry gets an `info` event.
- **On PR 1's fold-ins and main's expand.** The resynthesis a cancel queues (epoch moved, memory
  stale with its text kept, ids possibly empty) runs through the same handler. The part
  re-derivation leaves a field with a sealed copy alone, so the seal guard's rule A never nulls
  one; the worker never writes `key_version`. Two integration fixtures write the
  `analysis_error` copy main's pairing check now requires.
- **Ninth review.** A part re-derivation or part summary whose reply gives nothing usable for a
  needed field throws (`PartRebuildUnusableError`), so the part is re-sent as a failed step instead
  of retired as done. A resynthesis the withdrawal gate drops is reported to Sentry with its ids,
  since reinstatement does not re-send it. The memory prompt's current key insights leave out an
  insight citing an entry under a begun delete, by evidence row or `[entry:id]` token.
- **Tenth review.** A `content_removed` memory reply with no summary is unusable whatever it kept
  when the cleared memory has no text left; a person rebuild with no usable summary is re-sent
  (`PersonRebuildUnusableError`); step re-sends are held 5 to 60 minutes, five times; the memory
  rebuild passes over crisis takes for its latest entry and throws rather than skips. Text derived
  from an entry under a begun delete (proven part descriptions, part and person summaries, the
  memory text) stays out of model prompts, and recall-answer, suggest-part-names and the ChatGPT
  connector leave such an entry out.
- **Eleventh review.** A part that needs only its lists accepts a parsed reply with none, rather
  than being re-sent five times and reported abandoned. The withdrawn `unrecoverable` transcription
  message under a begun delete is retired past the delivery ceiling. The withdrawal confirming pass
  drops unread (delayed) resynthesis copies instead of waiting out their delay. Rebased onto PR 1's
  current history; the integration harness grants `begin_entry_delete` only inside its own
  transaction, since PR 1 ships it with no client grant.
- **On PR 1's tenth review.** A cancel's resynthesis now also names the parts unlinked from the
  entry while it stayed; the handler needed no change, and an integration test pins that such a
  part is named and re-summarised. `search_entries_1024` now skips a begun delete itself, so the
  connector's search filter behind it is a second check. Decision 032's list of `deleting_at`
  readers outside the worker is kept once, in PR 1's text.
- **Twelfth review.** A part's model-proven description and summary from an entry under a begun
  delete are kept out of the corrections roster (every stage that prepends it), detect-duplicates
  and detect-rename-candidates (prompt and embedding text), reflect-entry and the reclassify pass,
  through shared SQL (`PROMPT_PART_DESCRIPTION`, `PROMPT_PART_SUMMARY`). A memory run whose stored
  text is withheld is deferred instead of overwriting the memory a cancel would need. The
  entry-pipeline poison-age retire under a begun delete runs under the account lock
  (`retireUnderBegunDelete`). Outside the worker, while a delete is begun: recall-answer sends no
  part summary and drops an inline entry under it by an id-only read, suggest-part-names sends no
  model-proven description, and the ChatGPT connector withholds part prose, insights citing the
  entry and targeted prompts.
- **Drain.** AssemblyAI's DELETE counts a 404, a 410 or a 4xx saying the transcript was already
  deleted as erased, so the re-sent DELETE is idempotent and `erased_at` (what
  `entry_delete_provider_statuses` reads) is written.

## 2026-10-09 — Delete a single entry everywhere, and check it is gone (GOO-1040 PR 1, decision 032)

- **Four RPCs**, each GoodParts-only, refusing a connector token, asserting the expected caller and
  taking the account lock: `begin_entry_delete` (refuses in-flight entries, stamps
  `entries.deleting_at`, registers the provider transcript, returns the audio key, `audio_path` for
  takes older than `audio_object_key`), `cancel_entry_delete`, `delete_entry` (one transaction:
  deletes and scrubs every artifact, charges an enriched take the worker never charged, clears and
  queues the synthesis, re-reads every store including `storage.objects`, and rolls everything back
  to `kept` on any residue; provider copies are reported, never blocking) and
  `verify_entry_deleted` (`deleted` only under a completed tombstone of the caller's).
- **Schema** (`*_entry_delete_schema.sql`): `entry_deletions` (the tombstone; RLS on, no client
  grant, no content), `entries.deleting_at` with a trigger refusing any status change while it is
  set, `memory.stale_since`, `profiles.content_epoch`, the `resynthesis` queue (also named in
  `worker_job_runs`' check), `private.purge_pgmq_for_entry`,
  `private.register_goodparts_entry_residue`, `parts.description_model_written_at` with the trigger
  that stamps it, and restrictive `entry-audio` delete and update policies that refuse a
  `client_id` token.
- **Guards on other paths:** `submit_entry` and `submit_audio_entry` refuse a replay of a deleted
  take (`entry_deleted`) before the failed/MCP/OAuth re-admit branch, and a re-admit under a begun
  delete (`entry_deleting`); `reanalyze_entry` refuses `entry_deleting`. Both codes are in the admit
  manifest; PR 3 flips `entry_deleted` to `provesNoEntryRow: true` as it adds it to the app's
  whitelist.
- `delete_app_data_goodparts` deletes the tombstones and bumps the epoch; `claim_anonymous_data`
  re-owns the tombstones with the entries and re-sends queued `resynthesis` messages to the
  destination (rewritten in place); `merge_persons` takes the account lock (rewritten in place);
  `account-deletion-scope.json` and the coverage tests name `entry_deletions`.
- **Owner decisions:** reflections on later entries are a documented gap (Q1); a part's description
  is cleared only when provenance proves the model wrote it (amendment 2); AssemblyAI copies are
  reported `removed` or `requested_unconfirmed` and never block (amendment 4). Trial and entry
  accounting are never handed back.
- **Amendments 4 and 7:** a begin re-sends an unconfirmed provider erase (its register row's
  attempts are reset); the merge-snapshot scrub also nulls each `<key>_enc` sibling it finds, so it
  works before and after GOO-1026 seals the columns (`embedding_1024_enc` of a model-described
  part included, since the expand landed first); the queue purge walks `pgmq.list_queues()`. A
  person rename keeps each part description's provenance (`propagate_person_rename` rewritten in
  place), so it cannot mark a possibly user-written description as the model's.
- **Review findings:** the merge-snapshot scrub decides which captured parts and edges the entry
  fed from the snapshot's own `entry_parts` and `relationship_evidence` elements, read before they
  are stripped, so an absorbed part's text, lists and embedding and the edges a merge deleted are
  cleared, and `undo_merge` after the delete restores none of it (the residue re-read checks
  snapshot text too). A claimed anonymous take's recording, under the anonymous prefix the owner
  cannot delete, is registered for the drain and reported `requested_unconfirmed` instead of
  holding the entry `kept` forever. Edges with no evidence provenance (pre-GOO-952) touching the
  entry's parts lose their text and stay. Open part suggestions that drew on the entry are deleted;
  confirmed and dismissed ones lose its evidence and their model text. The parts it mentioned lose
  their triggers and beliefs, and a cleared description takes `embedding_1024` and its hash with
  it. A take parked by a processing withdrawal can be deleted; the reinstatement skips a take under
  a begun delete and a cancel re-drives it. `rename_person` takes the account lock before any row
  lock (it could deadlock with `delete_entry`); `reinstate_account_processing` and `rename_person`
  are rewritten in place.
- **Second review:** `merge_parts`, `undo_merge` and the claim's fold carry a description's
  provenance marker with the text they move (`app.description_provenance = 'inherit'`, each
  rewritten in place), so a description the model wrote from the entry is cleared, with its
  embedding, after a merge, an undo or a sign-in. Dismissed part suggestions that drew on the entry
  are deleted like open ones. A parked take whose delete has begun stays deletable after the
  withdrawal is reinstated: the reinstatement retires its queued messages, a worker claim of its
  job is skipped (`pipeline_jobs_refuse_claim_while_deleting`), and the three recovery sweeps skip
  `entries.deleting_at` instead of aborting their pass on its frozen status. A take submitted to the
  provider is no longer treated as parked. `delete_entry` clears text on every live edge its
  re-read checks.
- **Third review:** `begin_entry_delete` locks the entry's job row before reading its blocker, so a
  worker claim cannot commit a job into `running` between the blocker and the stamp. The recovery
  sweeps skip `entries.deleting_at` only in the statements that write an entry's status; their
  requeues release a job left `running` under a begun delete to `pending`, past the recovery cap,
  so the delete is not refused as in flight forever.
- **Fourth review:** `cancel_entry_delete` re-drives a parked transcription take only while its
  recording is still in `storage.objects`; when the app already removed it, the cancel fails the
  take with `audio_missing` (the manifest copy, held by `analysis-error-codes.test.mjs`) instead of
  sending it into the missing-object loop.
- **Fifth review:** a delete clears the prompts written from the parts it scrubs. Open part rename
  and disambiguate prompts naming one are deleted; settled ones, and settled ones keyed to the
  entry, stay as GOO-939 markers with neutral text and no `reason` or `suggestedName`. Settled
  enrich and gap_fill prompts get the neutral text and no payload, except the one the entry answered
  and role-category gap questions. A `post_enrichment` send under a begun delete stamps
  `entries.post_enrichment_held_at` (trigger on the queue table) and `cancel_entry_delete` sends it
  again. The cancel also fails a parked take with no recording key, and clears the failed take's
  `audio_path` so Retry cannot send it back to transcription. Every scrub names the sealed copies
  (GOO-1026) of what it clears, so none is left where the plaintext was already empty.
- **Sixth review:** a delete also clears `persons.valence` (and its sealed copy) on the persons the
  entry mentioned. A merge snapshot's edge that only the entry's evidence backed, with no verdict,
  is dropped from the snapshot, so `undo_merge` cannot restore it with no provenance. Inside the
  delete the re-read counts an open enrich or gap_fill prompt written since the scrub. The queue
  purge and re-read match a `{table: 'entries', id}` message (the `seal_backfill` shape). A
  cancelled delete of a failed, never-transcribed take whose recording is gone clears its
  `audio_path`, and `reanalyze_entry` sends an untranscribed take to transcription only while its
  recording is in Storage.
- **Seventh review:** an `entry_parts` link removed while its entry and part stay (analyze's
  crisis branch on a later generation, a re-run, a merge, a user unlink) is kept in
  `entry_part_unlinks`, and a delete scrubs those parts too. Inside the delete the re-read counts
  a settled prompt still holding a sealed copy of its text or payload.
- **Eighth review:** a removed-link pair outlives its part, and `merge_parts` and a claim's fold
  record it for the survivor, so a delete scrubs the survivor, the merge snapshot's copy and a
  part an undo brings back.
- **Ninth review:** a settled prompt another entry answered (`entries.prompt_id`) keeps its text
  through a delete, since analyze reads it as that entry's context (an enrich or gap_fill one keeps
  its payload too); a rename or disambiguate one loses its `reason` and `suggestedName`, and its
  key if it is keyed to the deleted entry. The prompt the deleted entry itself answered is cleared. The post-enrichment re-send
  comments and decision 032 record the one-extra-run window until PR 2's worker deploys.
- **`begin_entry_delete` has no client grant in PR 1** (review): revoked from `public`, `anon`,
  `authenticated` and `service_role`. Its `authenticated` grant ships in a migration of its own with
  PR 3, merged only after the PR 2 worker is deployed and verified. Cancel, delete and verify keep
  theirs; each acts only on a delete already begun. The GOO-856 matrix counts 34 GoodParts-only
  RPCs until then, and the tests that drive begin grant it inside their rolled-back transaction.
- Tests: `delete_entry_test.sql` (146 assertions, including one overload per GOO-1040 function), `delete_entry_review_test.sql` (47, one group per review finding), `delete_entry_review_2_test.sql` (26, the second review), `delete_entry_review_3_test.sql` (11, the third), `delete_entry_cancel_audio_test.sql` (20, the fourth and fifth), `delete_entry_review_4_test.sql` (9, the follow-ups), `delete_entry_prompts_test.sql` (26), `delete_entry_post_enrichment_test.sql` (12), `delete_entry_seal_guard_test.sql` (23), `delete_entry_review_5_test.sql` (29, the sixth), `delete_entry_review_6_test.sql` (16, the seventh), `delete_entry_review_7_test.sql` (17, the eighth), `delete_entry_review_8_test.sql` (16, the ninth), `claim_carries_resynthesis_test.sql`, plus the
  definer coverage, grant surface, connector liveness, claim, per-app delete, export, retention and
  service-role lists.

## 2026-10-09 — embed-query refuses a withdrawn account (GOO-1021)

- `embed-query` sends the caller's query to Bedrock, and its one caller is the ChatGPT connector.
  It now asks `active_processing_withdrawals(uid, 'goodparts')` first, on the caller's own JWT. An
  active withdrawal in either scope is refused with 403 `processing_withdrawn`. A read that fails,
  or answers something other than rows, is refused with 503 `withdrawal_check_unavailable`.
  Neither case calls Bedrock or records an `llm_calls` row. Edge function only: it ships when
  `embed-query` is next deployed.

## 2026-10-08 — Vendor erasure coverage and the deletion response template (GOO-902 part 1)

- New `backend/context/knowledge/vendor-erasure-coverage.md`: every vendor that can hold
  account-linked data, built from the code and configuration on `origin/main`, with what it holds,
  its retention and how it is erased (a drain kind, or a retention bound). Figures not read from
  our own configuration or code are marked unverified with their source.
- Verified: Supabase keeps 7 daily physical backups with PITR off, so the backup roll-off date for
  a deletion is the deletion date plus 8 days (7 backups plus one day of schedule drift).
- New `context/compliance/deletion-response-template.md`, user-facing, sent to App Compliance as an
  FYI. Part 2 (new `deletion_register` kinds if a vendor gains an erasure API; a roll-off column on
  `rights_requests`) needs migrations and waits.

## 2026-10-08 — The database refuses free text in analysis_error (GOO-1039 PR B, decision 031 item 4)

- Migration `*_analysis_error_codes_only.sql` (slot renumbered at push). It lands after PR A's
  worker (3604acac) was deployed, so every worker failure write already passes.
- **`private.analysis_error_copy(code)`** restates the manifest in SQL: the copy for each of the
  11 codes, NULL for anything else. IMMUTABLE, PARALLEL SAFE, `search_path = ''`, owned by
  postgres. `analysis-error-codes.test.mjs` (run unguarded by the required `ci` job) now also
  requires its newest definition to map exactly the manifest's codes to exactly its copy, so a
  manifest change without a migration restating the function fails CI. `sql-definitions.mjs`'s
  `newestFunctionBody` takes an optional schema for it.
- **Two CHECKs on `entries`**, added NOT VALID if absent, then validated:
  `entries_analysis_error_code_check` (the code is one of the 11, or null) and
  `entries_analysis_error_copy_check` (both null, or a code with exactly its copy). The pairing
  wraps the comparison in `coalesce(..., false)`: a CHECK passes on NULL, and without it a code
  written with no copy would slip through.
- **Grants.** A CHECK's function runs with the privileges of the role doing the write, and an
  UPDATE evaluates every CHECK. service_role holds INSERT and UPDATE on `entries`, so it keeps
  EXECUTE on `analysis_error_copy`; revoking it would make every service_role write to `entries`
  fail with 42501. anon and authenticated have no EXECUTE (they write only through SECURITY
  DEFINER RPCs). `private.analysis_error_legacy_code` has no grants at all.
- **Backfill.** `private.analysis_error_legacy_code(text, code)` keeps a manifest code, maps the
  legacy sentences (`audio missing`, `Pipeline failed repeatedly…`, the old
  `response truncated (finish_reason=length)` text, …) and maps any other error to `unknown`.
  Failed rows get the code and its copy; an error on a non-failed row is cleared. A second run
  touches 0 rows. It fires `entries_updated_at` and realtime. Production held 0 rows with either
  column set.
- **Writer audit.** Every writer sets both or nulls both: the worker's `failEntryAndJob` and
  `failTranscription`, and the three sweeps, set both. `submit_entry` and `submit_audio_entry`
  re-admit, `reanalyze_entry`, `parkWithdrawnMessage`, `completeTranscription` and
  `withholdCompletedTranscription` null both.
- **Changing a code's copy later** is a three-step rollout, recorded in the comment on
  `private.analysis_error_copy` and in the manifest's `why`. Postgres does not re-check existing
  rows when a CHECK's function is redefined, so a row holding the old copy would fail the pairing
  on its next UPDATE of any column, and the worker changes copy when deployed, not when the
  migration applies. (a) A migration first widens the pairing check (one ALTER, old or new copy),
  then restates the function, rewrites each changed code's rows and validates; (b) deploy the worker; (c) a follow-up migration rewrites stragglers and
  restores the strict CHECK. `analysis-error-codes.test.mjs` fails a migration that changes or
  drops a code's copy without an UPDATE of `entries` setting `analysis_error`.
- Tests: `analysis_error_codes_only_test.sql` covers the functions, grants, mapping, both
  constraints (each predicate pinned with `pg_get_constraintdef`), and refusals as postgres and as
  service_role, each naming the constraint that refuses it. It also drops the CHECKs inside its
  transaction, seeds legacy rows, runs the migration's two backfill UPDATEs (held verbatim to the
  migration by `analysis-error-codes.test.mjs`), checks the mapped pairs and that a second run
  changes 0 rows, then re-adds both CHECKs from their own definitions. pgTAP and worker
  integration fixtures that seeded free text, a code without its copy, or a code outside the
  manifest now seed valid pairs.

## 2026-10-08 — Expand: sealed siblings, blind indexes and the seal guard (GOO-1026, decision 031 step 5)

- **Storage.** Migration `…_encryption_expand.sql` adds 53 nullable `<col>_enc bytea` columns on 13
  tables (entries, entry_parts, entry_persons, parts, persons, insights, memory, forecasts, prompts,
  part_suggestions, part_relationships, part_visits, part_merge_history), one `key_version integer`
  per table, `name_bidx` on parts, persons and part_suggestions, and `alias_bidx bytea[]` on parts
  and persons with a GIN index each. jsonb and array columns are sealed whole (`payload_enc`,
  `evidence_enc`, `snapshot_enc`), so the vault codec's `${column}_enc` rule holds everywhere.
  `mood_score`, `predicted_mood`, `entry_parts.sentiment` and `persons.valence` (model-scored
  affect) are sealed too. Nothing writes them yet (step 6). `private.bidx_array_ok`, which the
  alias_bidx CHECKs call, is executable by anon, authenticated and service_role: a CHECK's
  function runs as the writing role, so without the grant every service_role write to parts or
  persons would fail with 42501.
- **CHECKs**, NOT VALID then validated: a sealed value is at least 31 bytes, format byte 1, with
  `key_version` present and equal to its header version; no upper bound and no fixed embedding
  length. `key_version` is 1..65535. Blind indexes and every alias element are 16 bytes
  (`private.bidx_array_ok`), and a blind index needs `key_version` (k_bidx is per version) unless it
  is an empty alias index, which holds no key material. Unique `(user_id, name_bidx)` on parts and `(user_id, name_bidx, kind)`
  on persons (persons are unique per kind today, so a person and a pet may share a name).
- **The seal guard**, `private.seal_guard()` as trigger `zz_seal_guard` (the last BEFORE trigger) on
  all 13 tables: a plaintext change nulls the sealed siblings the statement did not rewrite, a
  re-own nulls every sealed value, blind index and `key_version`, a `key_version` change that keeps
  a sealed value raises `seal_guard_partial_reseal`, and a row left with nothing sealed loses its
  `key_version`, on INSERT as on UPDATE, so an unsealed row never arrives versioned. An empty `alias_bidx` is the same bytes under every version, so it counts for
  neither of the last two. Status-only updates are untouched. No RPC changed signature: "both shapes" in
  step 5 is storage plus this guard.
- **`parts_preserve_user_corrections`** also puts back `description_enc` with a user's description,
  and `name_aliases_enc` and `alias_bidx` with the aliases, NULL included, outside the
  `app.part_corrections = 'rpc'` bypass. When the write changes `key_version` (a dual write after
  a rotation), those restored sealed values are set to NULL instead, so the write is not refused;
  the plaintext stays and the sealer reseals it under the bypass.
- **`entries_letter_shape`** accepts an addressed letter whose addressee is sealed only, and still
  refuses one with neither; an unaddressed letter carries neither.
- **`seal_backfill`** queue, same ACL as the others, with no producer until steps 6/8. Retention
  covers it through `pgmq.list_queues()`; the withdrawal readiness check does not wait for it.
- **`export_account_data`** drops every new key from every exported row and merge-snapshot object,
  so the export is unchanged. A merge snapshot that is not an object is exported as stored rather
  than failing the export. Body restated from `pg_get_functiondef`, so the app guard stays.
- **Step-14 constraint:** `claim_rekey` must reseal after `claim_anonymous_data` re-owns rows (the
  guard nulls sealed values on a re-own). Recorded in the migration header, decision 031 and the
  data map, which is now committed as `context/decisions/031-data-map.md` (amended for GOO-1023,
  GOO-1039 and the gaps found here).
- **Tests.** `encryption_expand_test.sql` (112): columns, every CHECK (the 53 `_enc` bodies pinned to one
  canonical text), the unique and GIN indexes, the guard's trigger arguments decoded and held to
  the storage set,
  guard rules A/B/C on entries, parts, persons, memory, prompts, part_merge_history and
  part_suggestions, an empty alias index across a reseal, the corrections trigger with the guard
  (including a write at a new key version), the queue (grants, retention, no producer in any
  function or trigger argument, nothing enqueued after writes to all 13 tables), the letter shape, and the export of all 13 tables. The export coverage guard now also
  fails on a sealed, blind-index or key_version column the export does not drop by name. Worker
  integration `seal-expand.integration.test.ts` writes `sealText` / `nameBlindIndex` output through
  the CHECKs and opens it back with the vault codec.

## 2026-10-08 — The access-token hook never changes amr, and a test says so (GOO-1042)

- The vault (GOO-1028) admits a token only when every `amr` method is `anonymous` or `oauth`;
  that keeps service-role-minted sessions (magiclink, otp, recovery) away from content. A hook
  that rewrote `amr` would defeat it silently.
- `session_apps_test.sql` section F runs every hook event in the suite (bound, unbound,
  asserted, connector, invalid) plus `amr` arrays with several, denied and odd methods, and
  requires `claims.amr` byte-identical, no claim but `app` changed and nothing outside
  `claims` changed. A hook that rewrites `amr` fails it.
- Comment-only migration `*_access_token_hook_keeps_amr.sql` restates the hook's function
  comment with the rule; a test pins it. No behaviour, grant or owner change.

## 2026-10-08 — The pgmq purges work on a mixed-case queue (GOO-1043)

- `purge_pgmq_for_user` (account deletion), `purge_pgmq_archives` (hourly retention) and
  `purge_pgmq_orphans` built a queue's table names as `'q_' || queue_name` and quoted them with
  `%I`, which keeps the case. pgmq lowercases them (`pgmq.format_table_name`), so a queue named
  with a capital letter made all three fail with 42P01. They now use `pgmq.format_table_name`.
  Every queue today is lowercase, so production never hit it.
- New migration `*_pgmq_purges_format_table_name.sql` restates the three from
  `pg_get_functiondef` with only the table-name expressions changed, and restates their revokes
  unchanged (the ACL stays the owner's). `pgmq_mixed_case_queue_test.sql` creates a mixed-case
  queue and runs all three against it.

## 2026-10-08 — The worker writes analysis error codes and fixed copy, never free text (GOO-1039 PR A, decision 031 item 4)

- `entries.analysis_error` is rendered word for word to the person who recorded the entry. The
  worker's `processEntry` catch wrote any exception's message there: storage, configuration and
  Postgres errors (which can echo a value). Every worker failure now writes a CODE to
  `analysis_error_code` and that code's fixed copy to `analysis_error`.
- **The manifest** is `backend/supabase/manifests/analysis-error-codes.json`, eleven codes with
  their copy: `transcription_timeout`, `transcription_retries_exhausted`,
  `pipeline_retries_exhausted`, `transcription_failed`, `transcription_delivery_exhausted`,
  `pipeline_delivery_exhausted`, `audio_missing`, `transcript_missing`, `analysis_truncated`,
  `analysis_failed` and `unknown` (backfill only). `scripts/generate-app-contracts.mjs` generates
  `backend/worker/src/analysis-error-codes.ts` (the worker's Docker context is `backend/worker`
  alone, so it cannot read the manifest at build time) and a byte-for-byte app copy,
  `apps/goodparts/src/services/analysis-error-codes.json`, which app code does not read yet.
  `--check` covers both.
- **Worker.** `failEntryAndJob` and `failTranscription` take `code: AnalysisErrorCode`, a union
  derived from the generated module, so free text or an unlisted code fails typecheck.
  `processEntry` picks the code by error class: `LlmTruncationError` gives `analysis_truncated`,
  anything else `analysis_failed`. It never matches the message. `LlmTruncationError` no longer
  carries a `userMessage`, because the copy lives in the manifest. A guard test fails if any
  other source writes `analysis_error`.
- **Copy changes users will see:** "audio missing" and "transcript missing" become sentences,
  "Pipeline failed repeatedly" becomes "Analysis failed repeatedly", and a raw exception becomes
  "Analysis failed. Please try again."
- **SQL.** No migration in this PR. `backend/scripts/analysis-error-codes.test.mjs` reads the latest
  definitions of `reconcile_stuck_transcriptions`, `recover_unsubmitted_transcriptions` and
  `reconcile_abandoned_pipeline_jobs` and requires the (code, sentence) pairs they write to match
  the manifest. It also checks that the manifest holds exactly the closed code set, which
  `--check` does not: `--check` only proves the copies match the manifest. The required `ci` job
  runs it unguarded ("Check analysis error codes"), not only optional Scripts, because auto-merge
  waits only for ci, deps and actionlint; the test fails if that step goes missing or gains a
  guard.
- **Order: deploy the worker before PR B lands.** PR B adds the CHECKs on both columns and the
  backfill. Migrations apply to prod on merge, so a CHECK that lands while the old worker is
  serving would make every worker failure write fail.
- `pipeline_jobs.error` still holds operator text (`err.message`, `assemblyai status: …`). It is
  out of scope here, and its content-free guarantee still rests on each throw site.

## 2026-10-08 — Vault read routes on the worker server, off by default (GOO-1028, decision 031 step 7)

- New `backend/worker/src/vault/`: `GET /vault/v1/entries`, `/entries/:id`, `/parts`, `/persons`,
  `/insights`, `/prompts`, `/visits` and `POST /vault/v1/export`. Not wired to any client; the app
  moves to them in step 13 (`vaultClient`: journalEntryFeed, journalLibrary, journalInsights,
  journalPrompts, visits and export). Responses are JSON with `Cache-Control: no-store` and no
  CORS headers. Lambda-ready: the handler takes `{method, url, headers, body, ip}` and returns
  `{status, headers, body}`; `vault/http.ts` is the node:http adapter.
- **Off by default.** Unless `VAULT_ENABLED` is exactly `true`, nothing vault-related is built (no
  JWKS fetch, no limiters) and every `/vault/*` path gets the worker's bare 404. When on, the boot
  fails naming any missing variable (never its value): `SUPABASE_URL`, `SUPABASE_ANON_KEY` (the
  public publishable key, sent only as PostgREST's `apikey`). With `VAULT_ENABLED` those are the only env
  vars. `index.ts` dispatches `/vault/` paths through `vaultRoute` before its 404.
- **Auth** (`jose` 6.2.12, pinned exactly, the edge functions' version): ES256 against
  `${SUPABASE_URL}/auth/v1/.well-known/jwks.json` is the only verification. The allowlist is
  hard-coded to `['ES256']`, never taken from the token header or config: HS256 tokens (including
  one signed with the public JWK), other algorithms whose key is in the set (RS256, ES384, PS256)
  and `alg: none` are all refused. **HS256 is not supported**, so the worker never holds the
  project's JWT signing secret. Supabase Auth has signed user tokens with an ES256 key since
  2026-06-21 (GOO-1022 audit), so the JWKS already serves it. Legacy HS256 tokens are refused
  whether or not the HS256 secret is revoked. Required: `iss` = `${SUPABASE_URL}/auth/v1`, `aud` `authenticated` (string or
  one-element array: GoTrue sends both), `role` `authenticated`, `exp` (30 s tolerance), `sub` a
  lowercase uuid, `session_id` a uuid. 401 `not_authenticated`, 403 `auth_method_not_allowed`,
  503 `auth_unavailable` when the JWKS cannot be fetched.
- **`amr` allowlist** (decision 031 item 6): every method must be `anonymous` or `oauth`; anything
  else, and a missing, empty or malformed `amr`, is 403. Verified in supabase/auth at
  `ce9a8eee`: `internal/models/factor.go` (the method strings), `internal/api/anonymous.go:47`
  (`anonymous`), `internal/api/token_oidc.go:346` (the id_token grant, sign-in and link alike,
  records `oauth`). Refresh keeps the original methods (`amr` is built from the session's
  `mfa_amr_claims`; refresh adds none). Confirmed on a local stack: anonymous and refreshed
  anonymous tokens pass, a password session and an admin `generate_link` magic-link session
  (`otp`) are refused.
- **No DB credential:** PostgREST calls carry the anon key and the caller's own bearer, so RLS
  authorises every row; each query also filters `user_id = sub`. Queries are fixed per route
  (table, select, filters, order); only the verified `sub`, a validated uuid, `limit` and a
  validated keyset cursor reach PostgREST. Select lists mirror the app's readers. 10 s timeout;
  PostgREST 401/403 -> 401, 5xx/timeout -> 503 `upstream_unavailable`, other errors -> 502
  `upstream_rejected`. A guard test fails if `src/vault` imports a SQL client or names the
  service-role key or `DATABASE_URL`.
- **Limits:** in-memory token buckets: per IP before auth (60 burst, 120/min), per `sub` after
  auth (30 burst, 60/min), `/export` 2/hour per `sub`; 429 `rate_limited` with `Retry-After`. At
  most 10,000 keys per bucket set (LRU) plus a minute sweep. Lists take `limit` (default 50, max
  100) and an opaque `cursor`; bodies are capped at 16 KB (413) and must be `{}` JSON. `/visits`
  goes through `list_visits` (part_visits has no table grant), so it takes `part_id` and `kind`
  and has no cursor.
- **Codec port:** content columns go through `FieldCodec.openField`. Production uses
  `plaintextCodec` until the `_enc` columns exist (step 5). `createSealedCodec` (GOO-1025 Keyring
  plus `openText`, preferring `<column>_enc`) runs only in tests: another user's or another
  column's ciphertext is 500 `decrypt_failed`, a shredded user 410 `gone`. `/export` returns the
  RPC's document unchanged; once columns are sealed it has to be rebuilt in the vault.
- Logs carry an event name and at most the uid and a code; never a token, key, row or content.

## 2026-10-08 — Edge functions take their evidence in the request (GOO-1033, decision 031 step 12)

- `recall-answer` and `suggest-part-names` accept the evidence TEXT in the request body, so once
  content columns are encrypted (later steps of decision 031) neither needs content from the
  database. The app adopts these shapes in step 13. Recall stays device-selected, and
  `recall-contract.json` is unchanged.
- **Both shapes until GOO-1036.** Shipped OTA bundles send today's ids-only bodies, so each
  function still accepts the legacy body and reads its tables exactly as before. Every legacy
  read carries a `// GOO-1036: remove` comment.
- **`recall-answer` inline body**, selected when the body has a `withheldNames` key:
  `{ question: string, evidence: InlineItem[], withheldNames: string[] }`, where an `InlineItem`
  is one of
  - `{ id, kind: 'entry', summary: string, themes?: string[], provenance: string }`
  - `{ id, kind: 'part', name: string, roleCategory?: string | null, summary?: string }`
  - `{ id, kind: 'person' | 'situation', name: string }`

  Ids are lowercase UUIDs, unique, 1..`maxEvidence` items with at least `minEntryEvidence`
  entries, as today. Caps (in `contract.ts`, not the manifest): summary <= 2000 characters,
  name <= 200, themes <= 12 items of <= 80 each, withheldNames <= 100 items of <= 200 each. A
  breach, wrong type or missing field is the existing HTTP 200 `{ reason: 'invalid_input' }`.
  The server applies `verifyEvidence`'s rules to inline items: an entry whose provenance fails
  `isRecallProvenance` or whose summary is empty is dropped; an EXILE part is dropped and its
  name withheld. Too few surviving entries is `thin`. The inline path reads no content table.
- **`suggest-part-names` inline body**, selected when the body has a `part` key:
  `{ partId: string, limit?: number, part: { name: string, roleCategory?: string | null,
  description?: string | null }, quotes: string[] }`. Caps: name <= 200 characters (and not
  blank), description <= 2000, roleCategory <= 40, at most 5 quotes (`QUOTES_PER_PART`) of
  <= 1000 characters each after trimming; empty quotes are dropped. A breach is 400
  `{ error: 'invalid_body' }`. `partId` is still required but not looked up, and the inline path
  reads neither `parts` nor `entry_parts`. roleCategory is free text and is not checked against
  the role list, so the prompt builder neutralises its double quotes and newlines the way it
  already did for the name, description and quotes. The insufficient rule, auth, app scope, the
  Bedrock call, llm_calls recording and errors are unchanged. Tests now also pin the legacy
  path's error replies (404 `part_not_found`, 500 `lookup_failed`), which had no test before.
- Tests assert each inline path makes zero content-table reads. No deploy.

## 2026-10-08 — The 1536 embedding objects are dropped (GOO-1023, GOO-874 step 7, decision 031 step 2)

- New migration `*_embedding_1536_contract.sql`, from the GOO-874 contract draft. Irreversible.
  Its guard refuses to run while any row has a 1536 vector and no 1024 one; production had 0
  pending everywhere (1536 vectors on 78 entries, 22 corpus rows, 14 parts, 13 persons, all also
  at 1024). It drops `search_entries(halfvec, integer)` and the six 1536 columns (`entries`,
  `parts_knowledge_base`, `parts` and `persons`, with the two hash columns), which takes
  `entries_embedding_idx` and `parts_kb_embedding_idx` with them. Every `_1024` object,
  `entries.embedded_at` and `export_account_data`'s dropped-key list are unchanged.
- **Snapshot scrub.** The same migration removes `embedding` and `embedding_hash` from both sides
  of every `part_merge_history.snapshot`, which held whole pre-drop part rows and so still carried
  1536 vectors. Undo-merge still works on a scrubbed snapshot.
- **Worker: the 1024 backfill is deleted** (`src/reembed.ts`, `scripts/reembed-1024.ts`,
  `src/reembed-disclosure.ts` and their unit and integration tests). It read the 1536 columns as its
  pending set. `embedding-width.test.ts` no longer exempts any file from the legacy-column scan.
  `backend-worker.yml` drops the `subprocessors.json` path filter, which only the disclosure test
  needed, and `workflow-detect-coverage.test.mjs` drops its pin.
- `embed-query-width.test.mjs` treats `drop function [if exists] public.<rpc>(` as ending that
  RPC's declared width, so it now fails if the web route maps a width to a dropped RPC. The
  draft's precondition 3 had claimed it already did.
- pgTAP: `search_entries_test.sql` is deleted; the expand and entity-cache tests assert the 1024
  objects absolutely and the 1536 objects' absence.
- Docs: `CLAUDE.md`, `README.md`, decision 008 (dated amendment) and the GOO-874 runbook (step 7
  done) describe one width.

## 2026-10-08 — Content-key review fixes (GOO-1024)

- **Break-glass alarm state.** `BreakGlassAssumedAlarm` now runs in
  `ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS`. `sts:AssumeRole` is a read-only management
  event, so under plain `ENABLED` the rule never matched and assuming the break-glass role raised
  no alert. `deploy.test.mjs` pins the state for both read-event rules, and plain `ENABLED` for
  the two tamper rules, which watch write events.
- **HostRole bound to the host.** The key policy's `HostRoleWrapsUserDeks` now also requires
  `aws:Ec2InstanceSourceVpc` = the stack VPC, `aws:Ec2InstanceSourcePrivateIPv4` = `Host`'s
  private IP and `aws:SourceIp` = `WorkerIp`. Before, the statement conditioned only on the
  encryption context and `ForeignKeyUseAlarm` only on the session issuer. So HostRole credentials
  taken from IMDS and used elsewhere, or an administrator who edited HostRole's trust policy to
  assume it directly, could decrypt with no alarm. `content-key-policy.json` also requires the
  `aws:Ec2InstanceSourceVpc` key to be present. A new `HostRoleTamperAlarm` fires on trust,
  inline/managed policy, permissions-boundary and instance-profile changes to `HostRole`. Tests
  pin all of it; `cfn-lint` passes.
- **The deployer can decrypt, accepted.** The deployment role pushes the image `HostRole` runs
  and may send `AWS-RunShellScript` to the host, so its keys can unwrap every DEK as `HostRole`
  with no alarm. Decision 031 gains an amendment and a "Not covered" line saying so, and the
  README tells the operator to treat the deployer's keys as worker-compromise material. A
  release-only SSM document was not adopted: it closes the shell path but not the image path,
  which needs a signer other than the deployer.

## 2026-10-08 — KMS content key and user-key table (GOO-1024, decision 031 step 3)

- `worker/aws/infrastructure.yaml` adds the customer-managed key `alias/goodparts-content`
  (symmetric, us-east-1, yearly rotation, retained). Its key policy:
  - lets administrators manage the key without any crypto action;
  - lets only `HostRole` call `Decrypt` and `GenerateDataKey`, and only under the encryption
    context `app=goodparts`, `purpose=user-dek` plus a `user_id`;
  - lets the admin-created `GoodPartsContentBreakGlass` role decrypt with MFA;
  - explicitly denies crypto to every other principal, and `CreateGrant` to all.
- It adds the DynamoDB table `goodparts-user-keys` (PK `user_id`, on demand, deletion
  protection, 7-day PITR, AWS-owned SSE, retained), the `SecurityAlerts` topic, and four
  EventBridge alarms: foreign key use, key tampering, table tampering and break-glass assume.
- `HostRole` gains the admin-owned managed policy `GoodPartsContentKey`
  (`content-key-policy.json`), in the same pattern as the existing three. The break-glass role's
  trust and policy are checked in beside it.
- `deploy.test.mjs` pins the key policy, the table, the IAM policies and the alarms.
- `worker/aws/README.md` documents the administrator order: break-glass role, then policy,
  then `deploy-config.sh --dry-run --admin`, then `--admin`, then the SNS subscription. Nothing
  was deployed.
- **Deviations from 031:**
  - **PutItem condition:** IAM has no condition key for a DynamoDB `ConditionExpression`, so
    "PutItem only `attribute_not_exists`" falls to the keyring (step 4), not IAM.
  - **Per-`sub` decrypt-volume alarm:** this needs vault metrics and moves to step 7.
  - **Trail prerequisite:** the alarms fire only if an account trail logs KMS read events.
    The README lists this as a prerequisite; this change could not verify it read-only.

## 2026-10-08 — Key-table reads are strongly consistent; tombstone permanence is the code's (GOO-1025 review)

- The `UserKeyStore` contract now requires `get`, including the keyring's re-read after
  `createIfAbsent`, to use `ConsistentRead: true`. An eventually consistent read just after
  `markDeleted` could return the pre-tombstone record and its wraps.
- Decision 031, the AWS README and `ports.ts` now say what the IAM Deny does not cover: it only
  prevents removing the item. IAM cannot require a condition on `PutItem` or `UpdateItem`, so
  the code keeps the tombstone permanent: the create stays conditional on
  `attribute_not_exists`, no write overwrites a tombstone, and every other `UpdateItem`
  conditions on `status <> 'deleted'`.
- `markDeleted` is described the same way everywhere: an `UpdateItem` that sets
  `status=deleted` and REMOVEs every wrapped-DEK attribute. Documentation only; no code change.

## 2026-10-08 — Tombstones cannot be deleted; a forget rejects loads in flight (GOO-1025 review)

- `GoodPartsContentKey` no longer grants `HostRole` `dynamodb:DeleteItem` on `goodparts-user-keys`,
  and explicitly denies `DeleteItem`, `BatchWriteItem` and `PartiQLDelete` there. Shredding
  writes the tombstone with `UpdateItem`. Decision 031 and the AWS README say so; an existing
  policy needs `aws iam create-policy-version --set-as-default`.
- `Keyring` keeps a per-user load generation that `forget`, `shred` and `clear` bump. A load whose
  user was forgotten while it ran zeroes what it unwrapped and rejects with the new
  `KeysForgottenError`, as does every caller sharing it; previously it still resolved with a
  live `KeySet` after a shred. Other users' loads are untouched, and a load started after the
  forget does not join the doomed one. 134 tests in `src/crypto/`, still 100% covered.

## 2026-10-08 — Crypto-shredding keeps a permanent tombstone (GOO-1025 review)

- The `UserKeyStore` port read a missing item as "new user", so if account deletion removed the
  key item, any late `currentKeys` call (a pipeline still running, a backfill or claim job) would
  create a fresh version-1 DEK for the deleted id and leave data sealed under it readable.
- The port contract now requires a tombstone: new `markDeleted(userId)` is an `UpdateItem` that
  sets `status=deleted` and REMOVEs every wrapped-DEK attribute, nothing removes it, `get` returns null only for an id
  never written, and the conditional create fails on a tombstone. It works for a user who never
  had a key, so one can never be created later.
- New `Keyring.shred(userId)` writes the tombstone and forgets the user's cached keys. A deletion
  that lands between the keyring's null read and its create wins: the create is refused, the
  generated DEK is zeroed, and the call throws `KeyShreddedError`.
- Decision 031's shredding bullet is amended to say the key item becomes a tombstone rather than
  being deleted. Four new keyring tests (126 in `src/crypto/`, still 100% covered).

## 2026-10-08 — Crypto library for application-level encryption (GOO-1025)

- Step 4 of decision 031. New `worker/src/crypto/`, `node:crypto` only, with no AWS SDK added
  and nothing calling it yet:
  - `Keyring`: per-user DEKs through two ports, `KmsPort` (GenerateDataKey/Decrypt with context
    `{app, purpose: "user-dek", user_id}`) and `UserKeyStore` (the DynamoDB table; create is
    conditional). The concrete AWS adapters come with the first caller. Sub-keys are cached in an
    LRU (500 entries, 10 minutes) and zeroed on eviction, `forget` or `clear`. The DEK is zeroed
    once its sub-keys are derived. Concurrent misses share one KMS call. A `deleted` record is
    refused (crypto-shredding), and a load in flight across `forget` is not cached.
  - Sub-keys `k_enc`, `k_bidx` and `k_hash` come from HKDF-SHA256 with an empty salt and info
    `goodparts|<label>|<user_id>|v<n>`.
  - `seal`/`open`: AES-256-GCM, `0x01 | key_version u16 BE | nonce[12] | ct | tag[16]`, AAD
    `goodparts|<table>.<column>|<user_id>|v<n>`. The user comes from the KeySet. Every failure
    is a `FieldOpenError` with a coarse reason (`truncated`, `unknown_format`,
    `key_version_mismatch`, `auth_failed`).
  - A KeySet zeroed by eviction throws on use instead of sealing under zeros.
  - `blindIndex`: HMAC-SHA256(k_bidx) truncated to 16 bytes, over
    `goodparts|bidx|<table>.<column>|<value>`. `nameBlindIndex` canonicalises first.
    `contentHash`: HMAC-SHA256(k_hash) hex, for `embedding*_hash`.
  - `canonicalizeName`: a byte-for-byte port of `public.canonicalize_part_name`. Postgres'
    `\s` differs from JavaScript's (U+001C..U+001F and U+0085 in, U+FEFF out), and only
    U+0130 and U+212A lower to ASCII, so both sets are spelled out. `util.canonicalize`, which
    the worker uses today, disagrees with the SQL on those characters and past 10 nested
    suffixes; a unit test pins exactly those divergences.
- Tests: 122 unit tests at 100% statement, branch, function and line coverage of
  `src/crypto/`. They cover frozen vectors (HKDF checked against a hand-written RFC 5869, a
  pinned field, blind index and hash), every flipped bit, wrong table, column, user, DEK and
  version, every truncation length, and unknown formats.
- 39 golden vectors in `__tests__/crypto/canonicalize-vectors.json`, taken from Postgres.
  `canonicalize-parity.integration.test.ts` checks them against the live function, and checks
  every code point's `\s`, case-fold and `lower()` behaviour and 2,000 random names. It is
  read-only and skips when no database answers.

## 2026-10-08 — Decision 031: application-level envelope encryption with AWS KMS (GOO-1012)

- `context/decisions/031-application-level-encryption-kms.md` records the design spike and Nick's
  acceptance:
  - per-user AES-256 data keys wrapped by one KMS key, stored only in DynamoDB;
  - a vault on the worker's HTTPS server;
  - every content column encrypted, embeddings included (worker-side vector search);
  - HMAC blind indexes for names;
  - crypto-shredding on deletion.

  The 17-step implementation plan is filed as children of GOO-1012. Docs only.

## 2026-10-08 — Collection disclosure 2026-10-08.2: store and analyse, not only transcribe (GOO-918)

- New migration `*_collection_disclosure_2026_10_08_2.sql` seeds `('collection', 'goodparts',
  '2026-10-08.2')` with sha256 `eab0d5c5…b36480` of the app's `CLOUD_DISCLOSURE_TEXT` and
  `published_at` 2026-10-08 18:42:57+00, when Nick's signed decision was recorded on GOO-918. It
  retires 2026-10-08 for new grants (`greatest(now(), published_at)`). One idempotent insert and
  one idempotent update, as 20261008000010 did for 2026-10-07. `manifests/consent-disclosures.json`
  has the same row, and so does the app copy generated from it. The manifest records no
  retirement; only the migration does.
- The title is now "Store and analyse your journal in the cloud?". Summary and full text are
  unchanged byte for byte; the title alone moves the hash. Strict re-consent (decision 023): live
  2026-10-08 grants stay live as evidence and stay verifiable.
- `grant_consent` is unchanged. At the retired version it raises `consent_disclosure_retired`
  (22023) and records nothing, for a new client key and for a resend of a grant already recorded,
  because the retirement check runs before the idempotent lookup. The app classifies that as
  `rejected` (kept on the device, reported once, never blocks processing).
- Consent versions are opaque: grant_consent, my_consents, the app and goodparts-web compare them
  only for equality, so `.2` orders nothing. `scripts/consent-disclosures.test.mjs` now matches a
  manifest version literally (its `.` was a regex wildcard).
- New `tests/consents_cloud_disclosure_v4_test.sql` (12 checks) pins the row, the retirement and
  both refusals at 2026-10-08. The v3 test replays 2026-10-08's live window in its transaction;
  `consents_test`, `consents_analytics_test` and `revoke_connector_sharing_test` grant 2026-10-08.2.

## 2026-10-08 — BecomingOne sessions bind to app=becomingone (BOI-24)

- bind-session now accepts `app=becomingone`, the same way it accepts Shanks (GOO-1009): an
  asserted bind for an anonymous session, an Apple id_token whose aud is BecomingOne's bundle id
  `com.feelingmindful.becomingone`, or a Google id_token under the shared web client aud whose
  azp is BecomingOne's iOS client (`…jivjkmb1secj53cf1rkeuvnarce0nbig`, from
  `apps/becomingone/GoogleService-Info.plist`). Refusal holds every way: no app's token binds
  another app's session (`app_mismatch`).
- BecomingOne's `google-services.json` lists no Android oauth client, so a BecomingOne Android
  Google token is still refused (`token_wrong_azp`) until its client id is added to
  `GOOGLE_AZP_APPS`. The `…i35bukia4je0e2ab6chsbki9lj99lool` client in that file is Simple
  Rituals' iOS client and stays refused; the old test fixture had it as BecomingOne's.
- The Google azp lookup now reads own keys only, so an azp such as `constructor` cannot reach the
  map's prototype.
- No migration: the `session_apps` CHECK, `bind_session_app` and the access-token hook already
  list `becomingone`, and GOO-854's `reflections_app_scope` and `meditation_sessions_app_scope`
  already admit it. New `tests/session_apps_becomingone_test.sql` (31 checks) pins that end to
  end, including RLS under the hook's own claims.
- Production's Apple provider does not list `com.feelingmindful.becomingone` yet, so GoTrue
  refuses a BecomingOne Apple id_token before bind-session sees it. That is an owner step; the
  drift manifest's reason now says so. The function is deployed by hand after merge.

## 2026-10-08 — Edge function `apple-revoke` (GOO-837)

- New edge function `supabase/functions/apple-revoke/` ports the Firebase
  `simpleRitualsAppleRevoke` to Supabase. It takes `{client_id, authorization_code}` and a Bearer
  access token. It signs a five-minute ES256 client secret with that client's own `.p8` key (ADR
  021 D14d), redeems the code at Apple, and revokes the refresh token, or the access token when
  there is no refresh token. It answers 204.
- Order of checks: method, bearer, body, client registry, Supabase env, then `auth.getUser`. GoTrue
  refusing the JWT is 401. GoTrue unreachable, 5xx, 408, 429 or non-JSON is 503, classified as in
  bind-session. Next come the caller's `apple` identity (403 `apple_identity_required`) and the JWT's
  `app` claim (403 `app_mismatch` when present and different; absent continues until GOO-857).
  Then the secrets: a missing one is 503 `apple_revoke_not_configured` before any request to Apple,
  and so is a key that will not import.
- Identity gate: the `id_token` Apple returns must carry the caller's Apple `sub` and `aud` =
  `client_id`. Otherwise it is 403 `apple_account_mismatch` and nothing is revoked. Exchange
  failures are 502 `apple_exchange_failed`, revoke failures 502 `apple_revoke_failed`, and both
  Apple calls time out at 10 s. Every answer is `Cache-Control: no-store`.
- The registry holds GoodParts only (`com.feelingmindful.goodparts`, secrets
  `APPLE_REVOKE_GOODPARTS_KEY_ID` and `APPLE_REVOKE_GOODPARTS_PRIVATE_KEY`, plus the shared
  `APPLE_REVOKE_TEAM_ID`). Other apps join with their own tickets. Logs carry a code, the uid and
  missing secret names, never a code, token, secret, key or JWT; a test captures console output
  across every path to hold this.
- Not deployed and no secrets set. The owner sets the three secrets and runs
  `supabase functions deploy apple-revoke` after merge. The function is a new
  `@supabase/supabase-js` pin home (24 in all), and its `deno.lock` passes `--frozen`.

## 2026-10-08 — Ledger kind `analytics` and its signed disclosure (GOO-969)

- New migration `*_analytics_consent.sql` widens `consent_disclosures_kind_check` and
  `consents_kind_check` to admit `analytics`. Each check is dropped, re-added NOT VALID and
  validated in a separate statement. The migration seeds `('analytics', 'goodparts',
  '2026-10-08')` with sha256 `a81beed8…2da39` of the app's `ANALYTICS_DISCLOSURE_TEXT` and
  `published_at` 2026-10-08 07:54:28+00, the time Nick signed the text. `manifests/consent-disclosures.json`
  has the same row, and so does the app copy generated from it.
- `grant_consent` now accepts `analytics`. The grant is refused while a processing withdrawal of
  either scope is active for that app. It is also refused when a withdrawal of either scope is
  newer than the grant, even if that withdrawal was later reinstated. `revoke_consent('analytics', app)` marks the row
  revoked by `account_holder` and files no processing withdrawal. `stamp_consents_on_withdrawal`
  revokes the app's live analytics rows on a withdrawal of either scope. The claim branch of
  `retain_consents_on_user_delete` does the same for a carried analytics row. Both client RPCs
  are restated from their live definitions with GOO-856's guards unchanged, and owner, definer,
  `search_path` and ACL are unchanged.
- `grant_consent` refuses an analytics grant as `analytics_grant_superseded` when its
  `granted_at` is not strictly later than the account holder's latest analytics off in that app:
  a revoked own or carried row, or the new `profiles.analytics_revoked_at` marker
  (`{app: timestamptz}`), which every off writes even when nothing was live to stamp.
- New `revoke_analytics_consent(p_app, p_client_key)` (SECURITY DEFINER, GOO-856 guards,
  EXECUTE for `authenticated`) is the one analytics off: it stamps the caller's live analytics
  rows, own and carried, writes the marker, and answers `{at, previous_at, stamped_ids}`. The
  answer is kept per app in the new `profiles.analytics_revoke_receipt` column, and a resend
  under the latest off's client key replays it without stamping again.
  `revoke_consent('analytics', app)` delegates to it with no key. Its instant is taken under the
  account lock (`clock_timestamp()`, strictly after the marker it replaces) and the marker write
  keeps the later value, so two racing offs never move the marker back or answer
  `previous_at > at`. Decision 023 carries the amendment, with the GOO-1015 residual window.
- `tests/consents_analytics_test.sql` (83 checks) covers the widened checks, the seed row,
  grants and revokes as an authenticated user, refusal under each withdrawal scope and after a
  reinstate, another app's withdrawal, claims with and without a destination withdrawal, and
  live and disconnected connector tokens, the superseded-grant rule, `revoke_analytics_consent`'s
  answer and replay, and an off that takes the lock second.

## 2026-10-08 — Stable insight identity: carry forward, never replace (GOO-1007, GOO-1004 PR 3)

- `worker/src/stages/insight-gate.ts` adds `INSIGHT_LIFECYCLE` (maxActive 5, staleDays 60,
  minJaccard 0.5) and the pure `matchCarryForward`. A passing insight matches an active one when
  their normalized titles are equal (NFKC, lower-case, punctuation and symbols to spaces,
  whitespace collapsed; a title that normalizes to nothing never matches) or their entry-id
  Jaccard is at least 0.5. Matching is one to one, greedy over pairs ranked by Jaccard, then an
  equal title, then the oldest active row, then the lowest id, then the earliest passing insight.
- `writeInsightTransaction` (`stages/insight-write.ts`) no longer deletes the user's insights.
  Under the advisory lock and after the GOO-1006 cadence stamp it re-checks the active set
  against the full gate (as keep-on-fail did), then, when at least one insight passed: matched
  rows are updated in place (id, created_at, is_read kept; title, body, detail, style, priority
  refreshed; insight_entries replaced insert-first so migration A's delete trigger never sees a
  row below the floor; insight_parts replaced); unmatched passing insights are inserted; an
  unmatched active row is expired when stale (not carried forward for 60 days AND newest cited
  evidence more than 60 UTC days old); and the set is capped at 5 by expiring unmatched rows
  least recently carried forward first, then oldest newest evidence, lowest priority, id. When
  nothing passed, #904's keep-on-fail holds: no staleness, no cap; only title duplicates are
  expired (below), so `key_insights` never names a title twice. `key_insights` names
  the active set the transaction commits. `stages/insight-carry-forward.ts` applies the plan.
- The active set never names one title twice (normalized; a title that normalizes to nothing
  compares raw). A passing insight repeating an earlier passing title is skipped; an unmatched
  row whose title a refreshed or inserted insight now carries (it matched another row on higher
  overlap) is expired as `duplicate`; of unmatched rows sharing a title, the most recently carried
  forward stays. Duplicates are expired before the cap is counted. A run where nothing passed
  applies the same rule to the re-checked set (`duplicateTitleRows`), because rows written before
  GOO-1007 can share a title; those expiries are dated `now()` and always leave one row per title
  active, so they cannot fire the insights_expired override either.
- Migration `20261008000120` adds nullable `insights.carried_forward_at`, stamped on insert and
  refresh; a null reads as `created_at`. No backfill. The carry-forward's staleness and cap
  expiries are dated `now()`, after the stats read GOO-1006 stamps as `synthesized_at`; the
  insights_expired override still cannot fire on them, because it needs 0 active insights and a
  plan runs only when an insight passed and always leaves it active. The re-check's own expiries
  keep GOO-1006's dating (the stats read when this run's stamp landed, else `now()`, never before
  `created_at`).
- GOO-1010's citation resolution applies to every stored insight, refreshed or inserted: the
  stage tokenizes body and detail per insight (`toInsightWrite`, with `citedDays`) before the
  plan is applied, so a `(YYYY-MM-DD)` citation resolves only against the passing insight's own
  verified evidence, never the refreshed row's old evidence.
- A kept row (active, unmatched, not stale, under the cap) is not rewritten. It keeps whatever
  prose was stored, including pre-GOO-1010 bare tokens and GOO-1005-era `(YYYY-MM-DD)` date
  citations, until a later run refreshes it or staleness or the cap expires it. A kept row's
  `carried_forward_at` and evidence do not change, so on a run where some insight passes it
  expires as stale about 60 days after the later of its last write and its newest cited day. On
  a run where nothing passes (keep-on-fail) no staleness or cap applies, so the stored prose
  persists for as long as runs keep passing nothing. This supersedes GOO-1010's "until the next
  run replaces them": runs no longer replace the set. No one-time rewrite is done.
- A part rename or merge cannot expire a row between the re-check and the commit whose
  `key_insights` names it: the account lock serializes them. The write transaction takes
  `lock_account_for_write(uid)` in its entry fence and holds it to commit, and every path that
  renames or deletes a part (`rename_part`, `merge_parts`, `undo_merge`, `claim_anonymous_data`,
  `delete_app_data`, `delete_account`) takes it before the parts triggers reach
  `expire_insights_naming`. No row lock is taken and `expire_insights_naming` is unchanged.
  `insight-revalidation.integration.test.ts` shows a real `rename_part` waiting on the fence.

## 2026-10-08 — Insight citations: ordinals only, parentheses kept, date safety net (GOO-1010)

- The synthesize prompt (and its eval mirror, `evals/synthesize.prompt.js`) asks for inline
  citations only as `(entry N)` from the numbered list, at the end of the clause they support,
  combined as `(entry 2; entry 5)`. A citation is never a date or a title. Dates in prose are
  still allowed, never in parentheses.
- `tokenizeEntryRefs` keeps the parentheses: `(entry 3)` becomes `([entry:<uuid>])`, so the
  app's label closes the clause instead of landing mid-sentence. A group stays in one
  parenthesis, parts joined by `; ` and deduped. A prose citation ("In entry 2, …") stays a bare
  token. Out-of-range ordinals are left as written, as before. The app renders a token as its
  label and must not add parentheses of its own.
- Safety net for the `(2026-10-08)` citations the model has written since GOO-1005: a date
  resolves to a token only when exactly one of the insight's gate-verified evidence entries falls
  on that UTC day (the gate's `coalesce(occurred_at, created_at)` key, from the `citedDays` map the
  gate already loads; no new query). An ambiguous or unmatched date is dropped with its
  parenthesis, leaving no double space or space before punctuation.
- Worker only; no migration. Insights already stored keep their bare tokens until the next run
  replaces them.

## 2026-10-08 — Synthesize insights on a cadence, not every upload (GOO-1006, GOO-1004 PR 2)

- `worker/src/stages/insight-gate.ts` adds `SYNTHESIS_CADENCE` (separate from `INSIGHT_GATE`,
  which the eval mirrors) and the pure `isEligible`, `isSynthesisDue` and `cadenceDecision`, with
  `now` injected. Eligible: at least 6 enriched takes on 3 UTC days spanning 7 days. Due: at
  least 1 new take, and then either `synthesized_at` is null, or there are 0 active insights and
  one expired after the last run (both conditions; "0 active" alone is not an override), or at
  least 24h have passed and there are at least max(3, ceil(5% of N)) new takes or at least 7
  days have passed.
- New takes = the larger of N − `synthesized_take_count` (clamped at 0) and the enriched takes
  created after `synthesized_at`. The first alone misses new takes after a deletion: deleting a
  cited take expires its insight and lowers N, so the next upload counted 0 new and the 0-active
  override and the 7-day path waited one more upload per deleted take. The second alone misses a
  take uploaded before a run and enriched after it, since entries have no `enriched_at`.
- Two due runs for one user can commit out of order. `synthesized_at` and
  `synthesized_take_count` are one pair: when the stored `synthesized_at` is later than this run's
  stats read (the database `now()` in that query, before `chat()`), the stored pair is kept whole;
  otherwise this run's (read instant, N) replaces it, downwards too. Mixing them is wrong: A reads
  N=10, a deletion and an upload make B read N=8, B commits, A commits last; A's timestamp with
  max(10, 8) hid every take uploaded between the two reads (review of PR #909).
- `synthesized_at` is the run's stats-read instant, not the write's `now()`, so it belongs to the
  same moment as the N beside it. Stamped at write time, a take uploaded during the model call
  was after the read but before the stamp: a deletion in the same window cancelled the N
  difference and the upload stayed hidden until another take came. When this run's stamp lands,
  the keep-on-fail re-validation dates its expiries at that same instant, so a run's own expiry is
  never "after the last run" and does not fire the immediate override on the next upload. When a
  newer run's pair was kept, its expiries are dated `now()` instead (`stampSynthesisRun` returns
  whether it wrote): backdated to this run's earlier read, an expiry of an insight the newer run
  wrote would predate both the stored `synthesized_at` and the insight's `created_at`, and the
  emptied set would never fire the override. No expiry is ever dated before the insight's
  `created_at` (`greatest(..., created_at)` in `revalidateActiveInsights`). The read instant
  travels as microsecond ISO text and is bound `::text::timestamptz`: as a JS `Date` (or a
  timestamptz-typed parameter, which postgres.js serialises through one) it lost its
  microseconds, and the comparisons with `created_at` and the stored stamp went wrong inside
  the read's own millisecond.
- The immediate override is expiry-only: it fires when there are 0 active insights AND an
  insight expired after the last run (plus the null-`synthesized_at` first run). 0 active insights
  with no expiry since the last run is not immediately due and follows the 24h / new-takes / 7-day
  cadence. "0 active" alone would fire on every upload for an account whose insights never pass
  the gate, because a 0-pass run stores nothing but still stamps `synthesized_at`.
- `synthesizeMemoryStage` reads one stats row first (`stages/synthesis-stats.ts`). Every run logs
  one JSON line, `"event":"insight_cadence","stage":"synthesize_memory"`, with `outcome`
  (`skipped_ineligible` / `skipped_cadence`, or `ran`), `reason` (`cold_start`, `no_new_takes`,
  `too_soon`, `too_few_new_takes`; `first_run`, `insights_expired`, `new_takes`, `stale`), counts,
  and `userHash`, the first 12 hex of sha256 of the user id, never the id or any text. A skip logs
  it and returns before any other query and before `chat()`; a run logs `ran` just before
  `chat()`, after the prompt (parts roster included, which fails closed) is built, so nothing that
  can throw sits between a `ran` line and the model call. A `worker_job_runs` row is per queue message and has no column for a stage outcome,
  so the outcome goes to the log, as GOO-1005's `insight_gate` line does. Load is countable from
  `llm_calls` where stage = `synthesizing`, but not row for row: a run writes one row per response,
  so retries and truncation bumps add rows, and a call with no response adds none. Compare the
  `ran` lines with the distinct `entry_id` values in those rows, not with raw row counts.
- A run that reaches `chat()` writes `synthesized_at` = its read instant and the N it read, unless
  a run that read later already committed, in which case that run's pair is kept (see above). The stamp lives
  in `insight-write.ts`'s `writeInsightTransaction` (`stampSynthesisRun`), right after the fence
  and the per-user lock and before the keep-on-fail re-validation, so it commits with whatever
  the reply writes on every non-crisis reply: a passing, 0-pass, empty or malformed one. It
  touches only the two cadence columns; a user with no memory row gets a row with the table's
  defaults, or every later upload would find the account due again. Exceptions: a crisis entry writes nothing at all (unchanged), and an entry deleted
  during the call writes nothing (GOO-835). A crisis entry on a not-due account now makes no model
  call; its reply was discarded anyway, so safety behaviour is unchanged.
- Migration `20261008000100` adds the two nullable `public.memory` columns, with no default and no
  backfill, so every account is due once after deploy. pgTAP: `memory_synthesis_cadence_test.sql`.

## 2026-10-08 — Definer RPCs check the session's app (GOO-856, SQL half)

- Migration `20261008000130_definer_functions_require_app.sql` adds three helpers in `private`
  (owner postgres, STABLE, invoker, empty `search_path`, no API role may execute them):
  - `require_app(variadic text[])`: a null `app` claim passes (report-only until GOO-857);
    any other claim not in the list is 42501 `app_not_allowed`.
  - `require_app_arg(text)`: with a non-null claim, the RPC's app argument must equal it;
    otherwise 42501 `app_mismatch`. Enforced now.
  - `refuse_connector()`: 42501 `oauth_client_refused` for a token carrying `claims.client_id`.
    Enforced now.
- Each of the 58 client-callable SECURITY DEFINER functions is rewritten in place from its
  current definition, as GOO-937 did. The app guards sit just before GOO-937's guard, so they
  run first; the connector refusal sits just after it, so a disconnected connector still gets
  `connector_session_revoked`. Owner, settings, grants and comments are unchanged (diffed
  against a catalog dump: only the 86 guard lines differ).
  - GoodParts-only (31) -> `require_app('goodparts')`. Account-wide (27) -> all four apps.
  - `p_app` bound to the claim on the 10 RPCs that take it. The five overloads without `p_app`
    act on GoodParts' rows (GOO-836), so they are bound to `'goodparts'`. Exceptions:
    `withdraw_processing_all_apps` (ADR 021 D3) and `delete_account` (D2).
  - `refuse_connector()` on 13 destructive or account RPCs. `delete_app_data`,
    `export_account_data` and `revoke_connector_sharing` keep their own refusals.
  - Exempt: `connector_session_live()` (liveness probe, no data) and `rls_auto_enable()`
    (platform event-trigger helper, production only).
- pgTAP: `definer_require_app_coverage_test.sql` pins the set, the classes, the bindings and the
  helpers, and a probe function shows the check bites. `app_rpc_matrix_test.sql` (shared with
  GOO-834) runs seven claim fixtures (none, the four apps, a public connector client, an
  allowlisted confidential one stamped by the hook) through a read and a write per class, every
  RPC of each class, every not-connector RPC and every `p_app` binding.
- `scripts/definer-require-app.test.mjs` reads the migrations after this one and fails on a
  client-callable SECURITY DEFINER function without `private.require_app(`, so CI catches it
  without a database.
- Edge functions (`transcribe`, `embed-query`, `recall-answer`, `suggest-part-names`) are a
  separate change.

## 2026-10-08 — bind-session binds Shanks Awareness Training sessions (GOO-1009)

- `functions/bind-session` accepts `app='shanks'`. An asserted bind works only for an anonymous
  live user, under the same rule as GoodParts. An Apple id_token whose aud is
  `com.feelingmindful.awareness` (Shanks' bundle id) maps to shanks; `com.feelingmindful.goodparts`
  still maps to goodparts. The `.auth` Services ID and `com.feelingmindful.becomingone` are refused.
  `body.app` must equal the mapped app (403 `app_mismatch`), so neither app's token binds the
  other's session. Shanks has no Google client, so a Shanks Google token is refused. The Apple
  nonce rule is unchanged.
- No migration: GOO-855's registry, bind and hook already list `shanks`. New
  `tests/session_apps_shanks_test.sql` (24) pins the database half: an asserted shanks bind on an
  anonymous session, the hook's stamp and its drop once the user is permanent, `conflict` both
  ways against goodparts, and an Apple-token shanks bind (identity mismatch, replay).
- `manifests/auth-config-drift.json` gains `pending`, a production change an owner still has to
  make. `scripts/check-auth-drift.mjs` validates it and prints it on every run. Production is still
  held to `prod`, and the check fails ("pending change landed") once production holds the pending
  value, until the manifest catches up. The Apple `client_id` entry records the owner step:
  append `com.feelingmindful.awareness` in production, since GoTrue refuses an Apple id_token whose
  aud it does not list.

## 2026-10-08 — Insights must be cross-entry trends: evidence gate (GOO-1005, GOO-1004 PR 1)

- `worker/src/stages/insight-gate.ts` holds `INSIGHT_GATE`. An insight needs at least
  clamp(ceil(5% of N), 3, 6) cited entries, where N is the user's enriched takes (imports are
  excluded and not citable). Those entries must fall on 3 or more UTC days spanning 7 or more
  days, with no day supplying more than half. The synthesize stage drops failing insights after
  parsing and logs content-free reasons (`insight_gate` JSON line). `key_insights` lists only
  active, passing titles.
- When at least one insight passes, the set is replaced under a per-user advisory lock. When none
  passes (including a malformed reply or one with no summary), nothing new is written. Under the
  same lock, the user's existing active insights are re-checked against the full gate. Those that
  fail are expired; nothing is deleted. `key_insights` keeps only the survivors. In post-enrichment, LATEST gets its summary and themes
  from `public.entries`; until now it reached the model as "(no summary)".
- The prompt asks for 0-4 cross-entry insights, states the bar and adds a HISTORY line. The pool
  is at most 24 takes: LATEST, the 6 newest, one per active day over 90 days, and up to 8
  similar entries at least 7 days older with cosine distance ≤ 0.6. The eval mirrors this and
  adds gate assertions plus burst and spread fixtures.
- Migration `20261008000020`:
  - `insight_meets_evidence_floor` (3 entries, 2 UTC days) is the backstop, deliberately looser
    than the gate. A sync test pins it.
  - An AFTER DELETE statement trigger on `insight_entries`, and a deferred commit-time trigger
    on new `insights`, expire an insight that falls below the backstop. The commit-time trigger
    covers the window between the auto-applied migration and the worker redeploy.
  - A data step expires every current insight below the floor (all 22 in prod).
  - Nothing is deleted.
- Deploy order: merge (the migration auto-applies), redeploy the worker, then run the owner's
  account once. Check every new insight cites at least minEntries entries over at least 3 days
  spanning 7 or more. minEntries is clamp(ceil(0.05 × N), 3, 6) for the owner's enriched take
  count N at run time, also read from that run's `insight_gate` log line. Do not assume a fixed
  number.

## 2026-10-08 — Server-only identity sequences lose their client grants (GOO-1001)

- `20261008000060_revoke_server_only_sequence_grants.sql` revokes all privileges on
  `worker_job_runs_id_seq`, `deletion_register_id_seq`, `processing_withdrawals_id_seq` and
  `vendor_erasure_inbox_id_seq` from PUBLIC, anon, authenticated and service_role. Every writer
  is the table owner or a SECURITY DEFINER function it owns, and identity inserts need no USAGE
  on the sequence, so writes are unaffected. Clients could read the row counts and burn ids.
- `client_grant_surface_test.sql` section 3b finds every sequence in public from the catalog and
  asserts those four roles hold nothing on any of them, with an explicit empty allowlist; a probe
  proves a new identity table's default grants are caught.
- `scripts/check-grant-drift.mjs` runs the same catalog query against production in the daily
  drift job and reports any grant as `DRIFT:`.

## 2026-10-07 — Cloud collection disclosure 2026-10-08 (layered consent); 2026-10-07 retired (GOO-1003)

- `20261008000010_cloud_collection_disclosure_layered.sql` seeds `('collection', 'goodparts',
  '2026-10-08')` with the hash of the app's title, summary and full text joined
  (`6b92866d…a24583`, published 2026-10-08 01:11:49 UTC) and sets `retired_at` on `2026-10-07`.
  One idempotent insert then one guarded update; recorded `2026-10-07` grants stay live as
  evidence. Re-consent comes from the app's version bump (decision 023).
- `manifests/consent-disclosures.json` carries the same row; its `why` names
  `CLOUD_DISCLOSURE_TEXT` as the hashed text.
- pgTAP: `consents_test.sql` and `revoke_connector_sharing_test.sql` grant `2026-10-08`.
  `consents_cloud_disclosure_v2_test.sql` re-opens `2026-10-07` inside its transaction to replay
  the window it was live. New `consents_cloud_disclosure_v3_test.sql` covers the seed, the
  retirement, a surviving `2026-10-07` row, refusal of retired, mismatched and full-text-only
  hashes, the `published_at` clamp and an idempotent retry.

## 2026-10-07 — Typed Jev client behind a default-off flag, mocked and cost-tracked (GOO-973)

- Part 2 of GOO-957. `worker/src/jev/`: `contract.ts` pins `jev-1.13.0`, holds `buildJevRequest`,
  `JevAnswer` and the request shape (moved from the GOO-972 harness, which re-exports them) and
  validates every response by hand at the boundary; `client.ts` makes the one multi-question call
  (same person? alias? merge | keep_separate | unsure) and maps it onto JevAnswer's fields.
- Off unless `JEV_ENABLED=true`. The flag, `JEV_API_KEY` and `JEV_BASE_URL` are read per call
  through an injected getter, never in `config.ts` or at boot; vitest pins them empty.
- Every attempt that gets a response writes an `llm_calls` row through `recordLlmCall`: stage
  `detecting_person_duplicates`, provider `jev`, model `jev-1.13.0`, priced from
  `src/jev/pricing.ts`. That slot is null because no Jev price exists in the repo, so the client
  refuses to call until GOO-997 pins one. No migration: `llm_calls` has no check on provider.
- Not wired in. `jev-boundary.test.ts` walks the import graph from the person-duplicates stage,
  `pipeline.ts`, `worker.ts` and `index.ts` and fails on any path into `src/jev/`. Tests mock
  fetch only. The response shape and endpoint path are assumptions until the vendor's reference
  exists; GOO-997 still blocks any live call.

## 2026-10-08 — Session backfill and report-only app policies (GOO-854)

- Migration `20261008000110`:
  - `private.backfill_session_apps(p_created_before default now())`: insert-only, owner-only
    (no API role may execute it). Binds a session as `goodparts`/`backfill` only when it predates
    the cutoff, is not an OAuth session, has a `GoodParts/` User-Agent or an `okhttp/` one on a
    still-anonymous account (a permanent account can be shared with Shanks through Apple or Google
    sign-in), its user has an entry or a GoodParts collection grant (revoked or carried included),
    and the account shows no other app: no BecomingOne, Shanks or Simple Rituals data, and no
    consent, processing withdrawal, notice ack or session binding for another app. Returns a
    count per outcome. The effective cutoff is `least(p_created_before, now() - 15 min)`, longer
    than bind-session's 10-minute `maxTokenAge` plus retries, so no run (a manual `now()` one
    included) claims a session bind-session may still be binding (`excluded_too_recent`).
    Called once by the migration with `now() - 15 min`; the owner re-runs it just before GOO-857.
  - Redefines `private.session_apps_immutable()` and `private.bind_session_app` from
    `20261007000110` (CREATE OR REPLACE, owner, grants and search_path unchanged): a `backfill`
    row upgrades to verified evidence for the same session and app (`upgraded`), like an
    `asserted` one; another app is still `conflict` and changes nothing.
  - RESTRICTIVE `<table>_app_scope` policies on the 24 client-reachable per-user tables the
    catalog yields plus `insight_parts` (owners from `account-deletion-scope.json`: 17 GoodParts,
    2 BecomingOne, 2 Shanks, 3 Simple Rituals, `profiles` for all four) and
    `objects_entry_audio_app_scope` on the entry-audio bucket. Report-only: a null `app` claim
    passes; GOO-857 drops that branch.
- pgTAP: `session_apps_backfill_test.sql` (the other-app tables it probes must equal the tables
  whose `*_app_scope` policy excludes goodparts; the cutoff clamp; backfill upgrades),
  `app_scope_policies_test.sql` (every client-reachable RLS table in `public` or an `app_*`
  schema is app-scoped once or on a reasoned allowlist, the six read-only catalog tables; only a
  `<table>_app_scope` policy of the validated RESTRICTIVE shape counts, so a no-op that carries the
  name leaves the probe table flagged; plus a role-switching matrix). `client_grant_surface_test.sql` lists the 23 new
  policies; `connector_session_liveness_test.sql` counts the short-circuited app InitPlan for both the
  app and the connector token.

## 2026-10-07 — bind-session, session_apps and the custom access token hook (GOO-855, PR 1)

- Migration `20261007000110`:
  - `private.session_apps`: first bind wins. The only allowed change is from asserted to
    verified evidence for the same app.
  - `private.id_token_replay`: a replay ledger keyed on the decoded signature bytes, pruned
    hourly.
  - `private.bind_session_app` with a `service_role`-only public wrapper. It checks the session
    is live, the caller's identity, that the session was created at or after `iat` - 60 s, and
    replay.
  - `private.oauth_client_apps`: an owner-only connector allowlist.
  - `private.custom_access_token_hook`: SECURITY DEFINER and read-only, never raises, 100 ms
    lock timeout. It stamps a client_id token only for an allowlisted, live, confidential
    client.
- Edge function `bind-session`:
  - Each provider has a fixed tuple: RS256, `maxTokenAge` 10 min. Apple's aud is the bundle id.
    Google's aud is the shared web client, with the app taken from azp.
  - The nonce follows decision 022's D3.
  - Provider or auth outages return 503, and refusals return 403.
  - Deployed by hand; no workflow deploys edge functions.
- CI guards: auth-drift FIELD_MAP and manifest (the prod hook was read as off), FK, export and
  deletion coverage, and the pin checker's comment and test (22 homes). Decision 022 amended.

## 2026-10-07 — Backend docs name AWS as the worker host (GOO-999)

- `backend/CLAUDE.md`, `backend/AGENTS.md`, `backend/README.md` and `worker/aws/README.md` describe the
  worker on AWS EC2 (us-east-1) after the GOO-945 cutover. The README's stack table marks the
  cutover complete (2026-10-07). Decision 026 gets a dated amendment. Docs only.

## 2026-10-07 — The GoodParts delete fence is stamped at the delete's end (GOO-998)

- `delete_app_data_goodparts` stamped `profiles.goodparts_data_deleted_at` with `now()`, the delete
  transaction's start. An edge request that started while the delete ran read the old rows, waited
  on the account lock, found a stamp older than its own start, and wrote an `llm_calls` row that
  outlived the per-app delete.
- 20261007000120 moves the stamp to the function's last statement and uses `clock_timestamp()`.
  Both fences (`record_transcribe_egress`, `record_edge_llm_call`) are unchanged; pgTAP covers a
  request started inside the open delete and one started at the stamp itself, for each.
- Both suites also pin the stamp's position: test triggers record `clock_timestamp()` at the
  `llm_calls` delete and the profiles cleanup, and the stamp must follow them; the function body
  must put the upsert after the residue count with only the return after it. Moving the upsert
  back up fails these, which the timing assertions alone would not catch.
- Left open: the window between the stamp and COMMIT (the rest of `delete_app_data`, the
  response, and the commit's WAL flush: typically milliseconds, longer under I/O pressure), and
  clock skew between the edge isolate's `Date.now()` and the database. Nothing else reads the
  stamp.

## 2026-10-07 — Edge LLM calls carry their origin and are fenced (GOO-974)

- recall-answer, suggest-part-names and embed-query no longer insert into `llm_calls` directly.
  Each calls `record_edge_llm_call` (20261007000080) with origin `edge:<function>` and the time
  the request started. The RPC is service-role only and allows only those three origins.
- Same fence as `record_transcribe_egress` (GOO-861): under `lock_account_for_write`, it writes
  only while the auth user exists and GoodParts data was not deleted after the request started.
  A late row cannot land after delete_account, the anonymous claim, the retention sweep or
  `delete_app_data('goodparts')`. pgTAP covers each case, including a real claim.
- Deploy order: migration, then the three functions. A function still on its old deployment keeps
  inserting directly with a null origin until it is redeployed. Telemetry never fails a request.
- The record runs under `EdgeRuntime.waitUntil`, as transcribe's does: the RPC can wait up to 2s
  on the account lock, and the response never waits on it. A refused record (`false`) is logged
  as refused, with no request content.

## 2026-10-07 — Worker host telemetry (GOO-995)

- Part (b) of GOO-948. The worker samples its EC2 host once a minute from inside its own process
  and writes one `public.worker_host_samples` row: host CPU %, process CPU %, load average, RSS,
  heap, host memory available, and the peak jobs in flight since the previous sample. That peak
  comes from a gauge in `timeJob`. No agent and no paid service.
- The worker container is limited to `--cpus 0.5 --memory 512m`, and host-wide numbers cannot show
  those limits. So each sample also records the cgroup v2 quota and memory limit, plus the worker's
  CPU and RSS as a percentage of each. The saturation rule in the README is judged against those
  limits.
- CPU against the quota is utilization, not throttling: the kernel enforces the quota per 100 ms
  period, so bursts throttle a worker that averages well under it. Each sample also records the
  change in `cpu.stat`'s `nr_throttled` and `throttled_usec` since the previous one
  (`throttled_periods_delta`, `throttled_usec_delta`, `throttled_pct`), null without `cpu.stat`,
  on the first window and after a counter reset. The README's CPU saturation rule is throttling.
- RSS is not the cgroup's memory charge either: `memory.max` limits `memory.current`, which counts
  page cache, kernel memory and every process in the container. Each sample records
  `memory.current`, `memory.stat`'s anon and file, and `cgroup_mem_pct_of_limit` (null when
  `memory.max` is `max` or absent). RSS stays a separate figure; the README's >90% OOM-headroom
  rule reads the cgroup figure.
- `worker_host_daily` rolls the samples up per day, and `backend/worker/aws/README.md` has the query
  joining it to `worker_job_runs`. Days are UTC. pg_cron job `purge-worker-host-samples` runs hourly
  and deletes rows older than 30 days. Rows hold no content and the table is server-only, like `worker_job_runs`.
  Its identity sequence is revoked from every API role too, as `security_notices` does, so a
  client cannot read the row count; pgTAP and the grant-surface test hold it there.
- The migration is additive. Writes are best-effort: the running worker writes nothing until it is
  redeployed, and a worker deployed before the migration warns once.

## 2026-10-07 — Cloud collection disclosure 2026-10-07; 2026-10-01 retired (GOO-996)

- `20261007000100_cloud_collection_disclosure_v2.sql` seeds `('collection', 'goodparts',
  '2026-10-07')` with the hash of the text naming AWS as the worker host (`471c3524…8f64a7`,
  published 2026-10-07 21:58:56 UTC) and sets `retired_at` on `2026-10-01`. One idempotent insert
  then one guarded update; no guard, because production holds live `2026-10-01` grants, which stay
  live as evidence. Re-consent comes from the app's version bump (decision 023).
- `manifests/consent-disclosures.json` carries the same row.
- pgTAP: `consents_test.sql` and `revoke_connector_sharing_test.sql` grant `2026-10-07`, and the
  first assertion checks `2026-10-01` is retired. New `consents_cloud_disclosure_v2_test.sql`
  covers the seed, the retirement, a surviving `2026-10-01` row, refusal of retired and
  mismatched grants, the `published_at` clamp and an idempotent retry.

## 2026-10-07 — Claim dedupe keeps relationship evidence (GOO-981)

- When two of the anonymous account's own relationships fold onto one pair, the claim deletes the
  newer before repointing and re-owning the rest. The evidence trigger looked for a survivor only
  among the destination's rows, found none, and the deleted edge's evidence cascaded away.
- In claim fold mode the survivor lookup now matches both accounts' rows through the fold map and
  prefers the destination's edge, then the oldest, as the verdict trigger already did (GOO-953).
  Moved evidence takes the survivor's owner and follows it through the re-own; type merge unchanged.
  Production had no evidence rows, so nothing was lost there.

## 2026-10-07 — Relationship evidence records its type (GOO-975)

- `part_relationship_evidence.type` (nullable, vocabulary check) records the relationship type each
  entry asserted. map-relationships writes it and a re-run of the entry replaces it. The merge and
  claim fold, merge undo and the account export carry it.
- The system read (supportive and polarized branches) counts and lists only evidence whose type
  matches the edge; null never counts. A mixed-type pair stays hidden until two entries agree.
- Backfill tags only rows proven to come from the edge's last write (same timestamp and inserting
  transaction); production had no evidence rows. Deploy order: migration, then worker. The previous
  worker's rows stay null, so the read fails closed in between. Decisions 027 and 028 amended.

## 2026-10-07 — Polarized system edges as unordered pairs (GOO-955)

- A paid confirmation run (15 Bedrock calls, synthetic fixture only) scored polarized as an
  unordered pair: 10/10 at two source entries, at exactly the 10-prediction minimum. Supportive
  held at 11/12. Protective (7/10) stays hidden. Results now store each prediction's `strength`,
  which did not separate correct from incorrect edges. See the decision 028 amendment.
- `20261007000033` redefines `private.system_relationship_candidates` additively: the supportive
  branch is unchanged, and polarized rows return one per unordered pair, protector-role endpoints
  only, with evidence unioned and deduplicated across both directed rows. A verdict on either row
  applies to the pair. A pair whose other direction carries another type is hidden, so the union
  does not widen GOO-975 (evidence rows record no type).

## 2026-10-07 — Retention purge of the records that outlive an account (GOO-933)

- Migration `20261007000060` (renumbered from `…040` so it lands after GOO-975's `…050`): `purge_expired_rights_records(p_dry_run default true, p_limit default
  500)` applies Nick's GOO-933 periods (2026-10-07). `retention_identifier_window()` is 24 months
  (11 CCR 7101(a)); `retention_proof_window()` is 5 years (Civ. Code 1798.199.70, 28 USC 2462).
  - `rights_requests`: 24 months after closure (the later of response and appeal decision, no appeal
    pending) `account_uid`, `note` and `handled_by` go null, each present reason becomes the marker
    "Removed under the retention schedule (GOO-933)." (the row's checks require them), and the new
    `de_identified_at` is set; at 5 years the row is deleted. Open requests never purge; every run
    returns `open_requests`.
  - Withdrawal history and deleted accounts' consents: deleted 5 years after `account_deleted_at`.
  - `deletion_register` and `security_notice_acks` (review fix: both outlive the account and were
    missing; Nick decided 5 years after the account's deletion). The register had no deletion time
    and gets rows while the account lives (delete_app_data, claim residue), so it gains
    `account_deleted_at`, stamped by the new BEFORE DELETE trigger
    `retain_deletion_register_on_user_delete`; rows already orphaned are stamped `now()` (the clock
    can only run long). An unstamped row whose account is gone is a vendor row admitted from
    `vendor_erasure_inbox` after the deletion and is clocked from its `recorded_at`. Only settled
    rows (`erased_at` or `settled_as`) are purged: an unsettled one is the only handle on a
    provider's copy, and every run returns `deletion_register_unsettled`. Acks use their existing
    `account_deleted_at`.
  - Sweep account rows: 24 months after their run. Sweep runs: 5 years. Hold events: 24 months
    after the account's latest release, together, only with no hold in force (the GOO-898 draft
    judged each event by its own time). The runs-to-accounts cascade stays: it fires only at 5
    years, after the account rows are gone.
  - `retention_purge_runs` (new, counts only, service_role reads) logs every run and purges itself
    at 5 years.
  - postgres only: EXECUTE revoked from every API role including service_role, and the body refuses
    a JWT. **Not scheduled**: GOO-654-LAUNCH.md has the cron step, gated on the /privacy copy (PR A)
    being live.
- `retain_consents_on_user_delete` (20261002000008's body) also removes the `ip` key from consent
  evidence at account deletion (Nick's decision 2). Nothing writes evidence yet; the column comment
  fixes `ip` as the key a writer must use.
- Tests: `retention_purge_test.sql` (69, every rule at its boundary), `rights_requests_test.sql`'s
  auth.users trigger list, and
  `scripts/retention-purge-copy.test.mjs`, which holds /privacy's `RETAINED_RECORDS` to the windows
  and to each table's cutoff in the purge's newest definition.
- Docs: GOO-654-LAUNCH.md gains the purge runbook and the weekly manual deletion of privacy@
  threads for requests the purge de-identified (decision 3; /privacy says the correspondence goes
  with the account reference); decision 023's retention paragraph is current. The breach runbook's
  acknowledgement retention step now copies per-notice ack counts and dates into the incident
  record, because the rows go at 5 years and the record is kept six. account-deletion-scope.json's
  `why` (and its generated app copy) states the periods instead of "pending GOO-933".

## 2026-10-07 — Offline Jev same-person calibration harness (GOO-972)

- Part 1 of GOO-957. `worker/evals/jev-calibration/` turns labelled synthetic person pairs and a
  set of Jev answers into confidence vs hit-rate tables (same-person score and merge | keep |
  unsure choice), a reliability table, a per-source split, and the lowest cutoff with no false
  merge, so a cutoff comes from measurement rather than the vendor docs' 0.8.
- 50 cases: the Titan eval's 33 labelled person pairs, read from its fixture, plus 8 full-name vs
  unrelated-first-name false pairs and 9 nickname-policy cases with the rule written per case.
- No vendor call, key or database. The shipped answers are hand-written and say so; the report
  marks every derived cutoff "not a recommendation". A recorded run (GOO-973's client, after a
  key and a DPA) replaces them via `--answers`.

## 2026-10-07 — Worker job telemetry: queue wait, run time, outcome and depth (GOO-971)

- Part (a) of GOO-948. Each drain wraps every message in `timeJob`
  (`worker/src/job-telemetry.ts`), which writes one `public.worker_job_runs` row: queue,
  pgmq msg id and read_ct, `enqueued_at` (now selected by `readJobs` / `readSeedJobs`),
  start, finish, outcome (`retired`, `left`, `error`, `unknown`, read from the queue after the run)
  and `pgmq.metrics` queue length when the batch was read, asked once per non-empty batch.
- `public.worker_job_stats` summarises per queue and hour: p50/p95 queue wait (first deliveries
  only), p50/p95 run time, outcome counts, median and peak depth. Server-only, no account
  identifier, so no deletion or claim path changes.
- Best-effort like `llm_calls`: a failure to ask the queue or write the row warns once per process
  and never changes a job. The running worker revision writes nothing; this worker deployed
  before `20261007000005` warns once. Host CPU/memory (part b) waits for the GOO-945 cutover.

## 2026-10-07 — Adopt app_simplerituals into the backend migrations (GOO-848)

- `20261007000020` creates Simple Rituals' schema as production already has it: three tables, RLS,
  twelve owner policies and authenticated CRUD grants, each guarded so production's copy is left
  alone. Its one production change is three RESTRICTIVE `<table>_no_oauth_client` policies
  (GOO-834, ADR 021 D4), the connector-token refusal ADR 022 requires at adoption. Production holds
  0 rows there and the schema is still not exposed through PostgREST.
- `20261007000021` makes Simple Rituals rows signals of use in `account_last_seen_at`, so the
  retention sweep cannot judge an account that used only Simple Rituals idle. It must land before
  the schema is exposed.
- `apps/simplerituals/supabase/migrations/20260622_app_simplerituals.sql` is retired, and with it
  the manifest's `schemaInAppMigrations` marker; the backend migration is the one definition.
- The guards now see the schema for real instead of skipping it or building stand-ins: the
  claim guard excludes the three columns with the reason (Simple Rituals merges account switches
  on the client and never calls the claim; revisit before it runs on Supabase in release builds),
  the per-app delete guard assigns them to `simplerituals`, the connector-liveness guard passes by
  refusal (pinned by `simplerituals_connector_refused_test.sql`), the retention structure test
  counts them as signals, and the delete and export behaviour tests run against the adopted tables,
  renaming the schema away inside their transaction to keep the absent-schema branch covered.

## 2026-10-07 — Re-create propagate_person_rename from scrubbed source (GOO-944)

- Production stored the 20260808000001 body with four comment lines naming people from the owner's
  journal; GOO-943 had scrubbed only the repo copy. `20261007000001` re-creates the function from
  the scrubbed definition. The code is unchanged, and grants stand because CREATE OR REPLACE keeps
  the ACL.
- A read-only scan of a `supabase db dump` of schema public with the name-denylist matcher found
  this function and nothing else. `supabase_migrations.schema_migrations.statements` still holds
  the original migration text; the owner decision on that is recorded on GOO-944.

## 2026-10-07 — LLM egress origin and synchronous transcription records (GOO-861)

- `llm_calls.origin` (additive, nullable) names the job behind each call; admin endpoints and the
  re-embed script run under `runAsJob`, and a call outside any job is recorded as `unattributed`.
- The `transcribe` edge function records one metadata-only row per call that sent audio to
  AssemblyAI, in the background so the transcript is never held back. It writes through
  `record_transcribe_egress`, a service-role-only RPC that takes the account write lock and writes
  only while the account exists and its GoodParts data was not deleted after the request started
  (`profiles.goodparts_data_deleted_at`, stamped by `delete_app_data('goodparts')`). See
  [decision 009](../decisions/009-llm-cost-observability.md).
- The operations snapshot leaves those AssemblyAI egress rows out of every model-call figure
  (worker last activity, cost per call, stage breakdown, attribution), so users transcribing cannot
  hide a stalled worker or dilute cost per call.

## 2026-10-06 — Require name evidence for person duplicate suggestions (GOO-956)

- Distinct full-name / first-name pairs without shared words are excluded. Other zero-overlap pairs
  with the same relationship need Titan cosine of at least 0.50 and LLM confidence of at least 0.80.
- [Decision 030](../decisions/030-person-duplicate-name-evidence.md) records the false-positive
  evidence and the accepted recall tradeoff.

## 2026-10-06 — EC2 worker host provisioned (GOO-945)

- IAM bootstrap created the `GoodPartsWorkerDeploy` role. The checked-in policy is
  worker-scoped: it writes no IAM policy and creates no role or stack resource, attaches only
  administrator-owned policies to the host role (`GoodPartsWorkerSsmCore` replaces
  `AmazonSSMManagedInstanceCore`, whose account-wide parameter reads it drops), and limits
  Elastic IP, security-group and parameter writes to the stack's resources. `deploy-config`
  now applies only reviewed in-place changes to security-group rules; creation, replacement, IAM changes and AMI
  moves are administrator updates, and `AmiId` is pinned to the running host's AMI. Its trust
  and policy are versioned in
  [`worker/aws/deploy-role-trust.json`](../../worker/aws/deploy-role-trust.json) and
  [`worker/aws/deploy-role-policy.json`](../../worker/aws/deploy-role-policy.json). The
  checked-in trust names a dedicated `goodparts-worker-deployer` user, not `iam-bootstrap`.
  The live role still runs an earlier, broader draft. Open owner action, in order: create the
  two managed policies, apply the role policy, run the host-role migration as an administrator,
  then create the user and apply the trust.
- The checked-in CloudFormation stack is `CREATE_COMPLETE`: one `t4g.micro` is running and
  online in SSM at `44.219.70.203`. IMDSv2 is required and only ports 80/443 are public.
- `worker.goodparts.ai` resolves to the stack Elastic IP and public HTTPS `/host-ready`
  returns 200. `/health` returns 502 until the worker is activated.
- The deployment command reads the Caddy proxy digest from the `Digest:` line of Buildx's
  `imagetools inspect` summary and refuses to prepare without it.
- Cloud Run remains the production consumer; no worker container or secrets were activated.
  See [decision 026](../decisions/026-aws-worker-hosting.md).

## 2026-10-06 — Claim-fold verdict preservation (GOO-953)

- Corrected the verdict-transfer trigger to compare folded endpoints before incoming edge
  deduplication and to find destination-owned survivors later in the claim. Dismissal wins
  collisions across both paths; [Decision 029](../decisions/029-system-relationship-corrections.md)
  records the lifecycle behavior.

## 2026-10-06 — Owner-scoped system relationship corrections (GOO-953)

- Added app-scoped reads for eligible supportive relationships and guarded correction RPCs. Verdicts
  persist across worker updates and duplicate-edge merges; merge undo restores the prior rows.
- Eligibility is owner/evidence/role/type gated and response fields omit strength and model evidence.
  Backend [Decision 029](../decisions/029-system-relationship-corrections.md) records semantics.

## 2026-10-05 — Relationship-edge eligibility measured (GOO-951)

- Evaluated the production mapping prompt on five synthetic rosters over three Bedrock repeats.
  Supportive edges alone cleared the 90% precision / 10-prediction bar with two owned source
  entries (10/10); the other four types remain hidden. The read-only aggregate query found **0
  eligible users** in `leedktubqleobkmejral` at this threshold (before GOO-953 dismissals). It
  returned no row-level data.
- Added a fail-closed pure TypeScript gate: only supportive edges can pass; dismissed, crisis-adjacent,
  cross-owner, duplicate-entry, journal-export-only and unsent-letter-only evidence is rejected.
  An unknown role needs three source entries.
- [Decision 028](../decisions/028-system-view-relationship-eligibility.md) records the evidence
  floor and show/hide bars. The eval fixture, measured output and run instructions are in
  [`worker/evals/system-view-relationships/`](../../worker/evals/system-view-relationships/README.md).
  

## 2026-10-05 — Quote-back follow-up prompts (GOO-757)

- `suggest-prompts` can select an older, transcript-verified line after three distinct subject
  entries spanning two weeks. It records a two-week cooldown and treats a dismissed quote-back
  as a subject-level stop-asking decision.
- Source entries must belong to the same user and be settled, non-letter, non-imported, and
  outside the crisis lexicon. The app uses the existing `prompts.payload` JSON field.

## 2026-10-05 — Relationship evidence provenance (GOO-952)

Added entry-level provenance for part relationship edges, including source classes for lived
takes, journal imports, other seeds, and unsent letters. Evidence is private and read-only to
clients, survives claims and reversible part merges, appears in account export, and is deleted
with its entry or account. The account-deletion manifest regenerates the GoodParts app contract
through `node scripts/generate-app-contracts.mjs`; see root
[Decision 005](../../../context/decisions/005-generated-cross-surface-copies.md) and app
[Decision 022](../../../apps/goodparts/context/decisions/022-generated-backend-contracts.md).
See [Decision 027](../decisions/027-part-relationship-evidence.md).

## 2026-10-05 — AWS deployment review follow-up (GOO-945)

- Infrastructure configuration now uses the same stack readiness and output validation as
  code deployment, so an absent stack fails with the existing deployment error.
- The Cloud Run consumer guard documents why empty service/revision lists are valid after
  callback relay retirement. The [decision 026](../decisions/026-aws-worker-hosting.md)
  lifecycle and [runbook](../../worker/aws/README.md) already describe that retirement;
  requiring a permanent relay would block later AWS-only releases.

## 2026-10-04 — AWS worker migration prepared (GOO-945)

- [Decision 026](../decisions/026-aws-worker-hosting.md) chooses one EC2 t4g.micro in a public
  subnet, an Elastic IP and Caddy HTTPS, with native IMDSv2 role credentials. The worker's
  Google ID-token/STS web-identity code is removed; local smoke credentials remain available.
- Versioned CloudFormation and runtime configuration, secret transfer, image preparation and
  SSM release tooling replace the deployment scripts. Activation retains the linked-project,
  migration-push and applied-migration gates. AWS releases stop the previous container before
  starting its replacement; every old Cloud Run consumer must also be gone.
- The cutover keeps the old callback URL temporarily through a request-only relay. It deletes
  old worker revisions, including canaries, before AWS activation. The relay forwards callback
  query/body/auth and preserves retry statuses; it contains no worker or database code.
- Provider/erasure disclosure checks now read the AWS runtime configuration, and the backend
  scripts workflow covers those new inputs. Native credentials, activation and relay contracts
  have offline tests. The [runbook](../../worker/aws/README.md) records DNS, RevenueCat,
  callback-retirement and billing validation. Technology-stack outcomes link the decision.
- Production cutover remains gated on Nick locking the ticket. No production hosting, webhook
  or billing outcome is claimed by this implementation entry.

## 2026-10-04 — IFS parts stay out of the people directory

- The detect-persons prompt now states that IFS parts are inner voices, not people in the user's
  life, and that the detected-parts roster is context only for linking activated parts to actual
  subjects. Its synthetic regression fixture and person-identity eval assert that an entry about
  named inner voices does not add them as directory subjects. The eval prompt mirrors production.
- The people-and-relationships feature records this boundary as an acceptance criterion.

## 2026-10-03 — Decision prompts link to their source entry (GOO-942)

- Worker disambiguation and rename prompts now include `payload.entryId`, including analyze's
  user-label question. A new additive migration adds it to `reconcile_person` relationship-guard
  prompts. The existing Needs you card links to the entry; old prompts remain valid without a link.

## 2026-10-03 — Sentry scrubber preserves untouched event arrays

- `worker/src/sentry-scrub.ts` takes the GoodParts authority's internal array mapper. Its parity
  test keeps the copy identical below the header while exception values, request query pairs, spans
  and breadcrumbs retain their original arrays when no child needs filtering.

## 2026-10-03 — Part merge suggestions stay within a role and skip crisis-adjacent parts (GOO-940)

- detect-duplicates asked whether a guilt-carrying PROTECTOR and a self-harm FIREFIGHTER were one
  part, at confidence 0.8, although its prompt said different roles are not duplicates. Decision 025
  moves the rule into code. `mayBeMergeSuggested` allows a pair only when both parts share a role
  (or one is UNKNOWN; SELF never), and only when neither part is crisis-adjacent. That check runs
  the shared crisis lexicon plus third-person and contracted part terms over a part's name, former
  names, description, summary, beliefs and triggers. It runs in `selectCandidatePairs` before the model call.
  Each run, `withdrawIneligibleOpenPrompts` deletes the stage's open merge questions the rule now
  refuses. That covers the one live in production, which was the reported pair.
- Eval on the production model (`evals/part-duplicate-roles`, synthetic, 3 repeats):

  | Group | Before | After |
  |---|---|---|
  | same-role true duplicates found | 42/45 | 43/45 |
  | cross-role non-duplicates suggested | 1/60 | 0 |
  | crisis-adjacent suggested | 6/18 | 0 |
  | the one cross-role true duplicate (FIREFIGHTER / PROTECTOR) | found | not suggested |

  The last row is the accepted cost.
- The GOO-880 gate replay (`titan-similarity-thresholds.test.ts`) passes an always-eligible
  predicate, so it still measures the embedding gate on its own.
- Settled-pair filtering (decision 024) is unchanged and runs alongside.
- GOO-939's tests and docs no longer use real part or person names from production. Synthetic
  stand-ins replace them.

## 2026-10-03 — prompts.payload must be an object (GOO-939 follow-up)

- `20261003000003` re-runs the string-to-object repair and adds `prompts_payload_is_object`
  (`check (payload is null or jsonb_typeof(payload) = 'object')`), added NOT VALID and then
  validated. The next writer that binds a bare `::jsonb` now fails at its insert with 23514, rather
  than storing a payload every reader treats as absent.
- It lands after the worker deploy: goodparts-worker-00090-bnm (from 04d52656) took 100% of
  traffic at 19:14Z, and no prompt rows were written between the repair and the deploy. Production
  had 125 prompts, none of them a non-object payload.
- A payload the repair cannot convert fails the VALIDATE, which fails the migration rather than
  discarding data. The worker integration test proves it, then restores the constraint.
  `prompt_payload_is_object_test.sql` covers objects, null, the old double-encoded string, arrays
  and updates.

## 2026-10-03 — Prompt payloads are objects, and settled questions stay settled (GOO-939)

- Four worker writers bound `JSON.stringify(x)` to a bare `::jsonb`: detect-duplicates,
  detect-person-duplicates, detect-rename-candidates and suggest-prompts' category-gap prompt.
  postgres.js serialized the string a second time, so all 23 `prompts.payload` rows in production
  were jsonb strings. They now bind `::text::jsonb`. Migration `20261003000002` converts existing
  string rows that hold an object and leaves anything else alone.
- What the strings had broken, and what now works:
  - the category-gap no-repeat guard (`payload->>'kind'`) never matched, so a dismissed or
    answered category question came back every time;
  - the app's payload reader accepts only objects, so every shipped bundle dropped the payload:
    rename suggestions never showed, and merges ignored the suggested name and reason. These now
    work on existing bundles with no app change.
  - The GOO-928 and GOO-938 `source` keeps were not affected. Only the analyze and reconcile_person
    writers stamp `source`, and both already wrote objects.
- Why the tests missed it: unit tests mock `sql`, and the integration tests asserted only
  `payload->>'source' = null`, which a string and a source-less object both satisfy. New
  integration tests read `jsonb_typeof` and a key each writer sets, through SQL, including a
  category-gap round trip and the repair on production-shaped rows.
  `no-bare-jsonb-bind.test.ts` bans a bare `}::jsonb` bind in worker source from the required
  unit suite; on main it flags exactly the four bug sites.
- Dismissed merge questions came back: a part pair (dismissed 10-02, asked 10-03) and a person
  pair (dismissed twice 09-26, asked 10-03). Each stage deduped against
  OPEN prompts only. Decision 024 makes settled final: a pair (either order) or a rename target the
  user dismissed or answered is filtered out before the model call and refused at insert. This
  covers detect-duplicates, detect-person-duplicates, analyze's user-label question and
  detect-rename-candidates, which would otherwise have started nagging once its prompts became
  visible.
- Readable payloads put the model's suggestedName into merge_parts as p_name. If a third part holds
  that name, merge_parts raises merged_name_collision, which the app does not handle, so every tap
  on Merge would fail. detect-duplicates now omits such a name, or one that canonicalizes to
  nothing, and the app keeps the primary's name instead. The migration strips it from open
  repaired rows. That is 0 of the 2 open part merge questions in production today. Found by
  adversarial review.
- Decision 024 records Nick's choice: forever, with new evidence left to a separate future job.
  Follow-up (app OTA): relabel "Not now", and show the model's reason on the merge banner.
- No CHECK constraint yet. The migration applies on merge while the old worker revision is still
  writing strings. A follow-up after the worker deploy re-runs the repair and adds
  `check (payload is null or jsonb_typeof(payload) = 'object')`.

## 2026-10-03 — The ChatGPT sharing disclosure no longer names fields GOO-929 dropped (GOO-932)

- `20261003000001_chatgpt_sharing_disclosure_v2.sql` seeds `('sharing',
  'goodparts', '2026-10-03', 54b4eaf2…f711, '2026-10-03 18:07:57+00')` and sets `retired_at` on
  `2026-10-01`, so `grant_consent` refuses new grants of the old text. 2026-10-03 also names data
  2026-10-01 never did, so the migration first refuses to run while any live 2026-10-01 sharing
  grant exists (production had none). The old row stays, so a historical grant stays verifiable.
  A guard, an idempotent insert and an idempotent update.
- `manifests/consent-disclosures.json` gains the row (held to the seed by
  `scripts/consent-disclosures.test.mjs`); the app's generated copy is regenerated.
- pgTAP: `consents_sharing_disclosure_v2_test.sql` covers the new seed, the retirement, a
  2026-10-01 grant not being closed by retirement alone (why the guard exists), and the consent
  page's grant and retry under 2026-10-03.
  `consents_sharing_disclosure_test.sql` now expects 2026-10-01 to be retired, and
  `revoke_connector_sharing_test.sql` grants the shipped 2026-10-03.
- Decision 023: older grants may stay live only when a new version purely narrows; a version that
  names more must revoke or re-consent them, or gate MCP on a current grant. It also records the
  deploy-order window (Allow fails closed until the migration and the web deploy have both landed).

## 2026-10-02 — service_role loses EXECUTE on the internal uid helpers (GOO-926)

- `20261002000018` revokes `service_role` from 13 helpers that take a user id and are called only by
  SECURITY DEFINER functions: `register_goodparts_residue`, the four `delete_app_data_<app>`,
  `export_account_data_simplerituals`, `purge_pgmq_for_user`, `assert_subject_owned`,
  `assert_letter_addressee`, `expire_insights_naming`, `propagate_person_rename`,
  `lock_account_for_write` and `try_lock_account_for_write`. It also revokes it from
  `revoke_connector_sharing(text)` and `connector_session_live()`, which act only on the caller's
  `auth.uid()`; `authenticated` keeps both.
- Defence in depth, not a boundary. A leaked service key still bypasses RLS and can read or delete
  table rows. What goes is the one-call way to run the deletion and lock machinery against any account.
- Nothing calls these with a service key. The worker connects as `postgres` through Supavisor, cron and
  operator SQL run as `postgres`, and a definer caller runs as its owner. The two service-key callers,
  `has_withdrawn_processing(uuid, text)` (recall-answer) and `admin_operations_snapshot()` (goodparts-web
  admin), keep their grant. The first is now granted in the migration: its production grant came only
  from the platform's default privileges, which the CI stack does not apply, so nothing recorded that
  recall-answer depends on it.
- `service_role_internal_helpers_test.sql` asserts the fifteen functions' exact grants. It checks that
  each one's definer caller still runs, that service_role is refused, and that the two kept functions
  still run as service_role. It is scoped to this set: service_role is not held to a global allowlist.
- `account-deletion-scope` and `account-export-scope` now find a function's latest definition by
  `create [or replace] function` only. Before this, a later revoke naming the function counted as its
  definition.

## 2026-10-02 — reconcile_person refuses relationship-only folds (GOO-938)

- **Why.** Follow-up to GOO-931, whose prompt fix still left detect-persons returning a known
  "Mom" for "my stepmom" in about 6 of 80 eval runs. reconcile_person folded the mention into Mom
  and GOO-329's confident overwrite rewrote her relationship to stepmother.
- **Migration `20261002000017`** (additive; applies on merge). New `relationship_normalize(text)`,
  `relationship_class(text)`, `relationships_conflict(text, text)` and `relationship_display(text)`:
  immutable, SECURITY INVOKER, `search_path ''`, not executable by any client role. Stored labels
  are not migrated; they are normalised at compare time. User/speaker wording ("the user's mother")
  is stripped, common possessive compounds map to their class ("wife's mother", "mother of my wife"
  -> mother-in-law; "dad's wife" -> stepmother), ambiguous nicknames (bro, sis, pop, pa, papa, ma,
  kid, nana) are unmapped, and step and in-law classes fold into their generics (parent, sibling,
  child, in-law). `reconcile_person` keeps its signature and grants (service_role only, so no
  GOO-937 guard) and gains the guard: a person detection whose mention is relationship-only
  ("Mom"), with a classed relationship at confidence >= 0.7 that conflicts with the matched
  person's relationship name, is not folded unless one of her aliases is compatible (a user's merge
  sticks). A generic or unmapped stored label cannot switch the guard off; a stored label overrules
  the name only when it differs from the name and agrees with the mention ("Mom" stored as
  stepmother). An unnamed person ("Margaret") is judged on her stored label. The mention resolves
  again: the derived name (fixed per class, "Stepmother", "Mother-in-law"; a leftover compound such
  as "boss's wife" is sentence-cased) outright or as an alias; else, only when the original's own
  classed label conflicts too, the one person already holding that class ("Carol", stepmother);
  else a new row. The original is untouched. Unless an existing class holder absorbed it, one
  person disambiguate prompt in detect-person-duplicates' shape is queued,
  `payload.source = 'relationship_guard'`, no confidence, skipped when any guard prompt or an open
  or dismissed duplicate-stage prompt already pairs the two. A fold through a merged alias keeps a
  stored relationship instead of GOO-329 flipping it, and fills an empty one.
- **Decisions.** The guard keys on the mention, so a mother renamed "Margaret" is protected. A
  relationship-named person with no stored label ("Mum") counts as that relationship and splits,
  but never onto another person without a prompt. friend/coworker/manager and partner/ex never
  conflict (one person, several or changing labels). Kind confidence is not required. GOO-329's
  overwrite is skipped only for the alias-held fold: it still corrects a named person's label and
  repairs a corrupted one.
- **Worker (acts on deploy; `backend/worker/deploy.sh` should follow the merge promptly).**
  detect-person-duplicates takes the account lock (`lock_account_for_write`) before its ownership
  check and replace, keeps open guard prompts through the replace, skips any pair a guard prompt of
  any status asked about (`excludePairsAlreadyAsked`), avoids a second prompt for a pair already
  open in either order (GOO-928's pattern), and on every run, including one that confirms nothing,
  deletes guard prompts whose person was merged away or deleted. Until the worker deploys, a
  duplicate-stage run that confirms a pair deletes open guard prompts (reconcile_person re-asks on
  the next split mention) and may propose a pair a dismissed guard prompt covers; the split rows
  hold.
- **Known gaps** (migration header): claim_anonymous_data does not carry name_aliases and does not
  remap prompt targets; deleting a split row recreates it on the next mention; a mention with a real
  name is unguarded; an unlabelled relationship-named person whose name is the user's word for a
  different relationship stays unlabelled and splits; the lost-retype-race fallback stays
  unguarded; a leftover compound whose name the candidate already carries folds as before.
- **Tests.** pgTAP `relationship_class_test.sql` (18) and `reconcile_person_relationship_guard_test.sql`
  (102); worker unit `detect-person-duplicates-guard-prompts.test.ts` and integration
  `detect-person-duplicates-keeps-guard-prompts.integration.test.ts` (7, including the account lock).

## 2026-10-02 — Definer RPCs refuse a disconnected ChatGPT connector token (GOO-937)

- GOO-935 made RLS refuse a connector token whose OAuth session is gone, but SECURITY DEFINER
  functions bypass RLS: a disconnected token could still call every client-callable definer RPC
  until `exp` (up to 3600 s). `20261002000016` adds `public.refuse_dead_connector()` (true, or
  42501 `connector_session_revoked` when `connector_session_live()` is false; no client role can
  call it directly) and makes it the first declaration of all 55 client-callable definer functions
  (the first statement of the four `language sql` ones). A declaration runs before any statement and
  outside the function's own EXCEPTION handler. The DO block rewrites each from its current
  definition, so nothing a concurrent migration changed is rolled back, and it skips a function that
  already has the guard. A global PostgREST pre-request hook was rejected (one fault would take the
  API down for every app).
- `connector_definer_liveness_test.sql`: the set of client-callable definer functions minus the guarded
  ones is empty; each is called with NULL arguments under a dead token and must refuse with 42501;
  `rename_part`'s EXCEPTION handler does not swallow it; live connector and app tokens still pass.
  `connector_session_liveness_test.sql`'s KNOWN GAP assertion now expects the refusal. Seven tests
  whose connector-token fixtures named no session now give that token a live OAuth session, so they
  still test their own connector refusal rather than this guard's.
- Gates re-enabling the connector (GOO-862).

## 2026-10-02 — Part suggestions and person detection reuse a roster name only on a clear identification (GOO-931)

- **Acts on worker deploy**, not on merge. Follow-up to GOO-928, which fixed only analyze. The
  part-suggestion prompt (`part-suggestions/prompt.ts`) and detect-persons
  (`stages/detect-persons.ts`) still said to reuse a roster name EXACTLY whenever the entry
  "refers to the same" one, and detect-persons' only example was a fold ("my mother" is "Mom").
- Both prompts and their roster headers now reuse a name only when the entry clearly identifies
  that part or person: one reuse example, one keep-separate example (synthetic), and a shared role
  or relationship word does not make two the same. detect-persons also says to return a reused
  name exactly as listed, because the first wording split "Sarah" from a known "my boss Sarah".
- **No code guard on either stage**: part suggestions are user-confirmed; for detect-persons a
  name-comparison guard could only act on two different proper names, which never folded (0 of
  48 runs), while the folds left are relationship-only ("stepmom" against "Mom"). A
  relationship-mismatch check in `reconcile_person` was weighed and left for its own issue (free-text
  relationships, a migration). Reasoning in `backend/worker/evals/README.md`.
- Live evals on deepseek.v3.2, synthetic entries, old and new prompt at equal n, no case copying a
  prompt example: `suggest-parts-identity.eval.yaml` 15/24 before (a named critic and a people
  pleaser folded 4 of 4), 23/24 after; `person-identity.eval.yaml` (17 cases x 16) 211/272 before
  (stepmom and father-in-law folded 16 of 16, a new boss 12 of 16), 259/272 after (relationship
  folds 6 of 80; differently named subjects 48/48 both ways).
- **Known cost, kept on purpose**: the new wording splits an unaliased transcription variant
  ("Sara" beside a known "Sarah") in 7 of 16 runs, where the old one never did. "Aiden"/Aidan and
  "Kat"/Katherine hold at 16/16. Each of three measured spelling rules let the relationship folds
  back in (a new boss kept apart as low as 3 of 16). A split costs one merge prompt from
  detect-person-duplicates, and the merge keeps the variant as an alias; a fold has no undo.
  Existing folds are not repaired.
- `DETECT_PERSONS_SYSTEM` is exported. `roster-reuse-wording.test.ts` pins the wording, a synthetic
  regression fixture per stage built through the production message builders (fails on a prompt
  revert), and the two eval prompt mirrors byte for byte. Its downstream pass-through tests pass
  with or without the change; the live evals are the behavioural regression.

## 2026-10-02 — Refuse a disconnected ChatGPT connector's token in RLS before it expires (GOO-935)

- **Scope: tables and storage objects, not definer RPCs.** SECURITY DEFINER RPCs bypass RLS, so a
  disconnected connector token can still call them through PostgREST until `exp` (up to 3600 s).
  That gap is GOO-937, which gates re-enabling the connector (disabled today, GOO-862).
  `connector_session_liveness_test.sql` pins it: a revoked connector still runs
  `current_processing_withdrawals()`.
- **Acts on merge.** `20261002000015_connector_session_liveness.sql` adds
  `connector_session_live()`: plpgsql, STABLE, SECURITY DEFINER, empty search_path, authenticated
  only. True for a token with no `client_id` (every app session); for a connector token, true only
  while `auth.sessions` holds the row its `session_id` names for the same uid and OAuth client,
  inside `not_after`. A missing or malformed `session_id` fails closed. A disconnect (GOO-901)
  deletes that row, as do sign-out, client delete and user delete.
- A RESTRICTIVE `<table>_connector_session_live` policy (FOR ALL TO authenticated, USING and WITH
  CHECK) on the seventeen per-user tables a connector reached through a permissive policy, and on
  `storage.objects`. The four GOO-834 tables already refuse every connector token and are
  unchanged; catalog tables are not covered.
- **Drift coverage.** `client_grant_surface_test.sql` now also lists every `storage` policy
  exactly, so the daily grant-drift check (GOO-658) reports a dropped storage policy.
- Cost (scratch, ~20k sessions, ~42k entries, 2000 for the user, steady state): app tokens pay no
  session lookup (the helper's InitPlan is "never executed"); the inline filter costs either token
  about 0.01 to 0.05 ms per statement; a live connector's one `sessions_pkey` probe (3 buffers) is
  inside that range and constant in the session count.
- pgTAP `connector_session_liveness_test.sql` (75 tests; its no-unguarded-table guard spans every
  client-reachable schema, storage included, and it pins `auth.sessions`' two cascading foreign
  keys); `client_grant_surface_test.sql` lists the helper, the seventeen policies and the storage
  policies; `oauth_client_readmit_test.sql` gives its connector a live session. Decisions 021 (D4)
  and 023 (residual window) updated.

## 2026-10-02 — Record an in-app ChatGPT disconnect in the consent ledger (GOO-901)

- `20261002000014_revoke_connector_sharing.sql` adds
  `revoke_connector_sharing(p_app)`: SECURITY DEFINER, empty search_path, authenticated only. It
  stamps the caller's own live `web_oauth_consent` sharing rows for the app
  `revoked_by = 'account_holder'` and returns the count. The cutoff comes from Auth, not the app:
  nothing is stamped while any grant on the account is live in `auth.oauth_consents` (a grant
  authorized after the app listed them, or a reconnect before a retry), and otherwise only rows
  recorded at or before the account's latest Auth `revoked_at`, so a device clock running slow or
  fast cannot leave a row live or close a later one. Not a withdrawal: no `processing_withdrawals` row, collection rows and rows
  carried by a claim untouched. It refuses a connector token (`client_id` claim) and an
  expected-caller mismatch. Decision 023 records why it is not `revoke_consent('sharing')`.
- The revoke itself is Supabase Auth's (`DELETE /auth/v1/user/oauth/grants`), called by the app.
  Measured on a scratch stack: 204, then refresh fails (`refresh_token_not_found`), `GET /user`
  with the old access token answers 403 `session_not_found`, PostgREST still accepts that token
  until it expires, a second revoke answers 404 `oauth_consent_not_found`, a reconnect shows the
  consent page again, and a connector token cannot revoke a grant (403).
- pgTAP `revoke_connector_sharing_test.sql` (20 tests, including no revoke on record, a live
  grant, and a row recorded after the latest revoke); `client_grant_surface_test.sql` lists the new
  door. Decision 023 records the cutoff rule, that the app must never record goodparts sharing at the
  web consent version, and the residual window: the connector's access token still works straight
  against PostgREST until `exp` (up to 3600 s), with a session-liveness policy as the follow-up.

## 2026-10-02 — Retention sweep for orphaned anonymous accounts and holds (GOO-898, GOO-890)

- **Acts on merge (GOO-890):** `register_vendor_erasure_on_user_delete` now registers
  `posthog_person_if_orphan` for an anonymous account whose merge claim expired unconsumed (an
  abandoned sign-in); only a consumed claim or one still inside `merge_claim_ttl()` blocks it.
  Unlike the sweep, this needs no operator step: from the moment the migration applies, any
  no-JWT deletion of such an account (dashboard, `operator_delete_account`) enqueues the PostHog
  row, which the drain deletes or settles as covered by `analytics_ids_owned`.
- Migration `20261002000013` (`20261002000012` belongs to GOO-930).
  `sweep_orphaned_anonymous_accounts(p_dry_run default true, p_limit default 25, max 100)` deletes
  anonymous accounts with no email, phone or identity, unused for
  `anonymous_account_retention_window()` (12 months: Nick's decision, recorded on GOO-898 on
  2026-10-02), through `delete_account_core`, oldest first. Each live account: try-lock (skip if held), lock the `auth.users` row `FOR UPDATE` (so GoTrue and every
  insert referencing the account either committed before the re-check or wait), re-check, delete
  in its own subtransaction (a failure is logged by SQLSTATE and the batch goes on). A dry run
  takes no lock and does not re-check.
- Never swept: a retention hold, a consumed claim (anomaly), a claim inside the TTL plus one hour,
  an open rights request or appeal, a live subscription, or any use inside the window
  (`account_last_seen_at` across auth, entries, profile, consents, withdrawals, rights requests,
  both meditation apps and notice acks). pgTAP has a one-signal twin for every signal, pins the
  window's edge as recent, and requires every table with a foreign key to `auth.users` to be a
  signal or listed with its reason (and listed tables to have no direct client writes).
- `account_retention_holds` (service_role insert/delete, RLS on, no client grants) with every
  change audited in `account_retention_hold_events`. No uid is seeded.
- Logs: `account_retention_sweep_runs` (counts) and `account_retention_sweep_accounts` (uid,
  last seen, outcome, SQLSTATE; no content). `report_orphaned_anonymous_accounts()` gives
  aggregates only to service_role.
- No purge. Deleting `rights_requests`, withdrawal history, `consents`, and the sweep's logs and
  hold events when their retention ends (periods still to be decided) is GOO-933; until it lands
  nothing deletes them.
- `account_merge_claims_anon_user` index: the sweep probes claims per account on every run.
- **Nothing is scheduled.** The sweep is postgres only and defaults to a dry run; the schedule,
  the demo hold and the preconditions (N published on /privacy and in-app for 30 days first) are
  an operator step in `GOO-654-LAUNCH.md`.
- The new user columns are classified in the claim, per-app delete and export guards and in
  `account-deletion-scope.json` (app copy regenerated).

## 2026-10-02 — Retire the undefined-scale mood scores; lowercase mood labels (GOO-930 part 2)

- `20261002000012_backfill_mood_scale.sql` runs `backfill_mood_scale('2026-10-02T20:36:00Z')`:
  every `mood_score` whose entry has no `'analyzing'` llm_calls row at or after the cutoff is set
  to null, and every `mood_primary` is lowercased and trimmed. Nick approved option A on
  2026-10-02. The cutoff is the #798 worker deploy (100% traffic 20:20:34Z) plus 15 minutes.
  The score is keyed on the latest analyzing run, not `entries.updated_at`, which later edits bump.
- Production aggregate before writing it (20:21:57Z): 84 scores to clear (14 with no analyzing
  row), none on the new scale yet, 39 labels to normalise (48 distinct become 39).
  Re-run at 21:01:08Z after the window closed: unchanged, 0 analyses after the cutoff.
- `context/intent/feature-entry-analysis.md` now defines the score as valence, not intensity.
- The function stays, revoked from every client role; `backfill_mood_scale_test.sql` holds its
  rule on both sides of the cutoff.

## 2026-10-02 — Drop the entry_parts columns nothing ever wrote (GOO-929)

- `entry_parts.confidence`, `intensity`, `emotions`, `behaviors`, `strategies` and `sensations`
  came with the initial schema and were never written: all 194 production rows (2026-06-24 to
  2026-10-02, both model eras) had them null or empty, while `sentiment`, `quote` and `stance` were
  filled. No function or view referenced them.
- `20261002000011_drop_unwritten_entry_parts_columns.sql` drops them, and the pgTAP test
  `entry_parts_unwritten_columns_test.sql` pins it. Dropped rather than populated: no feature reads
  them, filling them means asking the model for more derived emotional data and storing it (data
  minimisation, GOO-831), and an always-empty column misleads every reader.
- Readers updated: the ChatGPT connector's selects, output schemas and `/chatgpt` field disclosure
  (`apps/goodparts-web`; the connector is off, GOO-862). The account export serialises whole rows,
  so it stops carrying the empty keys. `sharing-consent.ts`'s consent text still names emotions,
  behaviours, strategies and sensations: it now over-discloses, and is left for a consent-text
  revision rather than edited in place.

## 2026-10-02 — Mood score has a defined scale; mood labels are lowercase (GOO-930)

- `mood.score` had no definition, so the models disagreed: DeepSeek V4 scored intensity
  ("exhausted 8") and Bedrock DeepSeek V3.2 scored how good the mood was ("content 8"). Every trend
  across the 2026-09-26 switch was wrong.
- `analyze.ts`: `MOOD_SCALE_GUIDE` in SYSTEM defines the score as valence, 1 (very low) to 10 (very
  good), 5 neutral or mixed, not intensity. `parseMoodScore` keeps a whole number in 1-10 and
  rejects anything else to null (no longer a default 5): another scale clamped would be a confident
  wrong number. `normalizeMoodLabel` lowercases, trims and caps `mood_primary` at 40 characters.
- `forecast.ts` tells its model the scale and shows scores as `N/10`.
- The eval mirror `evals/analyze.prompt.js` carries the guide (held by the sync test).
- Backfill: Nick approved option A on 2026-10-02 (null the legacy scores, lowercase the existing
  labels). It ships as a second PR AFTER this worker is deployed, with an explicit cutoff, so rows
  the old worker writes between merge and deploy are not left on the old scale.

## 2026-10-02 — Analyze keeps a part the user names in their own words (GOO-928)

- The bug: a part the user named themselves was merged into an existing part with a different
  name. The analyze prompt told the model to reuse an existing part's exact name "when this
  entry refers to that same part", and its only example taught folding a differently named
  judging voice into a roster name. The model answered with the roster name, `reconcile_part`
  matched it exactly, and the entry was linked to the old part. No second part ever existed,
  so detect-duplicates and detect-rename-candidates had nothing to flag.
- Prompt (`stages/analyze.ts` SYSTEM, mirrored byte for byte in `evals/analyze.prompt.js`):
  reuse a roster name only when the entry clearly identifies that part; a part the user names
  differently is a new part, and a shared role does not make two parts the same. One example
  to reuse and one to keep separate replace the old one-sided example. A part the user does
  not name still reuses the existing part it plainly is. The EXISTING PARTS header says the
  same. New optional `userLabel`: the name the user called the part, never a verb or a
  description.
- Guard (`upsertParts`): when the model returns a roster name (or alias) and `userLabel` names
  a different part (`labelOverridesRosterName`), the part is reconciled under the user's
  label. Two names are the same part when either one's distinguishing words contain the
  other's or they share the head noun, after dropping determiners, possessives, "part",
  "voice", "inner" and "internal", and comparing suffix-stripped stems: "my inner critic",
  "the harsh critic" and "the people pleaser" reuse "The Critic" and "The Pleaser", while
  "the perfectionist" does not become "The Performer" (a shared prefix is not a shared word).
  A label that reads as a clause or runs past three distinguishing words ("the voice that
  kept nagging") is not a name and never overrides. An overriding label resolves first to a
  roster part it names, by name or alias ("my critic" is "The Critic" when that exists),
  and otherwise becomes "The <label>" without its possessive. When that creates a new part,
  analyze queues a part `disambiguate` prompt in detect-duplicates' shape (roster part
  first, no `suggestedName`, `payload.source = 'analyze_user_label'`), skipped when the
  pair is already open.
- Tests: `analyze-user-label.test.ts` (the regression plus no-over-correction guards),
  `analyze-user-label.integration.test.ts` (real `reconcile_part`, the prompt insert, re-run
  idempotence), and `analyze-prompt-sync.test.ts` (the new rule, the roster user turn).
- Eval: `part-identity.eval.yaml` on deepseek.v3.2. The pre-fix prompt folded the inner-critic
  case in 4 of 9 runs. With the fix, all 5 cases passed in 4 of 4 runs, including two guards
  that an unnamed or shortened mention still reuses. After review, three more cases (a
  perfectionist beside The Performer; "my inner critic" and "my inner editor" as reuse
  guards) and the whole file passed 16 of 16 (8 cases x 2 runs).
- Found on the way, not fixed here: detect-duplicates, detect-person-duplicates,
  detect-rename-candidates and suggest-prompts bind `payload` with a bare `::jsonb`, which
  stores a JSON string scalar. Every payload-bearing prompt in prod is a string (read-only
  count), so the app's `toPayload` drops `suggestedName`. The new insert uses `::text::jsonb`.
- Not fixed here: the suggest-parts prompt (`part-suggestions/prompt.ts`) and detect-persons
  still tell the model to reuse an existing EXACT name, with no label check. The impact is
  lower (the user reviews every suggestion before it lands); it needs its own issue.
- detect-duplicates no longer deletes analyze's question. Its replace of the open part
  `disambiguate` slice (now `replaceOpenPartDisambiguations`) keeps rows whose
  `payload->>'source'` is `analyze_user_label`, and it skips inserting a pair that is already
  open in either order, so a pair both stages flag stays one question. Before this, a
  detect-duplicates confirmation later in the same pipeline run wiped analyze's prompt and
  silently undid "ask instead of merge". Covered by
  `detect-duplicates-keeps-label-prompts.integration.test.ts` (failed before the change).
- Existing data is not repaired. A re-run of an entry does not remove its old `entry_parts`
  row, so deploying this does not undo a fold that already happened. The one known case is on
  the owner's scripted test account (one `entry_parts` row and one frequency count on the
  roster part); repairing it is an operator action, if wanted.

## 2026-10-02 — Synthesize reads the written date under its own owner (GOO-927 follow-up)

- The written-date read #795 added to `synthesize-memory.ts` is now owner-scoped
  (`and user_id = ctx.userId`) like the summary and recent reads beside it, so an entry a claim has
  moved to another account yields no date instead of crossing owner scopes (Copilot on #795).
- `synthesize.eval.yaml` fixtures carry `created_at` for the latest and recent entries, as production
  sends them, so the eval no longer labels every latest entry an undated import; the prompt-sync
  fixture holds both the dated and the undated branch.

## 2026-10-02 — Reflect and synthesize prompts date the current entry (GOO-927)

- The reflect prompt listed earlier entries with their written dates but never said when the
  current entry was written, so the model guessed: an entry from three minutes earlier became
  "your entry from yesterday". Synthesizing had the same gap: its echoes were dated, the latest
  and recent entries were not.
- `worker/src/stages/writtenDate.ts`: `writtenDate()` and `UNDATED_ENTRY`, shared by both stages.
- Reflect: the user turn opens with `THIS ENTRY WAS WRITTEN ON:` (retrieval's effective date,
  `coalesce(occurred_at, created_at)`, or "no date" for an undated import). SYSTEM says to refer to
  an earlier entry by its date or as "an earlier entry", never with relative time unless the dates
  make it exact.
- Synthesize: the latest entry gets a `- Written:` line read with the same expression, recent
  entries are dated, and SYSTEM bans "yesterday", "today" and "last week", since insights stay on
  screen for days.
- Eval mirrors and sync tests follow; `reflect-entry.eval.yaml` gains a same-day echo case.
  Takes effect on the next worker deploy.

## 2026-10-02 — Operator deletion on a rights request: operator_delete_account (GOO-895, GOO-668 C7)

- The gap: a deletion done from the dashboard (Delete user, `auth.admin.deleteUser`) is a plain
  `delete from auth.users`. Its triggers fire (vendor erasure, queue purge, withdrawal and consent
  history), but `register_goodparts_residue` never runs, so leftover audio and AssemblyAI
  transcripts go unrecorded, `llm_calls` is orphaned, and nothing ties the deletion to the request.
  `operator_delete_account_test.sql` part A pins this.
- `20261002000010_operator_delete_account.sql`:
  - `delete_account_core(uid)`: `delete_account`'s destructive steps, unchanged and in the same
    order (lock, `register_goodparts_residue`, `llm_calls` purge, residue count, `auth.users`
    delete), behind its own `operator_only` guard: a caller other than the operator may only name
    their own uid, whatever the grants say. No API role may execute it, service_role included,
    and its revoke follows its create directly. `delete_account()` keeps its
    caller checks (uid, `assert_expected_caller`, lock) and returns the core's count; its ACL and
    return value are unchanged.
  - `rights_requests.deletion_executed_at`, with a NOT VALID CHECK (delete requests only, not
    before receipt).
  - `operator_delete_account(p_uid, p_received_at, p_note, p_handled_by, p_ref, p_channel,
    p_auth_method, p_authenticated_at, p_requester_email)`, SECURITY DEFINER, 60s, EXECUTE for
    service_role only, and `operator_only` (42501) for any caller with an `auth.uid()`, a JWT role
    other than service_role, or the anon or authenticated database role. `auth.uid()` alone missed
    the anon key, which carries no sub. With `p_ref` it executes a recorded `delete` request
    (authenticated, unanswered, already bound to this account, same receipt): an unbound request
    is refused (`rights_request_account_unbound`), never bound to the typed uid, and the note is
    appended to the recorded one. Without `p_ref`, it records one through
    `operator_record_rights_request` (channel `email`/`web`, `in_app_code` or `email_match`,
    explicit receipt, authentication not before receipt); `email_match` needs `p_requester_email`
    equal to the account's email, so a mistyped uid is refused and an account with no email
    cannot be matched. It then runs the core and sets `deletion_executed_at`, in one
    transaction. A repeat on an executed reference returns the first run (`already_executed`).
    Missing accounts: `account_already_deleted` when its own RevenueCat erasure row exists,
    otherwise `account_not_found`.
- Decisions: the issue says `kind='deletion'`; the CHECK's value is `delete`. "Outcome" is
  recorded as `deletion_executed_at`, never `outcome='fulfilled'`: the runbook answers a delete
  request only after the vendor check, at least 15 minutes later. Recorded in ADR 021 D2.
- `tests/operator_delete_account_test.sql` (81): the gap; parity with `delete_account` (register,
  inbox kinds, `llm_calls`, residue, withdrawal-history path, bystander); the record in both modes
  and the repeat; every refusal, with nothing written (an unbound request, an email that does not
  prove the uid, an account with no email, an executed reference repeated with another uid);
  grants (anon, app session, connector token, the core closed to service_role); `operator_only`
  under an accidental grant to authenticated, a connector token or anon, for the wrapper and the
  core; the appended note; one shared core. Mutants that drop either guard, the unbound check or
  the email comparison each fail it.
  `deletion_register_test.sql` now reads the residue order through the core.
  `client_grant_surface_test.sql` needs no new rows: neither function has a client grant.
- `apps/goodparts-web/GOO-654-LAUNCH.md`: step 5 and the in-app section name the function, and
  step 5 leaves the audio and transcript erasure to the drain; new "Deleting an account on a
  request" with linking the request first, both call forms, the vendor wait, a re-run on a
  `40P01` deadlock (an anonymous claim source being claimed concurrently, a cycle
  `delete_account` and the dashboard path share), what is not reached (Firebase, unclaimed
  anonymous journals, processors, backups) and the error table.
- Not changed: service_role still holds EXECUTE on `register_goodparts_residue`
  (`20261002000006` revoked only the client roles). It only inserts register rows; a follow-up
  can close it.

## 2026-10-02 — Account export read from the server: export_account_data() (GOO-892, GOO-668 C4)

- `20261002000009_export_account_data.sql`: `export_account_data()`, SECURITY DEFINER, STABLE,
  `search_path = ''`, `statement_timeout = 30s`, EXECUTE for `authenticated` only (an anonymous
  session included; `anon` and PUBLIC hold nothing). It returns one jsonb document for
  `auth.uid()`: format name and version, the account (id, created_at, is_anonymous, email,
  phone), the profile with its subscription state, and every row of entries, entry_imports,
  entry_parts, entry_persons, parts, persons, part_relationships, part_merge_history,
  part_depth_consents, part_visits, part_suggestions, insights, insight_entries, insight_parts,
  prompts, forecasts, memory, the account's own parts_knowledge_base rows, reflections,
  meditation_sessions, shanks_reflections, shanks_meditation_sessions, processing_withdrawals,
  rights_requests, security_notice_acks and consents, plus Simple Rituals' rituals, completions and
  profile (below). It asserts the expected caller, refuses a
  ChatGPT connector token (`export_refused_for_connector`, 42501) and a session whose account is
  gone (`account_claimed`).
- Left out of each row: the embedding columns (also inside merge snapshots), `profiles.fcm_token`,
  the operator's `processing_withdrawals.note`, and the consent ledger's evidence, client key and
  account ids. A privacy request carries exactly the fields `my_rights_requests()` returns (no
  note, reasons, `handled_by`, `auth_method` or account id, and no 50-row cap); a security notice
  ack carries the notice id (its version: published text is never edited), app, title and
  `acked_at`, with acks carried from a claimed anonymous journal flagged `carried`. The consent
  history is read whole, own rows and rows carried from claimed anonymous journals (flagged
  `carried`), with no cap: `my_consents()` stops at 100 rows (decision 023, the
  item carried over from GOO-893).
- Simple Rituals: `export_account_data_simplerituals(p_uid)` (no client grant) reads
  `app_simplerituals.rituals`, `completions` and `profile`, which only production has
  (apps/simplerituals/supabase/migrations, GOO-848), the way `delete_app_data_simplerituals`
  deletes them: only when `to_regclass` finds all three, with fixed EXECUTE statements and the uid
  as a parameter. Without the schema the `simplerituals` section is empty lists and a null profile.
- `tests/export_covers_every_account_table_test.sql` (7): every table with a foreign key to
  auth.users, or a uuid `user_id` / `*_user_id` / `account_uid` column, is exported or excluded
  with a reason; the function reads every exported table outside comments; every vector column on
  an exported table is dropped by name; a new account table fails the guard. It creates
  `app_simplerituals` in its transaction, so the three tables are checked like any other.
- `scripts/account-export-scope.test.mjs` (4): every table an `apps/*/supabase/migrations` file
  creates with a key to auth.users is read by the newest `export_account_data_<app>` by that key,
  called from `export_account_data`, and listed in the pgTAP guard's `_exported`.
- `tests/export_account_data_test.sql` (34): two accounts with a row in every exported table;
  neither's export contains any id, uid or text of the other's; 106 consent rows exported past the
  100-row cap; the privacy request and notice ack fields, with operator fields never exported;
  Simple Rituals empty without its schema, and with it the caller's rows only; what is dropped;
  the refusals and grants. `client_grant_surface_test.sql` lists
  the function.
- GOO-544 fixed the app export's copy and uid; this is the completeness half it left open.

## 2026-10-02 — Withdrawals of consent are per app (GOO-836, ADR 021 D3)

- `20261002000008_withdrawals_by_app.sql`: `processing_withdrawals.app` (NOT NULL DEFAULT
  `goodparts`, CHECK on the four registry keys, validated) and
  `rights_request_withdrawal_history.app` (the same). The unique active index is now
  `processing_withdrawals_active_app_scope (user_id, app, scope) where reinstated_at is null`;
  `processing_withdrawals_active_scope` is dropped last in the file, after every body that
  inferred it is replaced. Production held no withdrawal rows, so the default is the backfill.
- The old signatures mean GoodParts and keep their grants: `has_withdrawn_processing(uuid, text)`
  (about twenty SQL gates and recall-answer), `withdraw_account_processing(text)`,
  `reinstate_account_processing(text)`, `current_processing_withdrawals()` and
  `active_processing_withdrawals(uuid)`. Shipped app bundles and the web connector need no change.
- New, for `authenticated`: `withdraw_account_processing(text, text)`,
  `reinstate_account_processing(text, text)` (replays GoodParts' queues only for a GoodParts
  collection reinstatement), `current_processing_withdrawals(text)` and
  `active_processing_withdrawals(uuid, text)` (both add `app`), `withdraw_processing_all_apps(text)`
  (one row per app) and `processing_withdrawn_for_me(text, text)`. Internal:
  `has_withdrawn_processing(uuid, text, text)`. Each refuses an unknown app with 22023
  `unknown_withdrawal_app`.
- `operator_withdraw_account_processing` gains a required `p_app` (a registry key or `all`) and the
  four-argument form is dropped; `GOO-654-LAUNCH.md` has the call. An unscoped emailed request is
  `all`.
- BecomingOne and Shanks: restrictive `<table>_insert_collection_withdrawn` and
  `<table>_update_collection_withdrawn` on `reflections`, `meditation_sessions`,
  `shanks_reflections` and `shanks_meditation_sessions` refuse (42501) a new row or an edit while
  the caller has withdrawn collection in that app. SELECT and DELETE stay open.
- Consent ledger: `stamp_consents_on_withdrawal` stamps only the withdrawal's app; `grant_consent`
  refuses, and checks for a superseding withdrawal, in its own app only; `revoke_consent` withdraws
  the app it names; a claim stamps a carried grant only for a destination withdrawal of its app.
- `claim_anonymous_data` matches and re-creates withdrawals on `(app, scope)`, restated from
  `20261001000003` with only those lines changed; `retain_withdrawal_history_on_user_delete`
  copies `app`.
- `delete_app_data(p_app)` is unchanged and deletes no consent or withdrawal row: deleting a
  withdrawal would lift that app's gate. pgTAP proves both apps' rows survive and each gate still
  refuses.
- Worker: every read of `processing_withdrawals` names `app = 'goodparts'`
  (`withdrawalGate.ts`, `db.ts`, `recallEvidence.ts`), held by
  `withdrawal-reads-are-goodparts.test.ts`, so another app's withdrawal neither stops a GoodParts
  entry nor is stamped `effective_at` by the confirming pass. Deploy only after the migration is
  live; until then the old revision over-refuses (safe) but its confirming pass would stamp
  non-GoodParts episodes, so record none until the new revision serves.
- Tests: `withdrawals_by_app_test.sql` (110); `client_grant_surface_test.sql` gains the six doors
  and eight policies; the operator calls in three suites pass `p_app`. Review mutants are covered:
  a Shanks-only withdrawal refuses Shanks inserts and edits and admits BecomingOne's and
  GoodParts', each policy's `WITH CHECK` is held to its own app, and a claim with BecomingOne
  active on both sides (and claim 7's dates) proves an anonymous episode is absorbed only into the
  destination's episode of the same app, never back-dating another app's.
- `rights_request_withdrawal_history.superseded_by_deletion`'s comment says the flag separates
  verified from unverified for GoodParts rows only; other apps' active episodes are always
  flagged, though BecomingOne's and Shanks' RLS gates applied synchronously.
- Not closed: Simple Rituals has no Supabase gate (data in Firebase), and the shipped BecomingOne
  build's Firestore reflection sync is outside the new policies, so a `simplerituals`,
  `becomingone` or `all` withdrawal needs a hand-stop in Firebase (`GOO-654-LAUNCH.md`). For the
  same reason `withdraw_processing_all_apps` and `withdraw_account_processing(scope,
  'simplerituals')` are not to be offered by a client yet (their comments say so). Other apps'
  `effective_at` stays null; BecomingOne and Shanks clients see a raw 42501; `p_app` is
  client-supplied until GOO-857.
- Shipped GoodParts bundles labelled their privacy controls "Account-wide"; once this applies,
  their `withdraw_account_processing(scope)` withdraws GoodParts only. Enforcement is unchanged
  (every gate already read GoodParts), but the ledger no longer stamps other apps' grants. The
  OTA with the "GoodParts controls" copy ships with this change: publish it promptly after merge
  and confirm it with `eas workflow:runs`.
- Ordering: this lands before GOO-892, which was renumbered to `20261002000009` so it sorts after
  `20261002000008`. No migration uses `20261002000007`.

## 2026-10-02 — Per-app deletion: `delete_app_data(p_app)` (GOO-835)

- `20261002000006_delete_app_data.sql`: `delete_app_data(p_app text) returns jsonb`, SECURITY
  DEFINER, granted to `authenticated` only (anonymous sessions included). It refuses no user
  (28000 `not_authenticated`), a connector token carrying `client_id` (42501
  `oauth_client_refused`) and any app outside the registry (22023 `unknown_app`), asserts the
  expected caller, takes `lock_account_for_write`, refuses an account claimed away while it waited
  (`account_claimed`), and dispatches to one private function per app. Returns
  `{"app", "rows": {"<table>": n}, "residue": n}`; a second call returns zero counts.
- Never deletes `auth.users` or a shared row: profiles, rate limits, store events, withdrawals,
  claimed analytics and RevenueCat ids, consents, security notice acks, rights records, the
  erasure register and inbox, merge claims. Only `delete_account` removes those; it is unchanged
  in scope, and its residue rows now also carry the `entry_id` anchor.
- The shared profile's GoodParts-only markers, `prompts_seeded_at` and `last_forecast_notified`,
  are reset by a GoodParts delete, so `seed_prompts` seeds a returning user again;
  `trial_entries_used` is a quota and is kept. `residue` counts only GoodParts' own kinds
  (`storage_object`, `assemblyai_transcript`, `assemblyai_upload`); the other apps return 0.
- Worker: a post-enrichment run in flight when the delete commits no longer writes forecasts,
  memory, insights, prompts or `llm_calls` for the deleted journal. `stages/entry-alive-fence.ts`
  takes `lock_account_for_write` in each write's transaction and writes only while the run's entry
  still exists under the user; forecast, synthesize-memory, suggest-prompts, the three duplicate
  and rename detectors, and `recordLlmCall` use it. Takes effect with the next worker deploy.
  An in-flight `seed_prompts` run is not fenced (onboarding answers, not journal data).
- GoodParts: registers leftover `entry-audio` objects and AssemblyAI transcripts in
  `deletion_register` (now with `entry_id`), purges the pgmq queues for the user before deleting
  entries, then deletes children before parents across all 22 GoodParts tables plus `llm_calls`.
  The residue inserts moved into `register_goodparts_residue(uid)`, which `delete_account` now
  calls; production's `delete_account` source was checked equal to `20260920000002` first.
- Vendors: PostHog and RevenueCat are not erased by a per-app delete and go with
  `delete_account`. The app caches the analytics id for the session and PostHog's SDK keeps the
  identified id, so an erased person would be recreated; the RevenueCat subscriber is the
  account's purchase history and entitlement.
- BecomingOne (`reflections`, `meditation_sessions`) and Shanks (`shanks_*`): their two tables
  each. Simple Rituals: `app_simplerituals.*` when that schema exists (production only until
  GOO-848), zeros otherwise. Firebase data is not reached (BOI-22, SAT-118, SIM-232).
- `manifests/account-deletion-scope.json`: each app gains `key` (the consent registry's
  vocabulary); GoodParts gains `nonFkColumns` (`llm_calls`), the account gains `nonFkColumns`
  (the six FK-less records). The app copy is regenerated; the dialog copy is unchanged.
- `tests/delete_app_data_covers_every_account_table_test.sql` (10): every FK column to
  `auth.users` and every table column named like a user key (`user_id`, `uid`, `account_uid`,
  `user`, as a word) outside the platform schemas is assigned once
  (`claimed_revenuecat_customers.app_user_id` joins the account); each app's function deletes its
  columns and no shared, retained or other app's table; one function per registry key;
  self-tests for a new FK, a new soft reference and one under another name and schema.
  `tests/delete_app_data_test.sql` (54): per-app isolation, owner isolation, residue (GoodParts'
  kinds only), queues, no vendor rows, counts, idempotence, the profile markers reset and reseeding,
  Simple Rituals with and without its schema, every refusal, anonymous sessions, a claimed-away
  account, and `delete_account` unchanged. The lock is checked there only structurally; the
  worker integration suite (`delete-app-data-race.integration.test.ts`) proves it in two real
  sessions: the delete waits on a held account lock, refuses `account_claimed` when a claim of the
  anonymous account commits while it waits, and deletes the rows a claim moves into the
  destination while the destination's delete waits. The same file runs forecast, memory and
  prompt stages with the delete committing during the model call.
  `client_grant_surface_test.sql` lists `delete_app_data(text)`.
- `scripts/account-deletion-scope.test.mjs`: the manifest keys equal the
  `consent_disclosures_app_check` literals (read from the newest migration that defines it), the
  pgTAP assignment equals the manifest, and Simple Rituals' function deletes each of its columns.

## 2026-10-02 — The ChatGPT connector's sharing disclosure is registered (GOO-917)

- `20261002000005_chatgpt_sharing_disclosure.sql` seeds `('sharing', 'goodparts', '2026-10-01',
  a6f7a583…a718, '2026-10-01 23:59:42+00')` in `consent_disclosures`: the hash of the OAuth
  consent page's sharing text, published at the commit that set it (63f95161, #765). One
  idempotent insert.
- `manifests/consent-disclosures.json` carries the row (held to the seed by
  `scripts/consent-disclosures.test.mjs`); the app's generated copy is regenerated.
- pgTAP `consents_sharing_disclosure_test.sql`: the seed, a grant on `web_oauth_consent` keyed by
  the authorization id, its idempotent retry, and a mismatched hash refused.
- Decision 023's follow-up note now records that the web records the grant.

## 2026-10-02 — Migration drift check reads production through the read-only endpoint (GOO-923)

- `scripts/check-migration-drift.mjs` no longer runs `supabase migration list`. That command
  creates a temporary login role through the Management API before it lists anything, which is a
  write; the new read-only `SUPABASE_ACCESS_TOKEN` refused it and run 37026334620's "Check drift"
  step failed with `Could not list migrations — the schema was NOT verified. Initialising login
  role...`. It now selects `version` from `supabase_migrations.schema_migrations` through
  `POST /v1/projects/{ref}/database/query/read-only`, reusing `readOnlyQuery` from
  `check-grant-drift.mjs`, and takes `--project-ref`. The diff, its messages and exit codes are
  unchanged (local-only = pending apply, remote-only = applied by hand, 1 on either or when
  production cannot be read). A row without a 14-digit `version` fails the check rather than
  being skipped.
- `scripts/check-migration-drift.test.mjs`: fixtures for in sync, both directions, no token or
  ref, HTTP failure and an unreadable migrations directory; asserts the only request is one POST
  to the read-only endpoint, that the source spawns no CLI and holds no URL or method of its own,
  and that the token appears in no output or error.
- `backend-migration-drift.yml`: the Check drift step passes `--project-ref`. The Setup Supabase
  CLI and Link project steps are removed; no step used them after this change. Verified by hand
  against production with a read-only path: `Repo and production agree — 146 migration(s) applied.`
- `docs/ci-migration-drift.md`, `CLAUDE.md`: how the check reads production, that a read-only
  token is enough, and the new invocation.

## 2026-10-02 — ChatGPT connector tokens refused on BecomingOne and Shanks history (GOO-834)

- `20261002000004_connector_tokens_refused_on_meditation_tables.sql`: a RESTRICTIVE policy
  `<table>_no_oauth_client`, FOR ALL TO authenticated, USING and WITH CHECK
  `(select auth.jwt() ->> 'client_id') is null`, on `reflections`, `meditation_sessions`,
  `shanks_reflections` and `shanks_meditation_sessions` (ADR 021 D4). The first restrictive
  policies in the repo; the migration header sets the pattern (naming, FOR ALL, both clauses,
  scalar subselect, why restrictive rather than editing owner_all).
- Measured before the fix on a scratch stack with a connector token minted through the real
  authorize, consent and `/oauth/token` flow: select, insert, update and delete all succeeded on
  all four tables for the user's own uid. After: select and update/delete touch 0 rows, insert is
  42501. Password and anonymous sessions carry no `client_id` and are unchanged. A connector
  refresh token keeps `client_id` through `/oauth/token` and is refused (`invalid_client`) by
  `/auth/v1/token`, so it cannot be traded for a session-shaped token.
- `tests/connector_tokens_refused_on_meditation_tables_test.sql` (46): every operation on every
  table with and without `client_id`, a JSON-null `client_id`, and the owner policy still
  enforced for the session. A bare UPDATE and DELETE per table (no WHERE, no RETURNING, so no
  SELECT policy applies) pins the UPDATE and DELETE clauses: a SELECT+INSERT-only restrictive
  mutant passed the 38-test version and fails this one. `client_grant_surface_test.sql` lists the four restrictive policies.
- Not changed, reported: `claim_anonymous_data` is the one SECURITY DEFINER function touching
  these tables and has no `client_id` check (it needs a merge-claim token and reads nothing
  back); ADR 022's RPC guards (GOO-857) cover it. Several client-callable definer RPCs on rights,
  consent and deletion (`delete_account`, `withdraw_account_processing`, `grant_consent`,
  `revoke_consent`, `submit_rights_request`, `ack_security_notice`) also accept a connector token; same follow-up.

## 2026-10-02 — Guard against prod Auth config sync, track local-vs-prod auth drift (GOO-922)

- `scripts/check-no-remotes.mjs` (+ `.test.mjs`): fails if `supabase/config.toml` declares any
  `[remotes]` table, `[remotes.*]` table or `remotes` key, in any TOML spelling. A remote is what
  makes the GitHub integration apply config.toml's local `[auth]` to that project on merge; for
  production that would turn off Apple sign-in, anonymous sign-in and the OAuth server. Runs
  unguarded in the required `ci` job next to check-auth-config, and in backend-scripts.yml.
- `supabase/manifests/auth-config-drift.json`: the 13 intentional `[auth]` differences between
  config.toml and production, each with its TOML key, API field, both values and a reason
  (verified by a read-only GET on 2026-10-02). #783 listed 12; the 13th is
  `auth.email.enable_confirmations` (local off, production on). Five reasons read "unknown —
  confirm with owner": email OTP length, email cooldown, TOTP MFA enroll and verify (two
  entries) and email confirmations.
- `scripts/check-auth-drift.mjs` (+ `.test.mjs`): reads production's `config/auth` and
  `branches` (GET only, no write path, asserted by its test), maps 45 config.toml `[auth]` keys
  to API fields, and fails on undocumented drift, a stale manifest entry, an unknown `[auth]`
  key, a compared API field missing from the response (else it would read as an empty value
  and compare equal), or production no longer being the default branch on `main`. Secret-named fields print as
  `<redacted>`; `env()` values are never read. Runs daily in `backend-migration-drift.yml` with
  the existing `SUPABASE_ACCESS_TOKEN`; its fixture tests run in backend-scripts.yml.
- The GitHub integration's own settings (deploy to production, branching, config sync) are not
  readable through the Management API with a token; GOO-922 records what was tried.
- `scripts/toml-config.mjs` decodes basic-string escapes in quoted keys (`"\u0072emotes"` is
  `remotes`), so neither guard can be walked past by an escaped spelling.
- `docs/ci-migration-drift.md`: what to do when the auth drift check fires.
- No production change.

## 2026-10-02 — SMS confirmations on in config.toml, with a CI guard (GOO-828)

- `supabase/config.toml`: `[auth.sms] enable_confirmations = true`. With it off,
  `updateUser({ phone })` sets `phone_confirmed_at` without an OTP, so any session could claim a
  number (ADR 021). Production already has `sms_autoconfirm = false` (D14e, re-read 2026-10-02),
  so this brings the repo in line with production.
- `scripts/check-auth-config.mjs` (+ `.test.mjs`): fails unless that key is `true`, whatever the
  SMS signup and provider settings; when it is off it also names SMS signup and any enabled
  `[auth.sms.<provider>]`. Missing, non-boolean or duplicate values fail closed, and a line
  inside a multi-line string or array is never read as an assignment. The test runs
  the real tree and a flipped copy through the CLI. The required `ci` job runs it unguarded, so
  a flip cannot merge while only the optional Scripts check is red; backend-scripts.yml runs it
  too. A `[remotes.<name>.auth.sms] enable_confirmations` override other than `true` also
  fails, since `[remotes]` is the spelling the integration applies to a remote.
- The TOML reader honours `\"` escapes inside basic strings, so a `#` or `[` after one is not
  misread.
- The TOML reader from `check-supabase-config.test.mjs` moved to `scripts/toml-config.mjs` so
  both checks read the file the same way.
- Prod impact of merging: none on auth. The Supabase GitHub integration deploys migrations,
  functions and Storage buckets on merge and ignores `[auth]`; there is no `[remotes]` block.
- Local: a scratch stack starts with confirmations on and SMS off; `PUT /user {phone}` is
  refused ("Unable to get SMS provider") instead of confirming the number.

## 2026-10-02 — In-app security notice channel (GOO-913)

- `20261002000003_security_notices.sql` (breach runbook Gap 1, GOO-903):
  - `public.security_notices`: title, body, severity, an optional link restricted to
    `goodparts.ai` and `feelingmindful.com`, a start and end window, and created, published and
    retired stamps. A partial unique index allows one live (published, not retired) notice per
    app. Published text is never edited; a correction is a retire and a new notice.
  - `public.security_notice_acks`: `(notice_id, user_id)` unique, `was_anonymous` at ack time,
    `carried_to` and `account_deleted_at`. No FK to `auth.users` (the `consents` reason): the
    BEFORE DELETE trigger `retain_security_notice_acks_on_user_delete` links a claimed anonymous
    journal's acks to the claiming account, and stamps any other deletion.
  - Both tables are RLS on with no client privilege; service_role has SELECT only.
  - `current_security_notice(p_app)` and `ack_security_notice(p_notice_id)` for authenticated
    (anonymous sessions included): the account is `auth.uid()`, and both assert the expected
    caller. `ack_security_notice` refuses a notice whose `starts_at` is still ahead, so no ack
    predates delivery; a retired or ended notice still accepts a late offline ack.
    `operator_create/publish/retire_security_notice` for service_role, each revoked from clients
    right after it is created. Publishing refuses a notice whose `ends_at` has passed.
  - `security_notices_guard_published` (BEFORE UPDATE): a published notice's text and window are
    fixed even for the table owner, and a retirement cannot be rewritten.
  - Ack rows have no owner-set retention yet; the runbook's six years is the incident record's
    period, and the runbook says when ack rows may be purged.
  - Push is not here: it needs a worker deploy (GOO-920).
- pgTAP: `security_notices_test.sql` (69). `client_grant_surface_test.sql` lists the two client
  RPCs, `rights_requests_test.sql` lists the new auth.users delete trigger, and
  `claim_covers_every_account_fk_test.sql` names the unkeyed `security_notice_acks.user_id`.
- `manifests/account-deletion-scope.json`: `why` names `security_notice_acks` among the records
  that outlive the account; the app's copy is regenerated.

## 2026-10-02 — Rights-request rehearsal fixes (GOO-912)

- `20261002000002_rights_rehearsal_fixes.sql`, from the 2026-10-02 production rehearsal (GOO-668):
  - `submit_rights_request` refuses a caller whose `auth.users` row is gone with 28000
    `account_deleted` when the account was deleted, and `account_claimed` when it was claimed.
    A deletion always registers the account's own RevenueCat customer under its own uid
    (`vendor_erasure_inbox`, then `deletion_register`). The claim handoff never does, and a
    claimed source whose destination is deleted later is registered under the destination's
    uid. If neither row is there it falls back to `account_claimed`. The function is restated
    from production with only this change. The other write RPCs keep `account_claimed`.
  - `rights_request_withdrawal_history.superseded_by_deletion` (boolean, default false) is set
    by `retain_withdrawal_history_on_user_delete` when the episode was still in force
    (`reinstated_at` null) and unverified (`effective_at` null) at deletion, for example
    `operator_withdraw_account_processing` followed by deletion before the drain stamped it.
    `effective_at` is not stamped, because it means verified enforcement and nothing verified
    it. A NOT VALID CHECK keeps the flag consistent with the timestamps. Existing rows are
    backfilled; production has one, from the rehearsal.
- pgTAP: `in_app_rights_requests_test.sql` (61) now tests a real claim handoff for
  `account_claimed`. It adds a self-delete and an operator removal (after admission to the
  register) for `account_deleted`, and a claimed source whose destination is deleted later.
  `rights_requests_test.sql` (128) adds the flag on every deletion path, the rehearsal's exact
  sequence, and the CHECK.

## 2026-10-02 — The consent ledger (GOO-893, GOO-668 C5)

- `20261002000001_consent_ledger.sql` adds `public.consent_disclosures` (every disclosure by kind,
  app and version, with the sha256 of its text and when it was published; seeded with the
  GoodParts cloud disclosure `2026-10-01`) and `public.consents` (one row per grant). Both are RLS
  on with no client privilege; service_role holds SELECT only. `consents` has no foreign key to
  `auth.users`.
- `grant_consent(kind, app, version, sha256, channel, client_key, granted_at)`: `auth.uid()`,
  expected caller, account lock, account still there; refuses an unknown or retired disclosure, a
  hash mismatch (`disclosure_mismatch`), a version not yet published
  (`consent_disclosure_not_published`), a service-only kind or channel, and a grant while the
  matching scope is withdrawn or older than any withdrawal of it, reinstated or not
  (`processing_withdrawn`). Idempotent on the client key; an existing
  live grant of the same disclosure is returned with its earlier time. `granted_at` is clamped to
  `[published_at, now()]`. Thirty new records a day (`rate_limits` bucket `consents`).
- `revoke_consent(kind, app)`: collection and sharing delegate to `withdraw_account_processing`
  (revoking collection withdraws all processing in every app; its comment says so); other kinds
  are stamped directly. `my_consents(p_expected_uid)`: the caller's rows, live first,
  newest 100, including rows carried from claimed anonymous journals (`carried`), never evidence
  or the client key. The cap is why the GOO-892 export must page or read service-side.
- `stamp_consents_on_withdrawal` (AFTER INSERT on `processing_withdrawals`) revokes the matching
  live rows, the account's own and those carried to it, for every app until GOO-836 adds an app to
  withdrawals. `retain_consents_on_user_delete` (BEFORE DELETE on `auth.users`) links a claimed
  journal's rows to the destination (revoked at once if the destination has withdrawn their scope),
  or stamps a deleted account's rows `account_deleted` and nulls SMS evidence, including a claimed
  journal deleted with no destination session. Both best-effort.
- `manifests/consent-disclosures.json` and `scripts/consent-disclosures.test.mjs`; the manifest is
  copied to the app by `scripts/generate-app-contracts.mjs`. `account-deletion-scope.json` names
  `public.consents` among the records that outlive the account.
- pgTAP: `consents_test.sql` (72); `client_grant_surface_test.sql` lists the three RPCs;
  `rights_requests_test.sql` knows the new auth.users trigger; the FK guard's header names the
  table. Decision 023.

## 2026-10-01 — Requesters file and read their own rights requests in the app (GOO-668 C3)

- `20261001000008_in_app_rights_requests.sql` adds `submit_rights_request(p_kind)`. It files a
  request for `auth.uid()` (null refused with `not_authenticated`; a stated expected caller that
  disagrees is refused with `session_mismatch`) through `operator_record_rights_request`, as
  channel `in_app`, auth method `session`, authenticated at receipt. It then stamps
  `acknowledged_at = received_at`, because the app's receipt screen is the acknowledgement, so
  the deadline report no longer lists it under `acknowledge`. It returns `{ref, kind,
  received_at, acknowledged_at, ack_due_at, due_at}`. Kinds are access, export, delete, correct,
  withdraw and appeal; `other` stays operator-only.
- Five a day per account in `rate_limits` (bucket `rights_requests`). The sixth raises
  `rights_request_rate_limited` (P0001), which rolls back its own increment and stores nothing.
- The submit takes `lock_account_for_write(v_uid)`, the key `claim_anonymous_data` takes, so
  its rate-limit write cannot land between the claim moving the bucket and deleting it. A
  submit after the claim deleted the account raises `account_claimed` (28000) and stores
  nothing; the app reads it as the account having changed.
- `my_rights_requests()` returns the caller's newest 50 requests from any channel: reference,
  kind, channel, receipt, acknowledgement, the effective due date (the extended one once
  extended), `extended`, and the response and appeal times and outcomes. It never returns the
  note, the reasons, `handled_by`, `account_uid` or `auth_method`.
- Both are `search_path = ''` and EXECUTE for `authenticated` only. An anonymous session is
  `authenticated`; the `anon` role (no JWT) gets nothing. `client_grant_surface_test.sql` lists
  both.
- Not covered: a request filed from an anonymous journal that is later claimed stays under the
  anonymous uid, so the new account's list does not show it. The reference still finds it.
- pgTAP: `in_app_rights_requests_test.sql` (53).

## 2026-10-01 — Rights requests get a restricted record, deadlines and an overdue report; withdrawal history outlives the account (GOO-668)

- `20261001000007_rights_requests.sql` adds `public.rights_requests`, which is service_role only
  (RLS on, no policy, no client grant) and has no FK to `auth.users`. Each row carries an
  `RR-XXXXX-XXXXX` reference (50 random bits, Crockford base-32), kind, channel, account uid,
  authentication method and time, and the timestamps for acknowledgement, extension, response
  and appeal. Its deadlines are generated columns on the Pacific calendar: `ack_due_at` (10
  business days, weekends skipped, holidays not modelled), `due_at` (45 days), `extended_due_at`
  (90 days once extended) and `appeal_due_at` (45 days, MHMD's, stricter than CTDPA's 60). Check
  constraints hold an extension to a reason and to notice given by `due_at`, a refused or
  unverifiable outcome to a reason, and an appeal decision to its written reason. `handled_by`
  names the operator (at most 64 characters), and the note and the three reasons
  (`extension_reason`, `response_reason`, `appeal_reason`) are capped at 500 characters, so a
  pasted thread or journal excerpt is refused. A `withdraw` request is acted on at once through
  `operator_withdraw_account_processing`; its 45-day `due_at` bounds only the response.
- Both tables are locked down straight after `create table`. service_role keeps SELECT only:
  Supabase's default privileges gave it every verb, so the service key could have inserted
  around the RPCs, moved a deadline or truncated the retained history. The identity sequences
  are revoked from the client roles too. A correction is made as postgres from the SQL editor,
  with the old value recorded in the note.
- `operator_record_rights_request(...)` and `operator_update_rights_request(ref, action, ...)`
  are SECURITY DEFINER with `search_path = ''` and service_role EXECUTE only. The update takes
  one action (`authenticate`, `acknowledge`, `extend`, `respond`, `appeal`, `decide_appeal`,
  `note`), refuses a time in the future or before receipt, and refuses any transition the
  process does not allow. `operator_rights_requests_due(as_of)` lists every open request and
  open appeal with Pacific days remaining per deadline, the next deadline and `overdue`.
- `rights_request_withdrawal_history` (service_role only, no FK) and a BEFORE DELETE trigger on
  `auth.users`, `retain_withdrawal_history_on_user_delete`, copy a departing account's
  `processing_withdrawals` episodes: scope, who asked, the timestamps and the deletion path
  (`self`, `operator`, `on_behalf`), never the note. The claim handoff is skipped, because the
  withdrawals were carried to the destination (20261001000003). The trigger is independent of
  the pgmq purge and vendor erasure triggers, swallows its own failure with a warning and always
  returns `old`. Neither new table references `auth.users`, so GOO-827's FK lists and
  `account-deletion-scope.json`'s columns are unchanged; its `why` prose now names both tables
  among the records that outlive the account (app copy regenerated; Expo fingerprint unchanged,
  `01c5b731…`, 286 sources).
- pgTAP: `rights_requests_test.sql` (121) covers grants (service_role read-only included),
  deadline math across weekends, a late Friday and the DST change, every transition and refusal,
  the text caps, the due report, and retention on anonymous, permanent, operator and on-behalf
  deletion, the claim and a consumed claim. It checks that vendor erasure still registers on the
  same delete and that a refused write never blocks a deletion. The full suite has 105 files and
  2089 tests (main: 104 and 1968).
- `apps/goodparts-web/GOO-654-LAUNCH.md` gains the operator runbook. Open owner items: the
  retention period for both tables, and naming them in the privacy policy and deletion copy.

## 2026-10-01 — An operator sweep of an anonymous account erases its PostHog person when nothing live owns it (GOO-882)

- `20261001000006_posthog_orphan_person_on_sweep.sql` adds the kind `posthog_person_if_orphan`
  to `deletion_register` and `vendor_erasure_inbox`. It restates
  `register_vendor_erasure_on_user_delete` from `20261001000005` unchanged except for one new
  branch, which settles GOO-881's "whichever lands second restates" note. An anonymous account
  removed with no JWT and no `account_merge_claims` row registers its analytics id, and every
  `claimed_analytics_ids` id kept against it, under the new kind. The `posthog_person` path is
  unchanged.
- `analytics_ids_owned(text[])` (service_role only) holds the ownership rule: an id is owned
  when it is a live profile's `analytics_id` or a `claimed_analytics_ids` row. Non-uuid ids
  never match and never fail the call. `deletion_register.settled_as` (null or `'covered'`)
  marks a row closed with nothing deleted, so `erased_at is null` keeps meaning "still owed".
- `admit_vendor_erasures()` now admits only `posthog_person` and `revenuecat_subscriber`, so a
  GOO-867-era worker deployed from an older main never reads a kind it cannot erase. New
  `admit_vendor_erasure_kinds(kinds)` is what the worker calls, with the kinds it knows.
- Worker: new `posthog-orphan-erasure.ts` looks the person up by distinct id and deletes it by
  uuid only when no distinct id is owned. The outcome is `erased`, `absent` or `covered`, and
  `covered` goes to `markDeletionCovered`. An answer it cannot judge charges an attempt and
  deletes nothing: several people, no uuid, a person without the swept id, or 100 distinct ids
  or more. Lookup statuses map like RevenueCat's: a 403 suspends only the new kind. A delete
  answering `persons_found: 0` (merged away since the lookup) settles as `absent`.
- **Needs a worker redeploy (goodparts-4b) and `person:read` added to the PostHog key.** Until
  then the new rows wait in the inbox; none is lost. Once the new worker has admitted orphan
  rows, do not roll it back past GOO-882: older workers skip that kind without charging an
  attempt, and enough of them would block the oldest-first batch.
- pgTAP: `vendor_erasure_on_user_delete_test.sql` (73) covers the sweep, the pending-claim and
  no-profile sweeps, an anonymous destination's kept ids, and no orphan row on any other path.
  Its case 7 now really runs without a JWT: Gus's claims had leaked into it. New
  `posthog_orphan_admit_test.sql` (17) covers ownership, admit-by-kind, `settled_as` and
  grants. Worker unit and integration tests cover the drain and the SQL helpers.

## 2026-10-01 — Disclosure tests follow the connector shutdown and the PostHog entry (GOO-862)

- `disclosure-claims.test.mjs` adds four checks:
  - The Supabase entry carries no AI assistant claim.
  - The RevenueCat entry and both pages state the customer delete.
  - The PostHog entry is held to `posthog-erasure.ts`, the app's `posthogConfig.ts`, the
    worker's key mount and `eas.json` (no PostHog keys), and claims no DPA.
  - The Vercel and OpenAI entries and both pages say the connector is unavailable, and the web
    routes are gated by the default-off `MCP_CONNECTOR_ENABLED`.
- `provider-disclosure.test.mjs` no longer exempts the Vercel entry from the "no AI Gateway"
  check.
- `backend-scripts.yml` filters gain the newly read paths.

## 2026-10-01 — The Vercel AI Gateway route is retired (GOO-887)

- Pulled forward from 2026-10-15 after the GOO-862 gate review blocked on it: one env flip could
  still send journal text through the gateway to providers we hold no contract with.
- Worker: `llm/gateway.ts` is deleted, and the factory builds the Bedrock adapter only.
  `LLM_PROVIDER` accepts unset or `"bedrock"`; `"vercel"` stops the boot with a "retired"
  message. `config.ts` drops `AI_GATEWAY_API_KEY`, `AI_GATEWAY_BASE_URL` and the gateway model
  defaults. `EMBEDDING_DIMENSIONS` defaults to 1024 and refuses anything else, and
  `embedding-width.ts` has no 1536 row, so no serving path reads or writes a 1536 column (the
  columns and `search_entries` stay until the GOO-874 contract step; `reembed.ts` still reads
  them to mirror its guard). The engine records the adapter's own provider name, and
  `servingProviderFromResponse` is gone; `gatewayErrorDetail` / `gatewayErrorCode` are renamed
  `providerErrorDetail` / `providerErrorCode`. The per-width threshold tables keep the 1024 row
  only. `embedStage` no longer nulls a sibling column.
- `service.yaml` no longer mounts `AI_GATEWAY_API_KEY`; `LLM_PROVIDER=bedrock` and
  `EMBEDDING_DIMENSIONS=1024` stay explicit.
- Evals: every promptfoo config's gateway baseline is removed; all providers and the judge run
  on Bedrock.
- Disclosure: `subprocessors.json` loses `gatewayProviders`, `gatewayData` and
  `gatewayRouting`, and `/privacy` and `/consumer-health-privacy` lose the "AI Gateway Inference
  Providers (Fallback Only)" section. The Bedrock and ChatGPT entries no longer mention AI
  Gateway. The Vercel entry is left for the ChatGPT connector change, which owns it.
  `lastReviewed` is unchanged.
- Tests: `gateway-privacy-contract.test.ts` now asserts that `gateway.ts` is absent, that Bedrock
  is exactly one adapter, and that no shipped worker or edge source or eval config names the
  gateway host, its key or its payload. It also asserts that `service.yaml` mounts no gateway key,
  and it still forbids OpenRouter. `provider-disclosure.test.mjs` asserts the same one-route rule
  and that neither page renders a gateway section. The engine's baseline tests run on a test
  adapter (`__tests__/baseline-adapter.ts`) instead of the gateway. The unit and integration
  configs carry fake AWS keys, so no test signs a real request.
- Ops, after merge: `./worker/deploy.sh`, then `./worker/deploy-config.sh`. Then delete
  `AI_GATEWAY_API_KEY` from GCP Secret Manager and from Supabase secrets, and revoke the key in
  Vercel.

## 2026-10-01 — A claimed anonymous source's RevenueCat customer is erased with its destination (GOO-881)

- `20261001000005_claim_records_revenuecat_source.sql` adds `claimed_revenuecat_customers`
  (restricted, no client role) and restates `register_vendor_erasure_on_user_delete`. At a claim
  handoff it records `(source uid, auth.uid())` instead of returning bare, and hands on any
  customers and `claimed_analytics_ids` rows the source had itself been given, so a chain of
  anonymous claims orphans no PostHog person either. A failed record logs its own warning
  (`claimed revenuecat customer not recorded`) and never blocks the claim. Every removal of an account then registers each
  recorded source as a `revenuecat_subscriber` inbox row under the destination's uid. The worker
  deletes by `artifact_ref`, so it is unchanged; a drain test pins that a ref other than the row's
  user is what gets deleted.
- Additive and re-runnable; no backfill (claims already redeemed kept no destination). It applies
  on merge; the rows wait in `vendor_erasure_inbox` until the pending worker deploy turns vendor
  erasure on, as before.
- pgTAP: `vendor_erasure_on_user_delete_test.sql` covers claim, replay, erase-on-behalf,
  self-delete, operator sweep, operator removal of a destination and a two-step claim chain. New
  `claim_into_existing_account_revenuecat_test.sql` is the acceptance case: the GOO-765 carry
  still happens, and deleting the existing account registers the anonymous customer.
  `claim_covers_every_account_fk_test.sql` and the account-deletion-scope manifest place the new
  foreign key.
- GOO-882 edits the same function: whichever of the two lands second restates the other's change.

## 2026-10-01 — Scripts guard holds CI path filters to detect steps (GOO-886)

- New `scripts/workflow-detect-coverage.test.mjs` and its reader `scripts/workflow-filters.mjs`.
  The test parses every workflow's `paths` filters and `id: changes` detect regexps and fails
  when the two disagree, when a known cross-surface input (recall contract, the app's scrubber,
  the crisis-signal copies, contract authorities) misses either gate, or when a
  `collectRepoPins` home misses the Scripts filter. `backend-scripts.yml` now filters on
  `.github/workflows/**` and `apps/simplerituals/package{,-lock}.json`, and `backend-worker.yml`'s
  `own` regexp admits the recall contract and the app's `sentryScrub.ts`.
- The required `ci` job also runs the guard, unguarded, so it gates merges. The worker and
  worker-integration workflows filter on the app's `crisisSignal.ts`, which their crisis-signal
  check reads. The reader throws on shapes it cannot parse instead of skipping them.

## 2026-10-01 — Bedrock hardening: the GOO-875 carry-overs (GOO-888)

- Cleanup truncation no longer fails the entry. Qwen3 Next stops at 8K output tokens where the
  gateway ladder reached 16K, so a long recording (about 40 minutes and up) can still truncate
  after the ladder. `stages/cleanup.ts` now catches `LlmTruncationError`, keeps the raw
  transcript as the cleaned one (what every later stage already falls back to), and records the
  fallback as a structured warning and a Sentry warning. Both carry ids, counts and the model,
  never content. Any other cleanup failure still fails the stage. This applies on both routes.
- `assertBedrockModels` checks each model against its stage. A chat stage needs a spec with
  `maxOutputTokens`. The embedding stage must be `BEDROCK_EMBED_MODEL`, so a `MODEL_EMBEDDING`
  override stops the boot rather than being ignored by the Titan call.
- Titan embedding calls write `llm_calls` rows through the existing best-effort recorder:
  stage, model, provider `bedrock`, `inputTextTokenCount` as input tokens, and the cost from
  `BEDROCK_MODEL_SPECS`. A response with no token count gets a null cost rather than a zero
  cost. Verified live on synthetic text: Titan returns the count. The gateway's embeddings
  still write no row.
- A 403 `ExpiredTokenException`, `InvalidSignatureException` or `SignatureDoesNotMatch`
  invalidates the cached STS credentials (`cachedCredentials(...).invalidate()`, new) and
  resends the request once, re-signed. A second rejection, or any other 403, stays permanent.
  The engine hook is `AdapterConfig.refreshStaleCredentials`, which only Bedrock sets.
- `DATA_RETENTION_REFUSAL` matches only with a refusal's shape: status 400 or 403, or type
  `ValidationException` or `AccessDeniedException`. A throttle or 5xx whose body happens to
  contain the phrase is retried and does not page. A real refusal is still permanent and still
  pages at fatal.
- The gateway route's requests and classification are unchanged. Not deployed: the redeploy
  needs the owner's yes.

## 2026-10-01 — Worker switches background analysis and embeddings to Amazon Bedrock (GOO-875)

- `worker/service.yaml` sets `LLM_PROVIDER=bedrock` and `EMBEDDING_DIMENSIONS=1024`, the block
  GOO-872 left commented. No `MODEL_*` entry is set: `config.ts` defaults to the GOO-871 lineup
  (DeepSeek V3.2 for analysis and the part/person summaries, Qwen3 Next for cleaning, GLM-5 for
  synthesizing, Titan Text Embeddings V2 at 1024). `embedding-width.ts` moves every read and
  write to the `_1024` columns, and the GOO-880 per-width thresholds take effect with it.
- Preconditions held on 2026-10-01: GOO-874's expand migration applied; the 1024 backfill done
  (entries 78/78, corpus 22, parts 15, persons 18); the Bedrock `embed-query`, `recall-answer`
  and `suggest-part-names` deployed (`embed-query` verified at 1024 dimensions, `llm_calls`
  provider `bedrock`); worker revision 00079 running as `goodparts-worker@`, still on the
  gateway; an STS smoke as that account passing for all four models; GOO-885's widened
  disclosure live. The owner approved the cut-over.
- `AI_GATEWAY_API_KEY` stays mounted. `config.ts` does not require it on the Bedrock route; it is
  there so the rollback is the reverse env change (delete both entries, `./worker/deploy-config.sh`).
  After two clean weeks the key is revoked, its mount and the inventory's AI Gateway wording
  are removed, and the 1536 objects are contracted (runbook step 7).
- `apps/goodparts-web/src/lib/subprocessors.json`: the Amazon Bedrock entry states that
  background journal analysis and embeddings run there; the Vercel entry and the AI Gateway
  section say the gateway is a short-term fallback only. `scripts/provider-disclosure.test.mjs`
  keeps the interim-wording guard biting through a fixture (the live inventory no longer
  carries that sentence) and adds a check that, while `service.yaml` routes to Bedrock, the
  inventory describes AI Gateway as a fallback and the key is still mounted.
- Not deployed by this change. Apply with `./worker/deploy-config.sh`, then confirm new
  `llm_calls` rows carry provider `bedrock` and new entries fill `embedding_1024`. Then run the
  backfill again for entries the gateway embedded after step 3 (runbook step 6).

## 2026-10-01 — Disclosure gates hold the Bedrock entry to the backfill and the flip (GOO-885)

- `worker/src/__tests__/reembed-disclosure.test.ts` now runs `undisclosedReembedTargets`
  against the real `apps/goodparts-web/src/lib/subprocessors.json` (it returned
  `["entries","parts","persons"]` before GOO-885 widened the entry, `[]` after), so
  `reembed-1024.ts --confirm` and CI agree. `backend-worker.yml` adds the inventory to its path
  filters and its detect step's `own` pattern for that reason.
- `scripts/provider-disclosure.test.mjs`: the LLM_PROVIDER=bedrock check is now
  `bedrockRouteDisclosureGaps` (journal text, background journal analysis, embeddings, each in a
  sentence with no negation, the same rule as `reembed-disclosure.ts`), run
  against the live `service.yaml` and against a simulated cut-over (`simulateBedrockCutOver`
  uncomments the block GOO-875 will) without changing config. The simulation also proves the
  check refuses the pre-GOO-885 wording. A new test pins the entry's region, retention, logging
  and training statements and its model names to the worker's `BEDROCK_*_MODEL` constants.
- The simulated flip goes through `cutOverDeployment`, which leaves an already-flipped
  `service.yaml` unchanged, so GOO-875's real uncommenting does not trip it (checked by
  uncommenting the block locally). `staleCutOverWording` fails once `service.yaml` routes to
  Bedrock while the entry still says the move is under way, so GOO-875 edits that sentence with
  the flip instead of relying on memory.

## 2026-10-01 — Worker runs as a dedicated service account (GOO-875)

- `service.yaml` sets `serviceAccountName` to `goodparts-worker@goodparts-prod.iam.gserviceaccount.com`
  instead of the project's default compute account. The new account has no project roles: it holds
  `roles/secretmanager.secretAccessor` on each of the twelve secrets the manifest references, and nothing else.
  The worker calls no Google API besides the metadata server, which needs no role.
- The default compute account is shared with the Simple Rituals Firebase function and holds
  `firebase.admin`, among other roles. Anything running as it could mint the `goodparts-bedrock` ID token and assume the
  AWS role. The AWS role `goodparts-worker-bedrock` now also trusts the new account's unique id
  (102628979145433886636). After this deploys and an STS smoke passes as the new account, the old
  subject (100527382805192522672) is removed from the trust policy.

## 2026-10-01 — RevenueCat erasure moves to the v2 API (GOO-883)

- RevenueCat no longer issues v1 secret keys, and a v2 key is refused on v1 paths (403, code
  7723). `worker/src/revenuecat-erasure.ts` now sends
  `DELETE /v2/projects/{project_id}/customers/{encodeURIComponent(uid)}` with
  `Authorization: Bearer <v2 key>`, replacing `DELETE /v1/subscribers/{uid}`. A 2xx (v2 queues
  the delete and answers 200) and a 404 both count as erased. The body is never read.
- Config: `REVENUECAT_V2_SECRET_API_KEY` replaces `REVENUECAT_SECRET_API_KEY`, and
  `REVENUECAT_PROJECT_ID` is new. `config.ts` (`revenueCatErasureFrom`) throws at import when the
  key is set without a project id, or the id is not `proj` followed by hex, so a bad deploy fails
  closed instead of looping on refusals. `service.yaml` mounts the renamed secret and sets
  `REVENUECAT_PROJECT_ID=projbf601b57`; `deploy-config.sh` checks the same id rule before it
  applies and explains the new secret when it is missing.
- Failures now carry a disposition (`vendor-erasure-error.ts`) and the drain answers each
  (`vendor-backoff.ts`): 401/403 suspends the kind for the rest of the process with one Sentry
  alert and no attempt charged; 429, 423 and 5xx pause the kind for `Retry-After` (capped at 15
  minutes; doubling from 30 s without one) and charge one attempt; any other 4xx blocks the row
  at once (`recordPermanentDeletionFailure` takes attempts to the ceiling). Before this, a bad
  key burned every row's ten attempts within seconds. Account deletion itself never waits on
  any of it.
- Tests: request shape including `$RCAnonymousID:abc`, each status class, missing config, the
  boot rule, Retry-After parsing and the backoff caps; `disclosure-claims.test.mjs` holds the
  endpoint, the secret name and the project id to the deployment. Decision 032 (apps/goodparts)
  is amended to name the v2 endpoint and the new owner items. Not deployed: the worker
  redeploy and the settings apply wait for the owner.

## 2026-10-01 — service.yaml wires the vendor-erasure env (GOO-867)

- `backend/worker/service.yaml` now carries the four variables the deletion_register drain
  reads: `POSTHOG_PERSONAL_API_KEY` and `REVENUECAT_SECRET_API_KEY` as `secretKeyRef`s (the
  secrets themselves are owner items — the PostHog key must be minted in the dashboard with
  scope `person:write` only; the API refuses personal-key minting), plus
  `POSTHOG_PROJECT_ID=631857` (the GoodParts PostHog project, not Horton) and
  `POSTHOG_API_HOST=https://us.posthog.com` — the private API host, not the
  `us.i.posthog.com` ingest host.
- Applying the file is what turns vendor erasure on: the drain admits every vendor row into
  `deletion_register` and skips an unconfigured kind in SQL until a configured revision
  serves, and `deploy-config.sh` refuses to apply while either secret is missing. Wiring the
  references ahead of the values is safe for the same reason.

## 2026-10-01 — Worker scrubber filters `uid`

- `worker/src/sentry-scrub.ts` adds `uid` to `CONTENT_KEYS`, taking the GoodParts copy's change
  as the parity test requires. Exact key only; `sourceUid`, `documentId` and `ritualId` stay
  readable. Test: `uid`/`UID` are content and `scrubData` filters them. Takes effect at the next
  worker deploy.

## 2026-10-01 — Titan's own archetype floor, duplicate gates and blend (GOO-880)

- **Problem**: `ARCHETYPE_SIMILARITY_FLOOR` (0.55), the duplicate gates (0.3 on the blended score)
  and the blend itself (0.5 heuristic / 0.5 cosine) were set on text-embedding-3-small. Without a
  change they would have applied to Titan V2 at the GOO-875 flip. Titan's similarities run lower
  and in a narrower band. On the new eval, 0.55 grounds none of 22 rename-shaped parts. At equal
  weight, a shared role or relationship outranks Titan's semantic signal. Only 7 of 11 duplicate
  people and 7 of 12 duplicate parts reach the 20 pairs the LLM judges, whatever the gate.
- **Change**: each value is now a per-width table keyed by `EmbeddingWidth` and selected at boot
  from `embeddingColumns.dimensions`, the same way `RECALL_MAX_DISTANCE_BY_WIDTH` is.
  `ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH` is 0.55 / 0.38 (1536 / 1024). `BLEND_WEIGHTS_BY_WIDTH` is
  0.5/0.5 / 0.25/0.75, and both duplicate stages blend with it. `PART_DUPLICATE_GATE_BY_WIDTH` is
  0.3 / 0.19 and `PERSON_DUPLICATE_GATE_BY_WIDTH` 0.3 / 0.22. `ARCHETYPE_SIMILARITY_FLOOR`,
  `BLEND_WEIGHTS` and the stages read the selected value. The 1536 numbers are unchanged, so the
  gateway route behaves exactly as before. A pair without both embeddings is gated on the
  name/role heuristic alone at `HEURISTIC_ONLY_GATE` (0.3) on both routes, because no model
  scales that path. `LLM_CONFIDENCE_THRESHOLD` is unchanged.
- **Measurement**: `worker/evals/titan-similarity-thresholds/` embeds a synthetic set on live
  Titan V2 (1024, normalize). No 1536 run was made: the gateway is being retired, and no direct
  OpenAI key could embed.
  - **Archetype floor.** The 1536 rule is reapplied: the floor sits 0.03 above the
    resembles-nothing band. The probes that set it have the shape detect-rename-candidates really
    grounds, parts passing `isRenameCandidate`. There are 22 generic names ("Part 4", "Manager")
    describing one archetype each, and 20 generic names with no, a content-free or an off-topic
    description. A contentless "Protector" lands on an archetype that shares its role word, up to
    0.349, so the floor is 0.38. The rename-shaped positives get 8 right hints out of 22 and no
    wrong one.
  - **Gates and blend.** These do not reproduce the 1536 rule, because on Titan no gate can. Two
    different MANAGER parts, or two different friends, blend as high as a duplicate. The weights
    were therefore chosen on the whole synthetic rosters (32 parts, 35 people) run through
    `selectCandidatePairs`: the smallest cosine weight from 0.5 to 0.8 that puts the most
    labelled duplicates in the LLM's top 20. That weight is 0.75. Each gate keeps every duplicate
    and drops pairs that share nothing, by the midpoint rule. Pairs that share a role or
    relationship mostly still pass, and the ranking and the LLM filter those. Result: 8 of 12
    part duplicates and 11 of 11 person duplicates in the top 20.
  - **Review.** A first cut (0.33 / 0.13 / 0.14 at the 1536 weights) was set on distinct-name
    probes and cross-role pairs only. Review found that neither population is what the stages
    see, and the fixture now covers both.
- **Guard**: `titan-similarity-thresholds.test.ts` pins both widths' values and their selection.
  It replays every labelled decision offline from the eval's committed scores, through the stages'
  own `passesFloor`, `heuristicScore`, `blendScore` and `selectCandidatePairs`. It replays the
  whole-roster top 20 from committed span-projected Titan vectors, checks the rename-shaped probes
  against `isRenameCandidate`, and checks the fixture's corpus against the seed migration.
  `archetype-floor.integration.test.ts` runs the real `nearestArchetype` SQL on committed Titan
  vectors in the suite's 1024 pass. `backend-worker.yml` now also triggers on that seed migration.

## 2026-10-01 — The account claim carries withdrawals of consent (GOO-829)

- **Bug**: `claim_anonymous_data` never re-owned `processing_withdrawals`, which cascades from
  `auth.users`, so the delete of the anonymous user at the end of a claim erased its withdrawals.
  Someone who withdrew collection or optional sharing before signing in was opted back in by
  signing in: every gate reads row existence for the destination uid. Latent: no claim has been
  consumed in production. The same claim also failed with 23505 when both accounts held a
  BecomingOne `meditation_sessions` row under the same `client_session_id`.
- **Fix**: migration `20261001000003_claim_carries_withdrawals.sql` restates the function from
  `20260930000005` (local `pg_get_functiondef` md5 `26574b12…` before, `081653fb…` after, added
  lines only). In step 4 the stricter record wins. Every anonymous withdrawal row, both scopes,
  active and reinstated, moves to the destination. Where both accounts hold an active episode of
  the same scope, the destination's row (and id) keeps the earlier `requested_at` with that
  request's `requested_by` and note, and the anonymous row is removed. Any other active anonymous
  episode is re-created on the destination under a new id rather than re-owned in place: the
  worker's confirming pass lists `(id, user_id)` outside any lock and re-reads by id, so a pass
  that listed the anonymous episode before the claim would otherwise stamp it under the deleted
  uid's lock. Reinstated history moves in place. No statement sets `reinstated_at` or moves
  `requested_at` later. `effective_at` and `unerased_vendor_copies` are then cleared on every
  active destination episode, carried or its own, including a scope the anonymous account never
  withdrew: the drain measured each stamp for one account, so none covers the work the claim moves
  onto the destination, and the next confirming pass re-measures the merged account. In step 3
  an anonymous `meditation_sessions` row whose `client_session_id` the destination already holds
  is dropped before the re-own, as GOO-827 did for `shanks_meditation_sessions`. `CREATE OR
  REPLACE` only; owner, `SECURITY DEFINER`, `search_path` and grants unchanged; no data rewritten.
- **Guard**: `tests/claim_covers_every_account_fk_test.sql` moves
  `processing_withdrawals.user_id` from excluded to handled, matched on the fold statement.
- **Behaviour**: `tests/claim_carries_withdrawals_test.sql` (49 tests) runs six claims: carry-over
  onto a destination with no withdrawal, the same scope on both sides with each side earlier,
  different scopes, a shared meditation session, and a verified destination-only withdrawal
  receiving an anonymous failed take (its stamp is cleared). It asserts no active anonymous
  episode survives under its old id. After the claim it asserts that the
  destination is refused by `submit_entry`, `submit_audio_entry`, `seed_prompts` and
  `reanalyze_entry`, by `has_withdrawn_processing`, by the worker's `collectionGate` query, and
  that `active_processing_withdrawals` (both signatures, the connector gate's read) reports the
  carried episodes. The worker's `unanchored-residue-after-claim.integration.test.ts` hand-copy of
  the claim now mirrors the carry instead of deleting the anonymous withdrawals.
- **Verified**: local `supabase db reset` + `supabase test db`; migration hygiene; backend script
  tests. Nothing was deployed.

## 2026-10-01 — Account deletion reaches PostHog and RevenueCat (GOO-867)

- Migration `20261001000004_vendor_erasure_on_account_delete.sql`:
  - `deletion_register` accepts two more kinds, `posthog_person` (ref = `profiles.analytics_id`)
    and `revenuecat_subscriber` (ref = the uid). The check is re-added `not valid`, as in
    `20260923000010`.
  - `profiles.analytics_id uuid not null default gen_random_uuid()`, backfilled. It is the app's
    PostHog distinct id from now on, so PostHog no longer receives the uid that RevenueCat pairs
    with an email.
  - `analytics_identity()`: SECURITY DEFINER, `search_path` pinned, `assert_expected_caller`,
    authenticated only. It creates the caller's profile if missing and returns its analytics id.
  - BEFORE DELETE trigger `register_vendor_erasure_on_user_delete` on `auth.users`. It registers
    the RevenueCat customer on every removal except the claim handoff, and the PostHog person
    for a permanent account or a self-delete when a profile exists. It swallows its own errors
    and always returns `old`, like `purge_pgmq_on_user_delete`. The rows land after
    `delete_account`'s residue count, so that count is unchanged.
  - The trigger writes to a new `vendor_erasure_inbox`, not to `deletion_register`. The worker
    running in prod when this merges reads the register oldest first, 25 a pass, and skips
    unknown kinds without charging an attempt; vendor rows there would fill its batch after
    about a dozen deletions and stop Storage and AssemblyAI erasure until the worker is
    redeployed. `admit_vendor_erasures()` (service_role only) moves inbox rows into the register
    with their `recorded_at`; only the new worker calls it. **Deploy order is safe either way:**
    the migration first leaves rows waiting in the inbox; the worker deploy turns vendor erasure
    on.
  - New `claimed_analytics_ids` and a BEFORE DELETE trigger on `profiles`,
    `record_claimed_analytics_id`. When a signed-in account deletes another account's profile
    under an unconsumed claim (`claim_anonymous_data`, `delete_claimed_anonymous_accounts`), the
    source's analytics id is kept against the destination, and the destination's deletion
    registers it. PostHog refuses the alias merge into an already-identified person, so the
    anonymous id can stay a separate person, and the claim deletes the source profile before
    the source user, so nothing else could register it.
  - `profiles.analytics_id` NOT NULL goes through a NOT VALID CHECK, VALIDATE, SET NOT NULL, drop
    CHECK. The CLI applies migrations statement by statement, not in one transaction, so the
    header claims no atomicity: every statement is re-runnable. `lock_timeout` is 5s.
- Worker: `posthog-erasure.ts` (persons `bulk_delete` by distinct id, events included; a 2xx means
  PostHog accepted the request, since it deletes asynchronously) and `revenuecat-erasure.ts`
  (`DELETE /v1/subscribers/{uid}`; 2xx or 404 confirms). The drain gates each kind on its own
  config. While a vendor is unconfigured its rows are left out of the work query, so they cannot
  starve the other kinds. No attempt is charged and one warning per process names the kind,
  never a ref. Vendor rows are read only once they are 15 minutes old, after the app's last
  flush and `Purchases.logOut`. A 2xx is not enough on its own: PostHog's `deletion_errors` and
  RevenueCat's `deleted: false` count as failures. Each drain pass starts with
  `admitVendorErasures`; a failure there is reported once and does not stop the pass.
- pgTAP: new `vendor_erasure_on_user_delete_test.sql` and `analytics_identity_test.sql`.
  `client_grant_surface_test.sql` lists `analytics_identity()`. `delete_claimed_anonymous_test.sql`
  now scopes its "nothing under the anonymous uid" check to entry residue.
- `claim_covers_every_account_fk_test.sql` excludes `claimed_analytics_ids.destination_user_id`
  (a destination column), and `manifests/account-deletion-scope.json` places it under `account`.
- Integration harness: `deleteUser()` also removes the vendor rows a test user's deletion
  registers, from the inbox and the register, so they do not pile up across runs.
- Follow-ups: GOO-881 (the claim source's RevenueCat customer), GOO-882 (PostHog person of an
  anonymous account an operator sweeps with no claim).
- Nothing deployed. The owner sets the secrets and runs the worker deploy.

## 2026-10-01 — Disclosure check covers Sentry, APNs, web billing, AssemblyAI and backups (GOO-868)

- New `scripts/disclosure-claims.test.mjs` holds the recipient entries in
  `apps/goodparts-web/src/lib/subprocessors.json` to the code that feeds them: the app's Sentry
  user, sample rates, replay and screenshot settings and the worker's scrubbing; the four APNs
  Live Activity labels in `worker/src/apns.ts`; the email passed to RevenueCat Web Billing; the
  AssemblyAI EU endpoint and transcript DELETE in both the worker and the transcribe function;
  and the 7-day backup window and six-month ceiling on the public pages. No backend code changed;
  nothing was deployed.

## 2026-10-01 — Disclosure check holds the Expo entry to the push payload (GOO-876)

- `scripts/provider-disclosure.test.mjs` reads `worker/src/push.ts`. It fails if the Expo entry in
  `apps/goodparts-web/src/lib/subprocessors.json` stops quoting all four `PUSH_COPY` strings, if
  the push data type or `buildMessages` grows past `{ outcome }`, or if an `entryId` reaches Expo
  again. The bytes sent are still guarded by `worker/src/__tests__/push-sender.test.ts`. No worker
  code changed; nothing was deployed.

## 2026-09-30 — Scrubber sanitizes spans; `email` is content (GOO-877)

- `worker/src/sentry-scrub.ts` takes the app copy's change, which its parity test requires: span
  descriptions and attributes, the trace context's root-span `data` and the request URL and query
  string lose sensitive parameters, credentials and UUIDs, and `email` joins the content-key
  denylist. `sentry.ts` now sets `beforeSendTransaction: scrubEventSafely`. `tracesSampleRate` is
  0, so no transaction is sent today; the hook covers tracing if it is ever turned on. Takes
  effect with the held worker redeploy; nothing was deployed.
  Review follow-ups, same body as the app copy: a linear `QUOTED_FIELD_START`, email addresses
  filtered in free text and URLs, and breadcrumb data URL-sanitized, so a PostgREST call's
  `http.query` (`user_id=eq.…`, `email=eq.…`) no longer reaches Sentry in an error event's
  breadcrumbs. The request's headers and tuple-form query string are scrubbed and an unscrubbable
  transaction is dropped.

## 2026-09-30 — Scrubber denylist matches the app's (SIM-237)

- `worker/src/sentry-scrub.ts` takes the same additions as the GoodParts app's copy (the Simple
  Rituals and Firestore keys, and Firestore document paths stripped from error text), which its
  parity test requires. No worker capture site sends those keys. Takes effect at the next worker
  deploy.
  It also filters Firestore's description of a rejected value (`but it was: …`, `Unsupported field
  value: …`), a bare `Failing row contains (…)` and the value of any `<content key>=`, each to the
  end of its line; completion notes are left to the `note` suffixes; and a fail-closed event keeps
  `debug_meta`, so it still symbolicates.

## 2026-09-30 — Scrubber denylist matches the app's (BOI-25)

- `worker/src/sentry-scrub.ts` takes the same denylist additions as the GoodParts app's copy
  (`mood(s)`, `intention(s)`, `dialogue(s)`, and the suffixes `reflection(s)`, `note(s)`,
  `prompts`), which its parity test requires. No worker capture site sends those keys. Takes
  effect at the next worker deploy.

## 2026-09-30 — Completion push names no entry (GOO-866)

- `buildMessages` takes no entry and the Expo push data is `{ outcome }` only (GOO-666 finding E4:
  Expo has no US-state processor terms). The key is omitted, not emptied, because old app bundles
  read a present `entryId` as a route. Title and body were already fixed copy. `sendEntryPush`
  keeps `entryId` for Sentry context only; `push-sender.test.ts` asserts the bytes sent to
  exp.host carry no entry or user id. Live Activity end pushes go to APNs directly and carry only
  the generic label and progress, so they are unchanged. Needs a worker redeploy.
- Old app bundles (before store build 100, GOO-816) ignore a tap on the id-less push, and while one
  is in the foreground a completion push shows its generic system banner beside the in-app
  handoff, because their suppression needed the id. Cosmetic; documented in `push.ts`.

## 2026-09-30 — Worker Sentry: content scrubbed, frame variables off (GOO-865)

- The worker's `beforeSend` scrubs content after dropping transient unhandled rejections, and
  `beforeBreadcrumb` scrubs console breadcrumbs, which render a postgres.js error's `detail`
  (GOO-666 finding E6). `src/sentry-scrub.ts` copies the app's scrubber; a test holds the two
  copies identical below the header, so `backend-worker.yml` now also runs on changes to the
  app's copy. Both hooks fail closed rather than throw.
- `stackFrameVariables: false` in `WORKER_DATA_COLLECTION`, the one deliberate change from the
  GOO-802 baseline, and `includeLocalVariables: false` explicitly. Needs a worker redeploy.

## 2026-10-01 — Embeddings get 1024-wide Titan columns beside the 1536 ones (GOO-874)

- **Expand only.** Migration `20261001000002_embedding_1024_expand.sql` adds `embedding_1024`
  (`halfvec(1024)`) to `entries`, `parts_knowledge_base`, `parts` and `persons`, plus
  `embedding_1024_hash` on `parts` and `persons`. It also adds the 1536 HNSW indexes' twins
  (`entries_embedding_1024_idx`, `parts_kb_embedding_1024_idx`) and `search_entries_1024`, a
  line-for-line copy of `search_entries` (invoker, own rows, the same null handling and clamp,
  EXECUTE for `authenticated` only). Nothing that exists is altered. Merging it auto-applies it,
  and the gateway worker that is live then keeps working as before. So no backup table is
  needed: the 1536 vectors stay until the contract step.
- Why not `alter ... type halfvec(1024)`, as GOO-874 first said: that is one atomic change across
  three separately deployed pieces (the auto-applied migration, the worker's route flip, the
  edge and web deploys). The live gateway worker would have failed every embed write until the
  flip. It also would have needed a `create or replace` of `search_entries` at 1024, which
  replaces the 1536 RPC in place, because PostgreSQL ignores argument type modifiers.
- Worker: `src/embedding-width.ts` maps `EMBEDDING_DIMENSIONS` to columns: 1536 →
  `embedding`/`embedding_hash`, 1024 → `embedding_1024`/`embedding_1024_hash`. Every SQL site now
  takes its column from there and casts to the unconstrained `extensions.halfvec`. That covers
  embed, retrieval, archetype match, corpus backfill, both duplicate stages and recall evidence.
  The column's modifier refuses a wrong-width write. `embedding-width.test.ts` fails if a source
  file names a 1024 column or a sized cast. A gateway entry write nulls `embedding_1024`, so a
  re-embedded entry is backfilled again rather than left stale. The entity cache also treats a
  stored vector of the wrong length as a miss.
- `RECALL_EMBEDDING_DIM` follows the route, so under Bedrock recall evidence no longer refuses
  every 1024 question as `invalid_input`. `RECALL_MAX_DISTANCE` is per width
  (`RECALL_MAX_DISTANCE_BY_WIDTH`): 1536 keeps 0.8. 1024 is `RECALL_TITAN_MAX_DISTANCE` = 0.8, a
  similarity floor of 0.20, measured rather than ported. `worker/evals/recall-threshold/` embeds
  a synthetic fixture on Titan (5 personas, 50 entries, 115 cases) and sweeps the floor. At 0.20,
  every unrelated question and near miss is thin, and 72% of answerable questions are answered at
  0.89 precision. The README there has the method and the table.
  `recall-threshold.integration.test.ts` replays committed Titan vectors through the real SQL.
- `worker/scripts/reembed-1024.ts` (library `src/reembed.ts`) fills the 1024 columns through the
  Bedrock adapter. It is idempotent (pending means `embedding_1024` is null, and every write
  re-checks), resumable (each row commits alone), batched (`--batch`, `--limit`), has
  `--dry-run`, and needs `--confirm` to write. It refuses under CI, GitHub Actions or Cloud Run.
  It logs ids and counts, never text. An entry's write also requires an unchanged `embedded_at`,
  so it cannot land a vector the live gateway made stale. Run on 2026-10-01 against a local
  stack seeded with synthetic rows: 10 entries, 22 corpus archetypes, 2 parts and 2 persons
  written; a second run wrote nothing; `search_entries_1024` ranked the rows exactly as the eval
  did. **Not run against production.**
- The backfill sends new content to Bedrock: whole transcripts, part names and descriptions, and
  people's names and relationships. Its `subprocessors.json` entry names only the GOO-873
  traffic. `--confirm` therefore refuses any target whose content that entry does not name
  (`src/reembed-disclosure.ts`). Today that is entries, parts and persons. Widening the
  inventory, and deploying the site that renders it, is a runbook precondition of step 3.
- The integration suite runs twice in CI, the second time with `LLM_PROVIDER=bedrock`, so every
  SQL site is exercised on both widths. The worker typecheck now also covers `scripts/` and
  `evals/`.
- Rollout and the contract step: `context/drafts/goo-874-embedding-1024-runbook.md` and
  `context/drafts/goo-874-embedding-1024-contract.sql`. The draft is not a migration. It drops the
  1536 objects only after the flip has held, the backfill reports nothing pending, and the web
  route accepts 1024 only. It guards the first two itself and keeps the `_1024` names.
- Open: `ARCHETYPE_SIMILARITY_FLOOR` (0.55) and the duplicate blend threshold are still tuned for
  text-embedding-3-small. A Titan spot check put clear archetype matches at 0.33 to 0.56, so after
  the flip most rename hints would be withheld (fail-safe, but a loss). Re-measure them before or
  soon after GOO-875.

## 2026-09-30 — The worker can call AWS Bedrock directly (GOO-872)

- New `worker/src/llm/bedrock.ts` adapter, selected by `LLM_PROVIDER=bedrock`; unset or `vercel`
  stays the gateway, and any other value still stops the boot. **Not switched on**: production
  keeps the gateway until GOO-875, which lands with GOO-874's 1024-wide migration.
- Lineup (GOO-871): `deepseek.v3.2` for analysis and the summaries, `qwen.qwen3-next-80b-a3b` for
  cleaning, `zai.glm-5` for synthesizing (new `config.models.synthesize`), Titan Text Embeddings V2
  at 1024 dimensions. `EMBEDDING_DIMENSIONS` defaults to the route's width and a mismatch fails the
  boot; a Bedrock model outside `BEDROCK_MODEL_SPECS` (price, output cap, JSON mode) fails it too.
- Auth is SigV4 from STS credentials: the Cloud Run service account's Google ID token (audience
  `goodparts-bedrock`) is exchanged for the `goodparts-worker-bedrock` role, cached until near
  expiry. No AWS keys in the service; on Cloud Run, env keys are ignored. The signer is
  `node:crypto` and passes AWS's SigV4 test vectors; no AWS SDK dependency.
- The engine (`http-port.ts`) gains optional adapter hooks (signed headers, failure classifier,
  JSON mode, per-model output cap, price table, custom embed request, per-call log). The gateway
  sets none of them, so its requests and messages are unchanged.
- JSON mode (`response_format: json_object`) is on for `json: true` stages on Bedrock, verified on
  the endpoint for all three models; `extractJsonObject` stays the fallback. No reasoning field is
  sent; a canary reports any reasoning tokens. The truncation ladder stops at each model's cap (8K
  for DeepSeek V3.2 and Qwen3 Next).
- Errors: ModelTimeoutException and ModelErrorException join the transient types and
  ResourceNotFoundException the permanent ones, in the worker and in the three edge `bedrock.ts`
  copies alike. A data-retention refusal is permanent and pages. Titan's over-long 400 maps to
  `context_length_exceeded`, so `embedStage` still clamps.
- `llm_calls`: provider `bedrock`, the served model id, mapped usage and a priced cost. The AWS
  request id is logged per call (structured), not stored.
- Contract tests: the worker allows exactly two adapters (gateway, Bedrock) and still forbids
  OpenRouter; the worker's host, lineup, Titan width and error classes are held equal to the edge
  copies; `provider-disclosure.test.mjs` allows `LLM_PROVIDER` only `vercel` or `bedrock`, pins the
  worker's Bedrock URLs, and fails a `service.yaml` that switches to Bedrock before the Amazon
  Bedrock inventory entry covers background journal analysis.
- `service.yaml` carries the cut-over block commented out. The worker still runs as the project's
  default compute service account, which the AWS role trusts by unique id; a dedicated worker
  service account should replace it before or at cut-over, with the role's trust policy updated
  in the same change.
- Synthetic live smoke (2026-09-30, `AWS_PROFILE=bedrock`, through the adapter): all three chat
  models answered parseable JSON; Titan returned a unit-norm 1024 vector; an over-long Titan input
  and an unknown model id came back as permanent 400s with identifier-only messages.

## 2026-09-30 — The synchronous edge functions call AWS Bedrock directly (GOO-873)

- `recall-answer`, `suggest-part-names` and `embed-query` leave Vercel AI Gateway for Bedrock in
  us-east-1, authenticated with a bearer `BEDROCK_API_KEY`. Chat: `POST /openai/v1/chat/completions`
  on `deepseek.v3.2` (`BEDROCK_CHAT_MODEL` may override), with no `providerOptions`, `reasoning` or
  `response_format`. Embeddings: `POST /model/amazon.titan-embed-text-v2:0/invoke` at
  `dimensions: 1024, normalize: true`; the model id and width are constants, and a vector that is
  not exactly 1024 finite numbers is `invalid_embedding`.
- Each function has a byte-identical `bedrock.ts` (decision 010: copies, not a shared module). It
  refuses a `BEDROCK_BASE_URL` that is not exactly `https://bedrock-runtime.us-east-1.amazonaws.com`
  before any request is built, so a bad override answers `server_misconfigured` and the key goes
  nowhere else. It classifies failures from the status, refined by `x-amzn-errortype`, `__type` or
  the OpenAI-compatible `error.code`: throttling, unavailable, not-ready and internal errors retry;
  validation and access-denied do not. No error carries the key or a response body.
- `llm_calls` rows say `provider: 'bedrock'` and `cost_usd: null` (no price table yet); embed-query
  records Titan's `inputTextTokenCount`. The gateway response-shape parsing is gone from the three.
- `gateway-privacy-contract.test.ts` takes the three out of the gateway scope by name and holds them
  to the Bedrock contract instead; `provider-disclosure.test.mjs` checks they reach only that host
  (the one comment-only exemption, `http://internal.amazon.com`, is matched exactly).
- The recipient inventory (`apps/goodparts-web/src/lib/subprocessors.json`) names Amazon Bedrock
  for search phrases, part quotes and recall evidence, and no longer says search phrases go
  through AI Gateway. `provider-disclosure.test.mjs` asserts it. Its `lastReviewed` date is the
  owner's to bump after reviewing the new entry (web decision 009).
- The web MCP route accepts 1024- or 1536-wide vectors from `embed-query`, so it can deploy on
  either side of it; `scripts/embed-query-width.test.mjs` fails if `embed-query`'s exported
  `EMBED_DIMENSIONS` is not one the route accepts. Drop 1536 from the route after GOO-874.
- Decisions 005, 010 and 015 carry GOO-873 amendments (015 records what stands in for ZDR on
  Bedrock, and that model-invocation logging must stay off on the AWS account).
- Deploy order: `embed-query` ships with GOO-874's migration, because `search_entries` takes
  `halfvec(1536)` until then and a 1024-wide query vector fails that RPC. The web route change
  may land first. `recall-answer` and `suggest-part-names` need only `BEDROCK_API_KEY` set.

## 2026-09-30 — Accepted: phone (SMS OTP) login and one identity across the apps (GOO-822)

- Decision [021](../decisions/021-phone-otp-login-shared-identity.md) is **Accepted**: Nick
  accepted D1–D17. One shared `auth.users` identity with app-scoped data, `twilio_verify` at
  launch, and a server-verified lazy claim for Simple Rituals' Firebase users in a store build.
- D1 is subject to GOO-853's outcome. Decision 022 chose app-scoped sessions (option (a)) and kept
  D1; Stage 2 cannot start until that build (GOO-854–858, BOI-24, SAT-121, SIM-236) lands.
- "Counsel sign-off" is replaced by the SMS launch gate (GOO-831): owner-led review with an AI
  compliance reviewer (goodparts-4b) and no attorney. Nick adopted positions Q1–Q7 and accepted
  the residual risk (GOO-831 comment 742c9d3b), which closes requirement #17 of 20. The rest is
  build and contract work verified by goodparts-4b against seven auto-reject criteria, signed as a
  compliance record. An optional attorney review is recommended, not a gate. Not legal advice.
- Corrections: Twilio Verify's sender route needs no customer A2P 10DLC registration (GOO-830
  rescoped, Medium); Apple's `sub` is team-scoped; in-project token scoping is possible (022).
  Adds Connecticut's CTDPA and NIST SP 800-63B-4, the D14 answers (explicit 300 s OTP expiry),
  per-decision compliance verdicts, a requirements→issues table and the filed follow-up ids.
- Deletion: `delete_account` reaches only Supabase; BecomingOne's and Simple Rituals' production
  builds keep data in Firebase `goodparts-prod`, so the GOO-849 copy is conditional and global
  deletion is GOO-835.
- Docs only. Nothing was built or enabled.

## 2026-09-30 — Queue messages no longer outlive the account or the day (GOO-859)

- The worker retires messages with `pgmq.delete` instead of `pgmq.archive`. Nothing read the
  archive tables, and they kept every payload indefinitely: 330 rows naming 28 users on
  2026-09-30, including seed_prompts' onboarding `first_part` and `focus`.
- Migration `20261001000001_pgmq_retention.sql` purges those rows once, adds an hourly
  `purge-pgmq-retention` pg_cron job for archive rows and orphaned live rows, and adds a
  `BEFORE DELETE` trigger on `auth.users` that removes every queue and archive row naming the
  account. It covers `delete_account`, the claim's anonymous delete and dashboard deletes, and
  keeps a claim's hand-off for a re-owned entry.
- The post-enrichment enqueue gate now returns `gone` when the entry or account no longer
  exists under the lock. pgTAP `pgmq_retention_test.sql` covers the purge, the hand-off, both
  retention sweeps, grants, and account deletion when immediate purge times out.
- Needs a worker redeploy after merge (`worker/deploy.sh`).

## 2026-09-30 — The AI Gateway is the only LLM route; OpenRouter removed (GOO-864)

- **Finding** (GOO-666 E2): the OpenRouter rollback path was still live. One `LLM_PROVIDER` edit in
  `worker/service.yaml` would have sent journal text to OpenRouter, which has no non-CN allowlist
  and is not in the published recipient list, and `OPENROUTER_API_KEY` was still mounted.
- **Change**: `worker/src/llm/openrouter.ts` and its test are deleted; the gateway is the only
  `AdapterConfig`. `LLM_PROVIDER` selects nothing and fails the boot on any value but unset or
  `vercel`; `AI_GATEWAY_BASE_URL` fails the boot unless it is `https` on `ai-gateway.vercel.sh`.
  `service.yaml` no longer sets `LLM_PROVIDER` or mounts `OPENROUTER_API_KEY`. The dead
  `openrouter_metadata` parsing is gone from the worker, `embed-query` and `suggest-part-names`.
- **Guards**: the privacy contract test requires exactly one adapter and no OpenRouter mention in
  production sources; `provider-disclosure.test.mjs` checks `service.yaml` and the factory, and
  `backend-scripts.yml` now filters on all of `worker/src/llm/**`.
- **Evals**: the promptfoo configs call the gateway with `AI_GATEWAY_API_KEY`; reasoning-off uses
  the gateway's `effort: "none"`. Their inputs were checked and are all synthetic, and the README
  says they must never run on real data.
- **Deploy**: code via `deploy.sh`, settings via `deploy-config.sh`, either order. Delete the
  `OPENROUTER_API_KEY` secret only after `deploy-config.sh` has applied the new `service.yaml`.
  Decision 005 has the amendment. The `llm_calls` migration is unchanged.

## 2026-09-30 — Accepted: app-scoped sessions (decision 022, GOO-853 spike)

- Measured locally: for one uid, a BecomingOne session creates GoodParts journal entries through
  `submit_entry`, reads the journal and reads, writes and deletes `entry-audio`, and a GoodParts
  session reads and deletes BecomingOne reflections. A different person's session sees nothing.
  Every per-user policy is owner-only, and the 38 SECURITY DEFINER RPCs bypass RLS.
- Proposed option (a): bind each session to an app at sign-in from server-verified evidence (the
  id_token `aud` for Apple and Google, App Attest or Play Integrity for phone login), stamp an `app`
  claim with the custom access token hook, add RESTRICTIVE policies, and guard each RPC. A local
  prototype confirms the hook, policy and storage parts; RPCs need explicit guards.
- Options (b) separate projects and (c) token exchange are costed in the decision. Nick chose (a)
  on 2026-09-30, keeping ADR 021 D1, and accepted N2–N4. The build is filed as Backlog
  (GOO-854–858, BOI-24, SAT-121, SIM-236); nothing is built yet.

## 2026-09-30 — Account-deletion scope manifest (GOO-849)

- `supabase/manifests/account-deletion-scope.json` places every column with a foreign key to
  `auth.users` under the app whose data it holds (GoodParts, BecomingOne, Shanks Awareness
  Training, Simple Rituals), the account-level rows, or `retained`. `node
  scripts/generate-app-contracts.mjs` copies it to the GoodParts app, whose delete dialog must
  name every app in it.
- `scripts/account-deletion-scope.test.mjs` holds the manifest equal to GOO-827's coverage lists
  in `claim_covers_every_account_fk_test.sql`, which pgTAP holds equal to the schema, and checks
  that the public deletion pages name every app. A new app's table fails there until it is placed.
- `delete_account_cascades_every_account_fk_test.sql` (pgTAP): every foreign key to `auth.users`
  is ON DELETE CASCADE except `account_merge_claims.anon_user_id` (SET NULL), which the
  manifest lists as retained.
- `app_simplerituals` is created by `apps/simplerituals/supabase/migrations`, not the backend's, so
  local pgTAP cannot see it. The manifest marks its columns `schemaInAppMigrations`, and the test
  parses every `apps/*/supabase/migrations` directory and holds its foreign keys to `auth.users`
  equal to those columns, so a new app-owned table fails until it is placed. Prod matched on
  2026-09-30: 33 cascading columns plus `account_merge_claims.anon_user_id` (SET NULL).
- BecomingOne, Shanks Awareness Training and Simple Rituals are flagged
  `onlyWhatWasSavedToThisAccount`: the shipped BecomingOne and Simple Rituals builds keep their data
  in Firebase (`keepsDataElsewhere`), so the copy claims only rows saved to this account.
  `backend-scripts.yml` filters on `apps/*/supabase/migrations/**` as well.

## 2026-09-30 — The account claim carries Shanks Awareness history (GOO-827)

- **Bug**: `claim_anonymous_data` re-owned BecomingOne's `reflections` and `meditation_sessions`
  but not their Shanks copies, `shanks_reflections` and `shanks_meditation_sessions`
  (20260913000002). Both cascade from `auth.users`, so the claim's final delete of the anonymous
  user erased that user's Shanks reflections and sessions. Latent since 2026-09-13: production
  holds 0 rows in both tables and 0 consumed claims, and no shipped client mints a claim from a
  Shanks session (only GoodParts' `journalAccount.ts` calls `create_merge_claim`).
- **Fix**: migration `20260930000005_claim_carries_shanks_history.sql` restates the function from
  production's `pg_get_functiondef` (md5 `762fe765…`, identical to `20260930000003`) with one
  block added in step 3: drop an anonymous `shanks_meditation_sessions` row whose
  `client_session_id` the destination already holds (the table's unique key and the client's
  idempotency key, upserted with `ignoreDuplicates`, so the destination's row wins), then re-own
  both tables. `CREATE OR REPLACE` only; owner, `SECURITY DEFINER`, `search_path` and grants
  unchanged; no data rewritten.
- **Guard**: `tests/claim_covers_every_account_fk_test.sql` lists every column with a foreign key
  to `auth.users` (outside `auth`), as `schema.table.column`, as moved, handled or excluded with a
  reason, and fails on one listed nowhere, including a second such column on a listed table (proved
  in the test with a probe column). Its checks on the function body are textual: they match each
  moved table's re-own and each handled table's carry `insert` on the source with comments
  stripped, so a commented-out statement fails, but a statement in a dead branch would not. It
  found one more gap, left excluded and filed as GOO-829: `processing_withdrawals` is not carried,
  so a claim drops an anonymous withdrawal of consent. GOO-829 also records that
  `meditation_sessions` keeps its plain update, whose unique key can fail a claim.
- **Behaviour**: `tests/claim_moves_every_moved_table_test.sql` runs a real claim over one
  anonymous row in each moved table no other claim test covered (`insights`, `insight_entries`,
  `meditation_sessions`, `reflections`, `prompts`, `rc_webhook_events`, `parts_knowledge_base`).
  Mutation-checked locally: commenting out the `part_visits` and `reflections` re-owns and dropping
  the `rate_limits` carry each fail the guard, and the `reflections` one fails this file too.
- **Verified**: local `supabase db reset` + `supabase test db`: 96 files, 1749 tests pass
  (origin/main baseline 93 files, 1725 tests, all passing; the delta is the three new files).
  Migration hygiene, Squawk 2.62.0 (0 issues), `generate-app-contracts --check`.

## 2026-09-30 — supabase-js held at 2.116.0; the pin guard covers goodparts-web (GOO-793)

- **Decision: hold at 2.116.0, do not take 2.117.x.** 2.117.0–2.117.2 change auth (passkey
  API on by default, the stored session returned when a refresh loses to another tab) and
  postgrest typing for large relationship unions. None of it reaches the service-role
  worker or the edge functions, and there is no advisory. The app bump is not free: every
  lockfile `package@version` feeds the app's `bundled-license-notices` fingerprint
  extraSource, so it moves the runtime version and needs a store build. Revisit with the next
  store build or an advisory, and bump every home in one PR. Recorded in
  [001-tech-stack](../decisions/001-tech-stack.md) and the script header.
- **New homes**: `scripts/check-supabase-js-pins.mjs` now reads
  `apps/goodparts-web/package.json` and its `package-lock.json`. Web declared `^2.112.1`, a
  range, so a grouped Dependabot PR for `/apps/goodparts-web` could move web alone. Web now
  pins `2.116.0` exactly. Its lock already resolved 2.116.0, so only the root spec line
  changes (`npm ci` accepts it; a regeneration with current npm leaves the same one-line diff).
- **Dependabot ignores it**: the `/apps/goodparts` and `/apps/goodparts-web` entries in
  `.github/dependabot.yml` ignore `@supabase/supabase-js` outright. Both group `*`, so each
  weekly PR would otherwise carry 2.116.0 → 2.117.x for that home alone, and the Scripts check
  that catches it is not required (only `ci`, `deps`, `actionlint` are), so the PR could merge
  (and web deploys on merge). The script now fails if a Dependabot entry for a pinned home lacks
  an unscoped ignore (`dependabotGaps`); the worker has no entry and passes. `backend-scripts.yml`
  filters on `dependabot.yml` so an edit to it runs the check.
- **Ranges fail**: `packageJsonPin` reads a non-exact spec as `range <spec>`, which can never
  agree with an exact pin. A range fails even when its lockfile happens to agree today.
- **Functions**: already enumerated from `supabase/functions/` (any dir with an `index.ts`,
  not `_`-prefixed), so `recall-answer` was already a home. The real-tree test now names it
  and the web files, and expects at least 14 homes. `--json` lists 14: app, web and worker
  package.json + lock, and deno.json + deno.lock for embed-query, recall-answer,
  suggest-part-names and transcribe.
- **CI**: `backend-scripts.yml` path filters (both triggers) add the web `package.json` and
  `package-lock.json`, the files the check now reads. `goodparts-web.yml` already runs on
  `apps/goodparts-web/**`. Dependabot is unchanged: no home ignores supabase-js there, so a
  grouped web PR that carries it now fails the Scripts check instead of merging silently.
- **Verified**: `node scripts/check-supabase-js-pins.mjs` (14 homes agree),
  `node --test 'scripts/*.test.mjs'` 165/165, including scratch-tree cases for web-only drift,
  a range in web's package.json and a later-added function drifting; goodparts-web
  `npm test` 176/176, `typecheck` and `build`; root `scripts/check-licenses.mjs`. Deploys
  nothing. Web picks up the identical resolved version on its next Vercel deploy.

## 2026-09-30 — Grounded recall reads its evidence as a tagged result (GOO-789)

- New `worker/src/recallEvidence.ts`: `readRecallEvidence(userId, embedding, limit)` returns a
  user's own `enriched` entries nearest a question vector, as `{ ok: true, rows }` or
  `{ ok: false, reason: 'thin' | 'invalid_input' | 'withdrawn' | 'lookup_failed' }`. It never
  returns an empty result for a failure, unlike `retrieveSimilarEntries`, which keeps returning `[]` for the
  best-effort pipeline stages.
- One transaction with `lock_timeout = 2s`, `statement_timeout = 5s` and
  `hnsw.iterative_scan = strict_order`. It reads the collection withdrawal with
  `collectionGate`'s predicate first, then `entries left join entry_imports`, filtered on
  `coalesce(source_kind, source)` against `RECALL_PROVENANCE` (`take`, `import`, `chatgpt`,
  `text`, `file`, `journal_export`) and capped at `RECALL_EVIDENCE_LIMIT` (20). An unknown
  provenance is dropped in SQL and again in TypeScript. Undated imports carry
  `written_at = null`.
- Nearest is not related: a row counts only within `RECALL_MAX_DISTANCE` (0.8 cosine distance,
  a similarity of 0.2; provisional until the answer path has real questions to tune on), and
  fewer than `RECALL_MIN_EVIDENCE_ROWS` (2, the app's `RECALL_MIN_ENTRY_EVIDENCE`) such rows is
  `thin`. Each row carries its distance.
- A failure logs the user id and the error's code and message only, never the bound parameters.
- It has no caller yet and changes no existing behaviour. It is the reference read contract for
  the recall answer path (GOO-788 or a follow-up, an edge function under decision 010). No
  migration.
- Tests: `recallEvidence.test.ts` (every `invalid_input` branch, `lookup_failed` from a thrown
  Error or non-Error, `withdrawn`, the limit cap, the provenance filter) and
  `recall-evidence.integration.test.ts`. The integration cases cover own rows with provenance,
  other users' rows, unfinished entries, withdrawn, a single related row as `thin`, and a user
  with 25 unrelated entries who gets `thin` rather than the nearest 20. They also hold an ACCESS EXCLUSIVE lock on `entries` from a second connection and
  assert `lookup_failed` with 55P03 inside the lock timeout.

## 2026-09-30 — An unsent letter records its addressee, and is reflected as a letter (GOO-786)

- Migration 20260930000001 adds four nullable columns to `public.entries`: `letter_kind`,
  `letter_part_id`, `letter_person_id` and `letter_addressee_name`. There are no foreign keys, and
  the NOT VALID CHECK constraints fix the kind list, each kind's shape and a 1–120 character name.
  It also adds two client RPCs, `submit_letter_entry` and `submit_audio_letter_entry`. Each calls
  the existing admit unchanged and then stamps the letter in the same transaction. Neither
  existing admit RPC is re-signed, so old clients, the MCP route and the three-argument delegator
  are untouched.
- `assert_letter_addressee` (no client grant) resolves a part id against the caller's own `parts`,
  and a person id against the caller's own `persons` of kind `person`. It refuses a pending part
  named Self, or a roster part whose name spells Self (`letter_self_is_not_a_part`), and snapshots
  the name. A replay stamps a letter only on a row its own transaction inserted or re-admitted, never
  on a plain entry an earlier transaction committed. Its five codes are in the
  admission manifest as `provesNoEntryRow: false` and `recoverable: true`. The hygiene check now
  covers all three new functions.
- The worker's reflect-entry stage reads the letter in its own statement (generic on 42703/42P01)
  and adds a LETTER section chosen by kind (`letterMode.ts`). The crisis, depth and exile-consent
  gates stay outside it, and an unconsented exiled addressee is never named. Nor is a part
  addressee whose id no longer resolves (merge, delete, claim fold), or a typed part name matching an
  unconsented exile in the roster. A part letter whose addressee resolves to the owner's roster
  counts that part as present, so it is reflected even when enrichment tagged no part. With no
  letter, the prompt is byte-identical. This takes effect only when the worker is redeployed.
- A letter is private and never sent: nothing adds a send or share column or API. Decision 019.

## 2026-09-30 — A journal export suggests parts; the user confirms them (GOO-785)

- Decision [020](../decisions/020-suggest-only-import-sources.md) amends 017 §4 for one class. An
  imported journal (`entry_imports.source_kind = 'journal_export'`) no longer writes `parts` at
  analysis: analyze still writes the title, mood, themes and summary, skips `upsertParts`, and
  post-enrichment runs `[embed, suggest-parts]` (`SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES`).
  suggest-parts makes its own model call (`SUGGEST_PARTS_SYSTEM`; analyze's SYSTEM and its eval
  mirror are untouched) and writes candidates, merged by canonical name across the batch, at
  confidence 0.6 or more and at most five per entry. `chatgpt`, `text` and `file` imports keep
  auto-creating parts, and detect-persons keeps writing people for every class. The gate is one
  constant, `SUGGEST_ONLY_SOURCE_KINDS`; the core lane, `ENTRY_STAGE_KEYS` and `entry_status` do
  not move, so no generated app contract changes.
- Migration 20260930000002 adds `parts.triggers` and `parts.beliefs` (`text[]`, default `'{}'`,
  at most 16 each), three source-agnostic tables (`part_suggestion_runs`,
  `part_suggestion_run_entries` as the idempotency ledger, `part_suggestions`; their `source_kind`
  checks also admit `therapy_session` for GOO-713), the `security_invoker` view
  `part_suggestion_run_status` (`pending`, `ready`, `unparseable`, `empty`), and three RPCs:
  `confirm_part_suggestion(id, name default null)` links every evidence entry through
  `reconcile_part` (first seen and frequency from the journal's dates, folding into an existing
  part by canonical name or alias) and unions the triggers and beliefs onto the part;
  `dismiss_part_suggestion` and `dismiss_part_suggestion_run` close open rows and stay open after a
  withdrawal. Owner SELECT only; no client DML.
- Migration 20260930000003 restates `claim_anonymous_data` from `pg_get_functiondef`: it re-owns
  the three tables, repoints `existing_part_id`/`resolved_part_id` through `_part_fold`, unions
  `triggers`/`beliefs` in the parts fold, and fills the "adds to X" hint on an open suggestion
  whose name matches a destination part.
- Migration 20260930000004 restates `merge_parts` and `undo_merge` from `pg_get_functiondef`. A
  merge unions the absorbed part's `triggers`/`beliefs` onto the survivor and repoints suggestions
  that named it. `undo_merge` restores both parts' lists, and its defaults gain the two keys, so an
  undo of a merge recorded before the columns existed does not fail with `not_null_violation`.
- Every path suggest-parts controls settles the entry in the ledger (`suggested`, `empty`,
  `unparseable`, `crisis`, `skipped`, `failed`), so a batch leaves `pending`. An unparseable
  answer writes no suggestion and no part. A failed model call, or a throw from the stage's own
  write, is settled as `failed` (read as `unparseable`, counted in `failed_count`), which a later
  delivery of the entry may replace. An entry that names a suggestion the user confirmed while the
  batch was running is linked to the confirmed part through `reconcile_part`. Confirming an
  UNKNOWN-role suggestion into an existing part keeps that part's role. `getEntry` reads the class with one left
  join (`import_source_kind`). `ROLE_CATEGORY_GUIDE` and `OWN_EXPERIENCE_GUIDE` moved verbatim to
  `stages/ifs-guides.ts` (re-exported by analyze) so the pure `part-suggestions/` module can share
  them.
- Tests: pgTAP `part_suggestions_test.sql` (now also the cross-account evidence guard, the kept
  role and the `failed` state), `claim_carries_part_suggestions_test.sql`,
  `merge_carries_part_lists_test.sql`, the grant surface; worker unit tests for the pure module, the stage, analyze's gate and the lane;
  `import-lane.integration.test.ts` now asserts both branches (a text import writes its part at
  analysis; a journal export writes none, writes a suggestion, and confirm creates the part with
  `first_seen` from `occurred_at`; a confirm made mid-batch still links a later, earlier-dated
  entry; an unparseable answer leaves nothing but the `unparseable` state). Deploy the worker (`./worker/deploy.sh`) before any client sends `journal_export`.

## 2026-09-29 — Journal-history imports get their own provenance class (GOO-780)

- A journal export (Day One, a notes-app journal, morning pages) had no class of its own: the only
  fit was `'file'`, the same class as any single-author file, so nothing could tell a journal's
  history apart from the generic paste/Day-Zero seed. No shipped client calls `import_entries`
  yet; GOO-621's picker must send `'journal_export'` for a journal, and `'file'` now means a
  non-journal single-author file. Migration 20260929000001 adds `'journal_export'` to
  `entry_imports.source_kind` (a new NOT VALID check, `entry_imports_source_kind_known`, added
  before the inline one from 20260926000002 is dropped) and restates `import_entries` and
  `parse_import_entry` to accept it. Both bodies are otherwise verbatim from their live
  definitions (20260926000012 and 20260926000004).
- Class wiring, not a lane. `entries.source` stays `'take'` or `'import'`, so the worker picks the
  import lane from the row as before (analyze, detect-persons, then embed; no pushes), with no
  worker change and no deploy ordering. Every entry is stamped `trial_counted_at` at admission, so
  `chargeTrialOnce` charges none and the admit gate, which counts `source = 'take'` only, never
  holds one against `c_trial_limit`. Every cap is unchanged, and one import per account covers
  every class: a journal export is not a second allowance.
- Provenance is one join per entry: `coalesce(entry_imports.source_kind, entries.source)` reads
  `take`, `journal_export`, or one of the generic seed classes `text`, `file` and `chatgpt`.
  A therapy transcript (GOO-714) has no class yet, and `import_entries` refuses
  `'therapy_transcript'` until GOO-714 adds one behind its consent gates.
- A journal export uses the text shape (`{"text", "occurred_at"?}`). The chat shape is refused
  for it, so no assistant turn can ride in under this class. `parse_import_entry` now fails closed
  (`invalid_import_kind`) on a kind it does not know, instead of reading it as plain text.
- Tests: `import_journal_export_test.sql` (pgTAP: the class, trial accounting against a 4-of-5
  account and a trial-exhausted one, the shared one-import cap in both directions, replay, and
  per-entry provenance against pasted text, a chat export and a take) and a journal-export case in the worker's
  `import-lane.integration.test.ts` (the map-only lane end to end, the trial counter unmoved, and
  `source_kind` read back per entry). No UI, and no generated app contract moves.

## 2026-09-29 — Worker Sentry 10.75.3 and Vitest 5.0.2 (GOO-802)

- Step 1 of the Sentry v11 upgrade (GOO-771): the v10-to-v11 guide starts from the latest
  10.x. `@sentry/node` is pinned at exactly `10.75.3`, per the exact-pin policy in
  [001-tech-stack](../decisions/001-tech-stack.md); Vitest moves to `^5.0.2` (dev only).
  The lockfile was regenerated with `npm install`. Besides the Sentry and Vitest packages it
  moves only their toolchain (rolldown 1.2.11, vite 8.3.1, `@oxc-project/types` 0.151.0,
  magic-string 1.4.2, why-is-node-running 3.2.2). `@supabase/supabase-js` stays at 2.116.0.
- `initSentry` now passes an explicit `dataCollection` block, `WORKER_DATA_COLLECTION`,
  equal field for field to the SDK's `sendDefaultPii: false` bridge, which is what 10.x
  applies when neither option is set. Behaviour is unchanged. v11 removes that bridge, and
  its own defaults would turn on user info, HTTP bodies, gen-AI inputs and outputs, and
  database query values. `sentry-data-collection.test.ts` checks the block resolves, through
  a real `NodeClient`, to the same settings as a client given neither option.
- The worker needs a Cloud Run redeploy (`worker/deploy.sh`) to run the new SDK; this change
  has not deployed it. No app fingerprint input moves.

## 2026-09-26 — The account claim carries a live subscription (GOO-765)

- Someone who bought while anonymous and then signed in to an existing account lost the
  subscription on the server. The app logs every uid in to RevenueCat, the anonymous one included,
  so the purchase belongs to RevenueCat customer A and the webhook writes it to A's profiles row.
  Signing in to account P switches the RevenueCat customer without aliasing, and the purchase stays
  on A. `claim_anonymous_data` then carried `trial_entries_used` to P and deleted A's row with the
  subscription still on it, because the target's row won for the subscription. P kept a NULL
  status. Since GOO-764 (20260926000005) the gate refuses NULL at the cap, and since GOO-767
  (20260926000013) it counts takes in flight, so a paying user was refused with `trial_exhausted`.
  Nothing wrote P until a Restore on P made RevenueCat TRANSFER the purchase. This is the App
  Review path: the reviewer uses the free takes anonymously, buys, then signs in to the demo
  account.
- Migration 20260926000015 copies A's `subscription_status` and `subscription_expires_at` to P
  when A is `'active'` or `'inGracePeriod'` with an expiry in the future, and P is not live by the
  gate's own test (the same statuses, expiry null or in the future). Nothing is copied otherwise:
  not an expired A (a refund included, which keeps a future period end), not an A still saying
  `'active'` after its expiry, not an A with no expiry, and never into a live P. The ordering key,
  `subscription_updated_at`, becomes `greatest(P's, A's)`. Besides the A with no expiry (below),
  two cells differ on purpose from the issue's "carry when newer". An expired P takes a live A
  even when P's event is the later one, because the two event streams belong to different
  RevenueCat customers and their times do not rank the entitlements; P's later time stays the key.
  A live P is not touched even by a newer live A: the gate's answer is the same either way, P's own
  stream keeps writing the row, and A's time as the key would make the webhook refuse P's events
  dated between the two. So the claim can only add an entitlement.
- Carrying `'expired'` into a NULL P was rejected. The gate refuses NULL and `'expired'` alike,
  and `admin_operations_snapshot` counts only positive matches, so it would change nothing a
  reader sees. Its event time would still become P's key, and the webhook would then refuse P's
  own events dated before it, for example P's own grant dated before A's expiry.
- An A that is `'active'` with no expiry is not carried (review catch). A TRANSFER without
  `expiration_at_ms` writes that state (`mapEventToUpdates`), so it usually means the expiry is
  unknown, not that there is none. On A, A's own EXPIRATION or refund ends it. Carried to P,
  nothing could: A's events fail on the deleted uid, and P's stream writes nothing until RevenueCat
  moves the purchase to P. Measured before the fix: a user who reinstalls, taps Restore while
  anonymous (TRANSFER from P to A), then signs in to P got `'active'` with no expiry on P, A's
  later refund and EXPIRATION both failed with 23503, and P stayed admitted. Restoring on another
  fresh anonymous install and signing in to a second account gave that account the same. Not
  carrying it leaves the case as main had it: P is refused at the cap until a Restore on P, whose
  TRANSFER applies. Every active product in the RevenueCat catalog is a monthly or annual
  subscription (both lifetime products are inactive), so no first purchase lacks an expiry.
- The key never moves backwards. `upsertSubscription` (`worker/src/db.ts`) applies an event only
  when the stored key is null or older, and the key is RevenueCat's `event_timestamp_ms`, not
  `now()`. With `greatest()`, an event P had already superseded cannot re-apply, and any event newer
  than both still applies, a TRANSFER to P included. When P's time is the later one, P's ordering
  is exactly what it was before the claim. After a TRANSFER from A to P, the revocation for A fails
  with 23503 and the worker skips it (GOO-764); P's grant applies if it is newer.
- Before anything reads A's profiles row, the claim now locks A's `auth.users` row and then A's
  profiles row, both `FOR UPDATE`. The webhook writes profiles without the account lock, so an
  event for A could otherwise commit after the carry read the row and before the delete, and be
  deleted with it. The profiles lock holds an event that updates A's existing row. It does nothing
  for an event that inserts A's first row, when A bought before `seed_prompts` or a submit created
  one; the `auth.users` lock holds that one (review catch), because the insert's foreign-key check
  takes `FOR KEY SHARE` on A's `auth.users` row and only `FOR UPDATE` blocks that. It is taken
  first, so a first row already mid-insert commits before the profiles lock looks for it. The
  function's owner, `postgres`, holds UPDATE on `auth.users`, which `FOR UPDATE` needs; the claim
  already deletes that row at its end. Measured on a throwaway database with two sessions and the
  claim held for three seconds by a temporary trigger. With the locks, a renewal of A's existing
  row and a first purchase for A with no row each waited for the claim, then failed with 23503
  when it committed; the worker answers a grant that fails that way with 500, and RevenueCat
  retries. Without them, each returned one row at once and the claim then deleted that row, while
  the worker would have answered 200. Lock order: A's entries (step 3), A's `auth.users` row, A's
  profiles row, then P's profiles row (the trial upsert). `chargeTrialOnce` locks one entry and
  then one profiles row, the webhook writes one row per statement, and both submit RPCs take the
  account advisory lock first, so there is no cycle.
- Who reads the carried values: both submit RPCs' gate; the app, which reloads the profile after a
  claim and treats `'active'` or `'inGracePeriod'` as subscribed (`RecordingProvider.tsx`);
  `hasSubscriptionAccess` in `apps/goodparts-web` (OAuth consent and the upgrade page); and
  `admin_operations_snapshot`, whose `active_subscriptions` no longer drops by one when a claim
  deletes a paying anonymous account.
- The function is restated from `pg_get_functiondef` of its newest definition,
  20260926000003_claim_carries_entry_imports.sql. The diff against main has three hunks: the lock
  block, one comment line in step 4 (the profiles comment no longer lists the subscription among
  what the target's row keeps), and the carry, which runs after the `trial_entries_used` upsert so
  that P has a row. Owner, SECURITY DEFINER, both SET clauses and the grants (`postgres`,
  `authenticated`, `service_role`) are unchanged. It applies to production on merge. There is no
  backfill: claims already redeemed have deleted their anonymous rows, and nothing records where
  they went.
- `tests/claim_carries_subscription_test.sql` (52 assertions) runs fifteen claims as the
  destination's own session: a live A into no row, into a NULL row (grace period), into an expired
  P that is older and one that is newer, and into a P saying `'active'` past its expiry; a live P
  against a newer expired A, against a newer live A (P in grace, P active with no expiry, and P
  active for a year against A's week); a refunded A (expired, period end in the future) and a
  lapsed `'active'` A into a NULL P; an `'active'` A with no expiry into the expired TRANSFER donor
  and into no row; an A with no row; and the App Review pair. It then replays
  `upsertSubscription`'s statement against the results. An event older than the carried key is
  refused, a TRANSFER to P applies, and a redelivered event from before it is refused. Where P's
  later time was kept, an event between the two times is refused and a newer one applies. Where
  nothing was carried, P's own grant dated before A's refund still applies, and a Restore's
  TRANSFER to P applies. The App Review account is admitted past the cap by `submit_entry` and
  `submit_audio_entry`; the account with nothing carried is refused by both. Two source pins check
  the `auth.users` lock comes before the profiles lock, and the profiles lock before the trial
  upsert, the carry and the delete. On main, 13 fail: the six carries, the stale-event pair, the
  two admits and the entry count after them, and both pins. Each of 24 single-change variants of
  the function (the carry dropped or unconditional, each half of each liveness test removed or
  narrowed, the key taken from one side or `now()`, either lock removed, moved or weakened) fails
  at least one assertion.
- Not covered, and the follow-up. After the claim nothing maps A to P: `account_merge_claims` has
  no destination column, and `anon_user_id` is set null when A is deleted. A's later events fail on
  the deleted uid: a renewal or billing issue answers 500 until RevenueCat gives up, and a
  revocation is skipped. So P's carried state stays at A's last event until a Restore on P produces
  a TRANSFER. Each gap below needs the claim's destination recorded, with A's uid kept out of the
  foreign key, and the worker redirecting events for a claimed-away uid.
  - The carried access lasts only until A's current period ends. A renewal is invisible, so P is
    refused again at A's expiry although the store renewed; the server refuses, the app finds no
    entitlement on P's RevenueCat customer, and the paywall offers Restore. For App Review this
    comes fast: Apple's sandbox runs a monthly period in 5 minutes and an annual one in an hour,
    and the RevenueCat webhook integration sends sandbox events to the production worker. This
    migration makes the reviewer's first takes after signing in work; it does not keep them
    working. That needs the follow-up, or the app moving the purchase to P after a claim, before
    the App Review path can be called fixed.
  - A refund is invisible too, and P keeps access until A's carried expiry.
  - P's own late events are ranked against the carried key. P's own EXPIRATION arriving after the
    claim and dated after A's event ends the carried access (no worse than main, where P had none).
    P's own grant dated between P's key and A's key is refused and answered 200. A second anonymous
    account's live subscription is not carried into a P whose carried one is still live.
  - A purchase whose webhook has not landed when the claim runs has nothing to carry, and its late
    grant fails on the deleted A; Restore is the manual recovery. That is unlikely, since delivery
    takes seconds, but it is the reviewer's fast path.

## 2026-09-26 — simpleRitualsAppleRevoke 5xx alert source and junk-token demotion (SIM-215)

- `simpleRitualsAppleRevoke` no longer treats invalid, revoked or already-deleted Firebase ID
  tokens as a generic outage. Those caller-auth failures now answer `401 Unauthorized` and log a
  WARNING with a reason (`malformed bearer token`, `revoked Firebase ID token`, `missing Firebase user`)
  instead of falling into the catch-all `503` + ERROR path.
- The real outage paths stay loud: Apple's code exchange/revoke failures still log
  `Simple Rituals Apple token revocation failed` and answer `502`; unexpected server-side failures
  still log `Simple Rituals Apple revocation request failed` and answer `503`.
- `backend/firebase/render-simple-rituals-apple-revoke-alert.mjs` is the repo-owned source for a
  Cloud Monitoring log-match alert named `simpleRitualsAppleRevoke 5xx`, wired to Nick's
  notification channel at apply time. It now validates the full
  `projects/goodparts-prod/notificationChannels/<id>` resource-name shape and scopes the log
  filter to `resource.labels.service_name="simpleritualsapplerevoke"` rather than a URL
  substring. `backend/firebase/README.md` now documents rendering, applying and verifying that
  alert, and the function contract table reflects the new `401` path.

## 2026-09-26 — The recovery sweeps fail a take after three requeues (GOO-769)

- `recover_unsubmitted_transcriptions` requeues a transcription whose job has sat `running` for
  45 minutes before AssemblyAI accepted the audio. `reconcile_abandoned_pipeline_jobs` requeues an
  `entry_pipeline` run whose job has gone 15 minutes without a write. Neither counted. A take whose
  step failed the same way every time, for example an upload that throws because the Storage
  object is gone, went round for ever. The sweep resets the job to `pending`, which the
  20260920000014 trigger turns into a new generation, and sends a message for it. `claimJob`
  advances `attempt` again and the step throws. The redelivery names the older generation, so
  `claimJob` refuses it and the drain archives it, and the job sits `running` until the next
  sweep. The drain's `readCt > maxAttempts` ceiling never fires, because every cycle starts a new
  message, and `reconcile_stuck_transcriptions` fails only a take already submitted to AssemblyAI.
  The entry never became `'failed'`, so the app never offered Retry, and since GOO-767 the take
  held one of the five free-trial places.
- Migration 20260926000014 adds `pipeline_jobs.recoveries integer not null default 0`, a
  catalog-only change on PostgreSQL 17 because the default is a constant. Each requeue adds 1. A
  new BEFORE UPDATE trigger, `pipeline_jobs_restart_recoveries`, sets it back to 0 whenever the
  job leaves `'done'` or `'failed'`: a Retry or re-analysis (`reanalyze_entry`), a re-admit through
  `submit_entry` or `submit_audio_entry`, and a late webhook recovering a timed-out transcription.
  The sweep's own move from `running` to `pending` keeps the count. The trigger function has
  `search_path = ''` and no EXECUTE for `public`, `anon` or `authenticated`, the same ACL as
  `pipeline_jobs_advance_generation`.
- Why not `attempt`: it is a generation, and nothing lowers it. Every claim and every reset
  advances it, the trigger turns the re-admits' `attempt = 0` into the old value plus 1, and
  `reanalyze_entry` adds 1. A cap on it would fail a retried take at its first stall.
- One budget per admission. The job does not pass through `pending` between transcription and the
  pipeline, so requeues spent before AssemblyAI accepted the audio still count once the pipeline
  starts. Separate counters per phase were the alternative, and more code.
- Three requeues, then the fourth stall fails the take. Each function declares
  `c_max_recoveries constant integer := 3` rather than taking a parameter: pg_cron calls both with
  no arguments, and a new parameter would add an overload instead of replacing the function. A
  live pipeline run writes the job at every stage boundary, so the 15-minute sweep finds only a run
  that died or a stage that hung for more than 15 minutes, and the reset run could not finish in
  either case because its generation is superseded. `reserveTranscriptionSubmission` stamps the
  job just before the upload, so an upload still running after 45 minutes was already reset and
  discarded. Three leaves room for three such stalls, such as a deploy, an instance recycle and
  one oversized upload. A transcription that never reaches AssemblyAI is failed 180 to 200
  minutes after its first claim (4 × (45 + up to 5) minutes); a pipeline run, 60 to 80 minutes.
- One finding is not a stall, and the pipeline sweep no longer counts it against the cap. After
  the webhook, `completeTranscription` leaves the job `running` at the `transcribing` stage, with
  the time the reservation stamped before the upload, until the `entry_pipeline` claim. When the
  upload and transcription took more than 15 minutes, the sweep finds a take that is only waiting
  for its claim and requeues it, as before this change. The pipeline sweep's cap now skips a job at
  the `transcribing` stage, and its requeue takes such a job whatever its count, so a take that
  used its three recoveries during transcription is requeued rather than failed without a single
  analysis attempt. The requeue moves the stage to `received`, so the exemption applies once per
  admission, and it still adds to the count. A pipeline run that dies after its claim and before
  its first stage write also leaves the stage at `transcribing`, and gets the same single
  exemption.
- The failure. Each sweep gains one statement between its lock loop and its requeue, with the
  requeue's own predicate plus `recoveries >= 3` (and, in the pipeline sweep, a stage other than
  `transcribing`). It fails the entry with a sentence and a code, and the job in the same
  statement, keyed on the entry so the pair cannot split. Entries are locked before jobs, the order
  `failEntryAndJob` and `reconcile_stuck_transcriptions` use. The job's `attempt` advances too, so
  a live run's generation-guarded writes that start after the sweep commits match nothing: without
  it an upload finishing after the cap would clear `audio_path`, set a provider id on the failed
  entry and delete the recording, and the webhook would then discard the transcript. The requeue
  gains `recoveries = j.recoveries + 1` and `j.recoveries < 3` (in the pipeline sweep, or a job at
  the `transcribing` stage). That term is defence in depth: `now()` is fixed for the transaction,
  `updated_at` only moves forward, and every writer that could make a row match between the two
  statements takes the account lock the pass holds or refreshes `updated_at`. Both functions still
  return the number of takes requeued.
- A worker write that was already waiting when the cap landed. A worker statement that blocked on
  the entry row the cap had locked is re-checked under READ COMMITTED against the entry as the cap
  left it, but against the `pipeline_jobs` row it joined as that row was before the cap, so
  `attempt` alone did not stop it. On a throwaway database with two sessions,
  `recordTranscriptionSubmission` then cleared `audio_path` on the failed entry, which the worker
  follows by deleting the recording, and `updateEntryForGeneration` moved a failed entry back to
  `mapping` beside a failed job, where no sweep matches it and the app shows it as processing. Both
  statements now also test the entry's own status, which the re-check does read:
  `recordTranscriptionSubmission` requires `'transcribing'`, and `updateEntryForGeneration`
  refuses `'failed'`. No caller of either writes to an entry in any other state on purpose.
- Retry. The app's Try again is `reanalyze_entry`, which sent every take to `entry_pipeline`, and
  `processEntry` fails a take with no transcript at once ("transcript missing"). So Retry could
  not recover a take the transcription sweep failed, though its recording is still in Storage.
  `reanalyze_entry` now sends a take with no transcript, no provider id and a stored recording back
  to transcription, the way the `submit_audio_entry` re-admit does: the entry to `'transcribing'`,
  the job to `'pending'` at the `transcribing` stage, and one `q_transcription` message with the
  new generation. Every other take goes to `entry_pipeline` as before. The account lock, the
  withdrawal refusal, the ownership read, the free retry of a failed take and the daily allowance
  for any other are unchanged. Before this change the same Retry failed every take that had no
  transcript and a stored recording, including one failed by the worker's own delivery ceiling.
- Codes and copy. The transcription sweep writes
  `'Transcription failed repeatedly. Please try again.'`, the worker's own delivery-ceiling
  sentence, with `transcription_retries_exhausted`, and the job error
  `'transcription never submitted after 3 recoveries'`. The pipeline sweep writes
  `'Analysis failed repeatedly. Please try again.'` with `pipeline_retries_exhausted`, and the job
  error `'pipeline run abandoned after 3 recoveries'`. `transcription_timeout` did not fit: it
  means a late AssemblyAI webhook may still complete the entry, and `canCompleteTranscription` and
  `withholdCompletedTranscription` match on it. Nothing reads the new codes. No CHECK, enum or
  manifest lists analysis codes, and the `entries.analysis_error_code` column comment now names
  all three. The app selects `analysis_error` only and shows it on the failed card with Try again.
  `canCompleteTranscription` already returns false for both codes: the capped transcription has no
  provider id and the capped pipeline take has a transcript.
- Locks and withdrawal are unchanged. The cap writes only for accounts in `v_uids`, which the pass
  holds through `try_lock_account_for_write`, and reads `has_withdrawn_processing` under that lock
  in the same statement, as the requeue does (20260923000009, 20260923000011). A withdrawn account
  and an account whose lock another writer holds are left alone.
- The three functions are restated from their live definitions: the sweeps from 20260923000009
  and 20260923000011, `reanalyze_entry` from 20260921000001. On a throwaway database with every
  migration applied, `pg_get_functiondef` before and after differs in the sweeps only in the
  constant, the cap statement, the requeue's `recoveries` terms and the pipeline sweep's two stage
  terms, and in `reanalyze_entry` only in the new variable, the entry select and the three writes
  that now choose between transcription and `entry_pipeline`, with their comments. ACLs, SECURITY
  DEFINER, `search_path` and the cron rows are unchanged, and each name still has one function.
  The file applied three times in a row without error. squawk 2.62.0 reports no issues and
  migration hygiene passes.
- `tests/recovery_sweeps_cap_attempts_test.sql` (62 assertions). In each sweep, a take that stalls
  every time is requeued three times and failed on the fourth stall, with the sentence and code
  the app shows, the job failed with `attempt` advanced, and no fourth message. The trial gate
  refuses a new take while the take loops and admits one once it has failed. Retry on a take the
  pipeline sweep failed, the audio re-admit, and a re-analysis of a `'done'` take reset the count.
  Retry on a take the transcription sweep failed returns it to transcription with its recording,
  one `q_transcription` message and nothing on `entry_pipeline`, and its next stall is requeued;
  a timed-out take and an "audio missing" take still go to `entry_pipeline`. A transcribed take
  at the cap that is waiting for its first pipeline claim is requeued, and its next stall fails it.
  A take at the cap with a fresh heartbeat, inside its 45 minutes or already submitted to
  AssemblyAI is not failed, even when the pass holds its account's lock. A withdrawn account, a
  locked account and a withdrawal that lands while the pass takes its locks are left alone. The
  file fails on main because the column is missing. The suite is 87 files, 1512 passing.
- `worker/src/__tests__/integration/recovery-cap-race.integration.test.ts` holds each sweep's
  transaction open while `recordTranscriptionSubmission` or `updateEntryForGeneration` waits on
  the entry row, then commits it. Without the new status terms both writes apply; with them both
  return false and the entry stays failed. It also checks that both writes still apply for a
  take in flight. The worker's integration suite is 20 files, 113 passing, and its unit suite is
  99 files, 1188 passing.
- Mutants. Of 41 distinct mutants of the migration, 39 fail the pgTAP file. The two that pass
  relax the requeue's `recoveries < 3` to `<=` in either sweep, the defence-in-depth term above.
- What is left. Retry on a take whose Storage object really is gone sends it back to
  transcription, where it loops again for about 3 h 20 min before it is failed a second time, and
  it holds its trial place meanwhile. `openAudioStream` throws the same way for a missing object
  as for any other Storage failure, so the worker cannot fail it at once. A take that timed out
  after AssemblyAI accepted it, or whose upload was missing when the worker first looked, has no
  recording to retry, and Retry still fails it with "transcript missing", as before.
- A transcription outage longer than the cap's three hours or so now fails the takes caught in
  it instead of leaving them looping. Retry recovers each of them once the outage ends.
- Not reproduced, from reading the worker: a take that crashes the whole instance also stops the
  other accounts' runs executing beside it. If they are requeued together and read in the same
  batch again, they can stall in step and be capped with it. They keep their transcripts, so Retry
  recovers them.
- The sweeps send no push: a capped take gets no failure push and no Live Activity end push, the
  same as `reconcile_stuck_transcriptions`. A card it leaves open ends when the app next loads and
  finds nothing in flight, or at iOS's eight-hour limit. The failed job no longer counts as pending
  in the worker's `batchStateFor`; a looping take, claimed again every cycle, used to count for
  ever and so held back the end push for the account's other takes.
- The migration applies on merge. The two worker guards need `backend/worker/deploy.sh`. They read
  only columns that exist on main, so the worker can deploy before or after the migration; until
  it does, the race above can still land a write on a capped take. No app change.

## 2026-09-26 — The free-trial gate counts takes still in the pipeline (GOO-767)

- `submit_entry` and `submit_audio_entry` refused a new take from an account that is not
  subscribed once `profiles.trial_entries_used` reached 5. A take reaches that counter only
  through the worker's `chargeTrialOnce`, at completion, so that a failed take never uses up the
  trial (GOO-551). A take therefore counted nowhere while it was in the pipeline: a
  never-subscribed account with 4 completed takes could send several more back to back and every
  one passed, bounded only by the 50-a-day quota. MCP-key and OAuth-client submits reach the same
  gate and had the same gap.
- Migration 20260926000013 adds this account's uncharged takes to the count: entries with
  `source = 'take'`, `trial_counted_at` null and a status other than `'failed'`. A new take is
  refused when `trial_entries_used` plus that number reaches 5. With 4 charged and 1 in flight the
  new take is the sixth and is refused; with 3 charged and 1 in flight it is the fifth and is
  admitted.
- Why each term. A stamped take is already in `trial_entries_used`, including a charged take that
  a re-analysis sends through the pipeline again. A failed take is not charged and does not count;
  a Retry or a re-analysis puts it back in the pipeline, and from then on it counts. `'enriched'`
  is not excluded: the worker marks a take enriched before it charges it, and a stranded
  completion can stay in that state for about three minutes until `drainStrandedCompletions`
  charges it. Imports are stamped at admission (decision 017), and the source term keeps an
  unstamped one out as well.
- The count is read in the same statement as `trial_entries_used`. `chargeTrialOnce` stamps the
  entry and increments the counter in one transaction, and one snapshot sees both or neither, so a
  charge that lands during the gate does not change the sum. Both RPCs take
  `lock_account_for_write` before the gate, so a concurrent admit from the same account has
  committed before the count runs.
- Unchanged: the replay of a client key or storage path and the re-admit of a failed entry run
  before the gate and are never refused by it. Subscribed accounts are not affected. Imports have no
  trial gate. `claim_anonymous_data` re-owns the anonymous account's entries with their stamps and
  adds its `trial_entries_used` to the destination's, so the destination's gate counts the claimed
  takes that are still in flight.
- Rows that start counting at once: an `'enriched'` take with no stamp, whose charge was lost
  (`afterCompletion` reports it and never retries) or which predates the GOO-551 backfill without
  being stamped by it, is now held against the trial although `trial_entries_used` never counted
  it. It was analysed, so that is the honest count.
- Both functions are restated from their live definitions in 20260926000005. On a throwaway
  database with every migration applied, `pg_get_functiondef` before and after differs only in the
  `v_in_flight` declaration, the profiles select and the comment above it, and the comparison.
  Grants, SECURITY DEFINER and `search_path` are unchanged, and the file re-runs cleanly. The count
  is an index scan of `entries_user_status_idx` on the account's `user_id`, filtered on the row;
  it runs on every new admit and never on a replay or a re-admit.
- The app's own check (`apps/goodparts/src/data/trial.ts`) still reads `trial_entries_used`
  alone, and the app has no count of uncharged takes to add to it without a new endpoint. It stays
  a fail-open pre-check that decides whether to show the paywall before recording, and the server
  is the authority. A user with takes in flight can start a take that the server then refuses with
  `trial_exhausted`, which opens the paywall and keeps the recording on a failed card, as for any
  other refusal (GOO-764). Bundles without the GOO-764 OTA show the raw token instead, as they
  already do for every trial refusal.
- What is left. A Retry or re-analysis of a failed take is not gated, so `trial_entries_used` can
  still pass 5 by one for each failed take retried after a new take took its place, as before. A
  timed-out transcription is `'failed'` and does not count, but a late AssemblyAI webhook can still
  complete and charge it.
- A take that never reached `'enriched'` or `'failed'` counted for as long as it looped, and no
  sweep failed it. Two such loops predate this change. A transcription whose upload keeps throwing
  before AssemblyAI accepts it, for example because the Storage object is gone, is requeued by
  `recover_unsubmitted_transcriptions` once its job has sat `running` for 45 minutes. An
  `entry_pipeline` run whose worker dies without throwing is requeued by
  `reconcile_abandoned_pipeline_jobs` after 15 minutes. Neither sweep capped the attempts, and
  `reconcile_stuck_transcriptions` fails only a take already submitted to AssemblyAI. The app offers
  Retry only on a failed take. Such a take used to cost the trial nothing; this change made it hold
  one of the five places until it completed, which could be never. On a throwaway database, a take
  requeued twice by `recover_unsubmitted_transcriptions` stayed `'transcribing'` and the account's
  fifth take was refused. GOO-769 (20260926000014) fixed this: each sweep now fails the entry and
  its job together once the take has been requeued three times, which takes it out of the count
  and gives the user the Retry card. Production had no uncharged, unfailed take when this was
  written.
- Test fixtures: `entry_subject_reference_test.sql` and `submit_entry_test.sql` admitted more than
  five uncharged takes for an unsubscribed account, and now subscribe it. `submit_entry_test.sql`
  subscribes Alice only after her first admit, and first asserts that the admit created her
  profile row, so the test still fails if `submit_entry` stops creating it. It also settles her
  takes before its failed-entry section. `trial_gate_null_status_test.sql` moves its under-cap
  audio control to an account of its own.
  `tests/trial_gate_counts_in_flight_test.sql` (39 assertions) checks each exclusion on both
  `submit_entry` and `submit_audio_entry`, since each carries its own copy of the count. It fails
  18 on main and passes on this change. Dropping or loosening any term of the count, or the
  comparison, in either function alone fails at least one assertion in the suite. The suite is
  86 files, 1450 passing.
- The migration applies on merge. No worker deploy and no app change.

## 2026-09-26 — Day-Zero import opens to clients (GOO-620 PR 3)

- Migration 20260926000012 grants EXECUTE on `import_entries(text, jsonb, text)` to
  `authenticated`. An anonymous session runs as `authenticated`, so an anonymous account can
  import during onboarding and the claim carries the batch at sign-in, which is decision 017's
  main flow. There is no `is_anonymous` refusal: the owner accepted that every anonymous sign-in
  can make one import that neither the trial nor the `entries` rate limit counts, and 017 records
  the cost and what bounds it across accounts. The `anon` role gets nothing, and
  `parse_import_entry` and `entry_imports` stay closed to every client role. The grant is the
  file's last statement.
- `import_entries` sends each entry's `entry_pipeline` message 30 seconds after the previous one,
  in `created_at` order: the oldest writing first, undated entries last, and the first message at
  once. The last of 50 surfaces 24.5 minutes after the first. `pgmq.read` serves visible messages
  by `msg_id`, and the worker runs one user's messages one at a time, so 50 messages visible at
  once would hold the importer's own first take behind the whole batch. While each import
  finishes within its 30-second slot, a take sent during an import waits for about one import.
  Imports that run longer pile up: a surfaced import reads ahead of every take sent after the
  import, so a take can then wait behind most of the batch. Decision 017's PR 3 notes give the
  measured latencies, a model of the wait and the options. The delay is cast to integer:
  `row_number()` is bigint, pgmq 1.5.1 has no `send(text, jsonb, bigint)`, and plpgsql reports
  that only when the function first runs (42883), so without the cast the migration would apply
  cleanly and every import would fail.
- `seed_prompts` counts takes only (`source = 'take'`), matching the worker's seed-prompts stage
  from PR 2. An account whose only writing is imported is still seeded.
- Both functions are restated from their live definitions: `seed_prompts` from 20260921000001 and
  `import_entries` from 20260926000004. On a throwaway database with every migration applied,
  `pg_get_functiondef` before and after the file differs only in the entries check and its
  comment, and in the send and its comment. `import_entries`' function comment and every other
  privilege are unchanged. The file re-runs cleanly.
- Every cap is unchanged: 50 entries, one import per account, 5 words to 20,000 characters per
  entry, and 200,000 characters and 4,000,000 bytes per import. The cost bound is not changed; the
  owner decides it after the maximum-size smoke test.
- A claim during an import: `claim_anonymous_data` re-sends only visible messages (GOO-748), so a
  message still waiting for its slot keeps the anonymous uid. When it surfaces, `processEntry`
  sees the entry's new owner and hands the message over (`requeueEntryPipeline`), as it does for
  a leased message. The claim is unchanged.
- A collection withdrawal made during an import is confirmed only after the last message has
  surfaced and been parked, up to about 25 minutes for 50 entries, because the worker confirms a
  withdrawal only when the account's queues are empty (`withdrawalGate.ts`).
  `reinstate_account_processing` re-sends parked import messages all at once, without the
  stagger.
- Not in this change: `admin_operations_snapshot` still counts imports as entries (weekly
  entries and active users, activation, cost per entry, the SLO and latency cohorts, in-flight
  and stalled counts). That needs a decision per metric and a follow-up that lands before GOO-621
  ships, though anyone with an anonymous session can call `import_entries` directly, and so skew
  those counts, as soon as the grant lands. Decision 017's PR 3 build notes list the app sites
  GOO-621 must change so that an import-only account still calls `seed_prompts`.
- Tests: `import_entries_open_to_clients_test.sql` is new (17 assertions): the grant for an
  anonymous and a signed-in session, the `anon` refusal, the 0, 30 and 60 second spacing and the
  50-entry spread, a take read ahead of hidden imports, a surfaced import read ahead of a take
  sent while it was hidden, and `seed_prompts` for an import-only account and for one with a
  take. `import_entries_test.sql` now expects the grant and makes its refused call as `anon`.
  `claim_carries_entry_imports_test.sql` expects the hidden message to stay for the worker's
  handoff. `client_grant_surface_test.sql` gains the `authenticated` row, which
  `scripts/check-grant-drift.mjs` also compares with production. A comment in
  `admit_withdrawn_collection_test.sql` is updated.
- Merge only after 017's deploy gate: PR 2's worker revision is the only one serving and
  draining. Merging applies the migration to production within minutes.

## 2026-09-26 — an over-long import embeds its opening on the gateway's real refusal (GOO-620)

- The max-size smoke import on worker `00068-fq4` showed the live gateway refusing a 58,215-byte
  CJK entry with `400 type=AI_APICallError` and no error code. PR 2's fallback required
  `context_length_exceeded`, so it never fired and that entry got no vector.
- `embedStage` now treats a 400 with that code or with no code as an over-long input: for text
  over 8,000 bytes it embeds the longest opening within 8,000 bytes. A 400 that names another
  reason is still not retried.
- The rest of the smoke import is recorded in decision 017's PR 2 build notes: all 50 entries
  enriched, $0.473 in chat calls against the $0.60 bound, and no backlog at 30-second spacing.
- Worker-only. It needs a worker deploy before GOO-620 PR 3 opens imports.

## 2026-09-26 — the worker's import lane (GOO-620 PR 2)

- `processEntry` and `processPostEnrichment` pick the lane from `entries.source`, never from the
  queue payload. An imported entry runs analyze and detect-persons, then embed alone: two chat
  calls and one embedding. Both import lists are allowlists, so a stage added to a take list,
  GOO-763's reflection included, does not reach imported writing.
- An import sends no completion or failure push. All four `sendEntryPush` calls are gated, the
  stranded-completion sweep's included. `endLiveActivities` is not gated, so an import ends the
  Lock Screen card on every path where a take does.
- Forecast's mood history and memory synthesis's recent window read takes only. Similarity echoes
  carry the date the writing belongs to: `occurred_at` for a dated import, `created_at` for a take,
  and no date for an undated import.
- The onboarding seed counts takes only and no longer checks parts, matching PR 3's
  `seed_prompts`.
- When the gateway rejects an entry over 8,000 bytes with a 400 and the error code
  `context_length_exceeded`, embed retries once with the longest opening within 8,000 bytes, so a
  20,000-character import in a dense script still gets a vector. A 400 for any other reason is not
  retried.
- Worker-only: no migration, no change to `entry-stage-keys.ts` or the generated app contract.
  Takes behave as before. Decision 017's PR 2 build notes carry the deploy gate and the rollback
  rule: once any imported entry exists, fix forward rather than roll the worker back past this
  change, because Retry and the older recency and seed checks would still reach existing imports.

## 2026-09-26 — list_visits takes an optional kind (GOO-706)

- `20260926000011` replaces `list_visits(uuid, integer)` with `list_visits(uuid, integer, text)`.
  The new `p_kind` defaults to null, which lists every kind as before. `'part'` or
  `'self_finding'` lists only that kind, and any other value raises `invalid_visit_kind` (22023)
  as `create_visit` does. The self-finding screen's "last five" needed it: filtering in the app
  after a limit let newer part Visits crowd every practice out, and the 200-row cap means no
  window fixes that.
- DROP then CREATE, not an overload: a second `list_visits` would make a call naming only
  `p_part_id` and `p_limit` ambiguous. The grants are restated (EXECUTE for authenticated only)
  and `client_grant_surface_test.sql` asserts the new signature. Calls without `p_kind`, from
  every shipped bundle, resolve unchanged.
- `list_visits_kind_filter_test.sql`: five practices list under sixty newer part Visits, null
  lists both kinds, and an unknown or empty kind is refused.
- Applies to production on merge, before the app's OTA publishes. If it has not applied, the app
  gets `PGRST202`/`42883` for `p_kind` and hides the recent practices rather than showing a
  wrong list; it has no unfiltered fallback. Recorded as a cross-surface contract in the root
  `context/evolution/changelog.md`.

## 2026-09-26 — Each entry gets its own IFS reflection, beside the neutral summary (GOO-763)

- The entry screen's "Reflection" card showed analyze's `summary`, a warm recap of what the user
  just said. That field stays a neutral recap on purpose: memory synthesis, the similar-entry echoes
  and retrieval read it as the entry's stand-in, and an interpretive summary would feed the model's
  own reading back into its inputs as the user's words.
- New column `entries.reflection` (`20260926000010`), written by a new post-enrichment stage,
  `reflect-entry`. It offers what the user can't see by rereading the entry:
  - which part seems to be speaking, and what it might be protecting;
  - a pull between two parts;
  - a link to an earlier entry;
  - one open question at the end.
- Enforced in code, because the eval (`worker/evals/reflect-entry.eval.yaml`) showed the prompt
  alone does not hold these:
  - the depth mode comes from `classifyDepth` plus go-deeper consent;
  - EXILE parts are withheld from the prompt unless the mode is exile-forward;
  - a crisis entry, or one with no part left to speak about, gets no reflection and no model call,
    and any earlier reflection is cleared.
  - Output that isn't one closing question is dropped rather than shown.
  - When an exile was withheld, a reflection that still speaks of an unnamed part ("a part of you
    that still feels like that kid") is dropped. The eval showed the prompt lets that through
    about one time in five. The check needs the listed part's name right beside the phrase, and
    runs only when an exile was withheld, so "another part of you" in a two-part polarization is
    untouched. On the eval's no-consent outputs it dropped both genuine slips and none of the
    passes. Each drop is logged.
- `worker/evals/reflect-entry.prompt.js` now mirrors the stage, held by
  `reflect-entry-prompt-sync.test.ts`. Eval: 31/35 on two runs, both safety cases 5/5.
- The migration applies on merge. The stage needs a worker deploy.
- Review follow-up: each EXILE part is shown only under its own go-deeper consent (one granted
  part no longer lets a second, unconsented exile through). EARLIER ENTRIES are earlier by effective
  date, `coalesce(occurred_at, created_at)`, via an optional bound on `retrieveSimilarEntries`. The
  write keys on the entry and the generation fence, not the owner, so a claim that re-owns the
  entry during the model call no longer drops the reflection. The app card switches to
  `reflection` in a follow-up PR, only after the column exists in production.

## 2026-09-26 — The free-trial gate refuses an account that never subscribed (GOO-764)

- `submit_entry` and `submit_audio_entry` never raised `trial_exhausted` for an account whose
  `profiles.subscription_status` is NULL. The column is nullable with no default, and only the
  RevenueCat webhook writes it. An account that has never bought anything keeps NULL, but NULL
  only means the webhook has not written this account: a first-time buyer until the webhook lands,
  the recipient of a RevenueCat TRANSFER the worker failed to apply (below), and an account that
  claimed an anonymous one that had bought, since `claim_anonymous_data` carried
  `trial_entries_used` across but not the status, until GOO-765 (20260926000015) made it carry a
  live one.
  `v_sub in ('active', 'inGracePeriod')` is NULL for it, so
  `if not v_subscribed and v_trial >= 5` is NULL too, and plpgsql reads that as false. Only an
  account the webhook had marked `'expired'` was ever refused.
- Who got through: a never-subscribed user past their five free takes whenever the app's own gate
  failed open. It fails open on purpose when RevenueCat errors, the catalog cannot load, or the
  count is unread (`apps/goodparts/src/data/trial.ts`), and relies on this refusal as the
  backstop. Anyone calling the RPC with their own session, or submitting through an MCP key or an
  OAuth-client token from a never-subscribed account, also got through. All of them got
  unlimited analysed takes, capped only by the 50-a-day quota.
- The gate now reads `coalesce(v_sub in (...), false)`. Migration 20260926000005 restates both
  functions from their live definitions, changing only that expression and the comment above it.
  Grants are unchanged. It applies to production on merge. From then on, such a user's next new
  take past five is refused with `trial_exhausted`. Replays and re-admits of a failed entry run
  before the gate, as before, so no take that was already saved is newly refused.
- The fix opens a window for a first-time buyer. Their status stays NULL until the RevenueCat
  webhook reaches the worker: seconds normally, minutes when RevenueCat retries a delivery. The
  app unlocks at once from the SDK's entitlement (decision 007: either source unblocks), so a
  take recorded in between, which this bug used to admit, is now refused. The app half of this
  change (`apps/goodparts/src/services/purchaseSyncAdmission.ts`) keeps such a take in the drain
  when RevenueCat, asked afresh at the first refusal, confirms the entitlement: no paywall, and
  the same admit tried again after 2, 5, 10 and 20 seconds. A take the server still refuses fails
  with "Your purchase is still being confirmed" and a Retry, with the recording kept on the device.
  Without the entitlement, the app opens the paywall and keeps the recording on a failed card.
- Bundles without that OTA never recognised this refusal. `fromPostgrestError` renders it as
  `trial_exhausted [code=P0001]`, and they compared the bare code, so they show that token on the
  failed card, report it to Sentry and never open the paywall, for a buyer in the window and for a
  user who is out of takes alike. Retry saves the take once the server has the purchase. The OTA
  publishes after this merge, so for a while that is every installed bundle.
- A TRANSFER could leave its recipient NULL for good, which the gate now reads as never
  subscribed. `mapEventToUpdates` lists each donor's revocation before the recipient's grant, and
  a donor whose account is gone (Delete My Data, or an anonymous account a claim removed) fails
  the profiles upsert with a 23503. The worker answered 500 before writing the recipient, and
  every RevenueCat retry failed the same way. `handleRevenueCatWebhook` now skips a revocation
  whose account no longer exists, with a warning line and no Sentry event, and applies the rest in
  order. The 23503's shape is not proof on its own (`isUserGoneFkError` reads only the error), so
  the skip waits for `userExists()` to say the account is gone, and a live account or a probe that
  throws answers 500 with nothing after it applied. A grant whose account is missing (the
  create/purchase race) and every other failure still answer 500, so RevenueCat retries them.
  `worker/src/__tests__/revenuecat-webhook.test.ts` covers a deleted donor, one among several, a
  live donor after a deleted one, an EXPIRATION for a deleted account, the failures that must
  still 500, and redelivery. The migration applies on merge, but the worker ships only through
  `worker/deploy.sh`, so until that runs a TRANSFER with a deleted donor still strands its recipient.
- No other path decides subscribed-ness from this column. The only other live functions that
  read it are `admin_operations_snapshot`, which counts positive matches only, and
  `claim_anonymous_data`, which only carries `trial_entries_used` across. No view, policy or
  trigger reads it. The three-argument `submit_entry` wraps the six-argument one. The worker only
  writes the column. `hasSubscriptionAccess` in `apps/goodparts-web` treats NULL as not
  subscribed, and so does the app's `RecordingProvider` unless RevenueCat reports the entitlement.
- `tests/trial_gate_null_status_test.sql` (21 assertions) fails its 7 NULL-status assertions on
  main and passes on this change.

## 2026-09-26 — anon loses SELECT on the GoodParts app tables (GOO-660)

- `20260926000001` revokes anon's SELECT on the eleven app tables, which `20260917000004` had
  granted explicitly. It returned no rows (no policy is `TO anon`), and it stayed only for
  `auth.ts` `currentSessionEntryCount`, which ran without a session. That call has not sent the
  request since GOO-550 (#581), shipped by OTA once #614 unblocked publishing, and in iOS build
  98.
- No other client reads these tables as anon: goodparts-web's MCP route and OAuth helper send
  the user's token, its consent and upgrade pages query only once a session exists, and
  suggest-part-names forwards the caller's JWT.
- `client_grant_surface_test.sql` drops the eleven anon rows. Its list is exact, so a returning
  grant fails it: without the migration, it lists all eleven.
- Local check: a PostgREST read of `entries` without a session now returns 401 `42501`. An old
  bundle that still sends the count is told "unknown", and `anonymousDataGuard` blocks that
  sign-in, which is the safe direction.
- Applies to production on merge.

## 2026-09-25 — Day-Zero import schema lands closed (GOO-620)

- `entries` gains `occurred_at`, `source` (default `'take'`) and `import_id`. Every existing row
  reads as a take, and `submit_entry` and `submit_audio_entry` are unchanged. The three checks and
  the foreign key to `entry_imports` are NOT VALID, so nothing scans `entries`.
- `entry_imports` holds one row per import. It has RLS on, no policy and no privilege for
  `anon` or `authenticated`, so only `import_entries` writes it.
- `import_entries(source_kind, entries, client_key)` admits an import:
  - It allows 50 entries and one import per account. Each entry needs 5 words and at most 20,000
    characters, and the whole import at most 200,000.
  - The entries JSON may be at most 4,000,000 bytes. The size is checked before chat turns are
    stripped, so assistant turns count toward it. GOO-621's client drops non-user turns before
    sending, and its review step mirrors this cap with the others.
  - `occurred_at` is a full timestamp with an explicit offset, from 2000 onwards.
  - Every entry is validated before any is written. A refusal names the entry in DETAIL.
  - A replay of the same `client_key` returns the same batch.
  - It refuses a withdrawn account, a claimed one, a session mismatch and connector tokens.
- It has no client grant yet. The deployed worker would run an import through the full pipeline,
  with pushes, prompts, forecast and synthesis. GOO-620 PR 3 grants it, once PR 2's worker revision
  with the import lane is serving.
- Chat exports are stripped on the server. A `chatgpt` entry is turns with roles, only role
  `'user'` is kept, and a turn with no role refuses the import.
- `trial_counted_at` now has two writers. The worker's `chargeTrialOnce` still stamps a take at
  completion. `import_entries` stamps every import entry at admission, which makes
  `chargeTrialOnce` a no-op for it, so imports never use the trial or the daily `entries` bucket.
- `reconcile_part` and `reconcile_person` date by the entry's effective date,
  `coalesce(occurred_at, created_at)`: the first date is the earliest seen and the last date the
  latest. Signatures are unchanged. This changes takes too: `last_seen` and `last_mentioned` become
  the take's admit time rather than the time it was analyzed, and a re-analysis no longer moves
  them to today. The worker only sorts by these columns.
- `claim_anonymous_data` re-owns `entry_imports`. It first drops a replay key the destination
  already used, and keeps both batches. The part and person folds keep the older first date and
  the newer last date, so an imported 2023 date survives sign-in.
- Migrations 20260926000002 to 20260926000004. Merging applies them to production. No worker
  deploy is needed, and nothing is client-callable until PR 3.

## 2026-09-25 — A silent database socket fails in a minute, not fifteen (GOO-759)

- The worker opens its database sockets itself (`worker/src/db-socket.ts`, postgres.js's
  `socket` option) and destroys one once no byte has crossed it for 60 s, with `ETIMEDOUT`.
  postgres.js fails the queries on it and reconnects for the next, and the GOO-756 streak counts
  it as a dropped connection. Before, a black-holed socket (packets dropped, no RST) held its
  query until TCP gave up, about 15 minutes, with nothing thrown.
- Why not the obvious bounds: postgres.js 3.4.9 has no per-query timeout; `statement_timeout`
  is enforced by the server, whose error comes back on the dead socket, and a session `SET` does
  not stick behind the transaction pooler; `query.cancel()` resolves the query only when the
  server answers on the old socket; TCP keepalive only probes idle sockets.
- Silence is watched through the socket's byte counters, not `socket.setTimeout`: postgres.js's
  TLS upgrade calls `removeAllListeners()` on the socket it wraps, which silently disarmed a
  'timeout' listener (checked against a local TLS server; a test pins the stripped case).
- Margin: the worker's slowest statements in `pg_stat_statements` run about 100 ms, and no
  transaction awaits anything but queries (all LLM, embedding and HTTP calls finish before
  `sql.begin`). The one legitimate silence is a wait on the blocking account advisory lock; one
  that passes 60 s is now cut, rolled back by the server, retried by pgmq's redelivery, and
  reported as a dropped connection rather than hanging the loop.
- Needs a worker deploy (`backend/worker/deploy.sh`) to take effect.
- Follow-up from review: decision 018 records the choice, and tests run postgres.js over real
  TLS to a server that goes silent after the handshake.
- Second review follow-up (#620): the socket now negotiates TLS itself and hands postgres.js the
  TLS socket (`ssl: false`). Destroying the raw socket under postgres.js's own TLS socket left
  that socket reading as open for one I/O phase, and shutdown's `sql.end()` could write into it:
  an `EBADF` with no listener, an uncaught exception. Now the socket postgres.js holds is the one
  destroyed, it reads as closed at once, and postgres.js skips the write. The TLS negotiation
  was checked against the production pooler (TLS 1.3, SNI). Needs a worker deploy.

## 2026-09-25 — The worker reports a run of dropped connections, not each one (GOO-756)

- A database connection that drops under the poll loop or the deletion drain (`ECONNRESET`,
  `EPIPE`, postgres.js's `CONNECTION_*` codes, a terminated or starting-up session, or
  Supavisor's own `FATAL XX000` for a checkout it could not serve) is logged and sends no Sentry
  event.
  The next pass, about 2 s later, is the retry, and postgres.js reconnects for it
  (`worker/src/db-transient.ts`).
- Both sites add to one dropped-connection streak for the process, `dbConnectionStreak`. It sends
  an `error` event once it has lasted 30 s across at least 3 failed passes, under the fingerprint
  `[worker-db-connection-failing]`, with `flow` naming the site that reported (`pollLoop` or
  `drainDeletionRegister`). It is one streak, not one per site. A pooler that resets a query
  every 20 s, alternately under the loop and the drain, leaves each site 40 s between failures,
  so a streak per site ended every time and never reported it.
- A streak ends only on a clean poll-loop pass 30 s after its last failure. The loop calls
  `succeed()` at the end of every pass it finishes; the drain never does, and a drain failure
  earlier in a pass is stamped with the same moment, so that pass cannot end the streak. Before,
  the first clean pass ended a streak, and a flapping outage never escalated. A blip that heals
  is still quiet, since its failures all fall within about 10 s.
- While a streak stays open it reports again every 10 minutes (`REPORT_INTERVAL_MS`), into the
  same issue, instead of going silent after its first event. An open streak is an outage still
  going on; the repeats show it, and one re-opens the issue if it was resolved meanwhile.
- Anything else that fails the poll loop (a refused grant `42501`, a failed login `28P01`, a
  missing relation `42P01`) goes into the loop's own streak. That streak reports on the same
  30 s and 3-failure rule, under `[worker-poll-loop-failing]` with `db_transient: false`, so a
  switch from dropped connections to one of these is reported on its own even after the
  connection streak has reported. Any other drain failure is still reported on its first pass.
  Before this change a database outage sent nothing: the queue read throws into a catch that only
  logged, and `/health` never queries the database.
- The loop logs `worker: database connection recovered after a streak of N failed passes`, or
  `worker: poll loop recovered after a streak of N failed passes`, once, on the pass that ends
  that streak.
- It takes 30 s as well as 3 failures. postgres.js spreads queries over its pool of 5 and keeps
  every socket open, so one network event can kill several pooled sockets at once. Each pass's
  first query then fails on the next dead one and only that one is replaced, so a single blip
  fails up to 5 passes in a row over about 10 s and then heals. A count of 3 alone would have
  reported it.
- An unhandled rejection that is only a dropped connection is dropped in `beforeSend`, with a
  `console.warn` naming its code. postgres.js 3.4.9 does not await the array-type fetch it
  starts on each new connection, so a reset in that window left a rejection nobody handled.
  Sentry's `OnUnhandledRejection` integration then sent it at `error`, unhandled and grouped
  by stack, which was a new issue and an Urgent ticket for the very blip the streaks keep
  quiet. The caller's own query fails with the same error and goes through the streaks. Any
  other unhandled rejection, and every event the worker captures itself, is sent as before.
- The real worker (`runLoop`, the drain, and `sentry.ts` with the real SDK) was run on the real
  pool through a resetting proxy, into a local ingest:
  - A 10% and a 5% query-reset flap for 20 minutes each sent 2 events into 1 issue: one about
    30 s in and one 10 minutes later. The loop's and the drain's failures (401 and 73, 252 and
    51) made one streak.
  - A pooler cycling down 20 s and up 3 s for 4 minutes sent 1 event.
  - A blip, and two blips 12 s apart, sent none.
  - An outage that turned into `42501` sent 2 events into 2 issues.
  - The 38 and 20 unhandled rejections left by the two flaps were all dropped in `beforeSend`.
- A `markDeletionErased` failure after the provider confirmed no longer charges an attempt or
  files a per-row event. It ends the pass, and the next pass erases again (a 404 counts as
  confirmed) and writes `erased_at`. `attempts` now counts provider failures only.
- No retry and no pool setting changed. `pgmq.read` and `attempts = attempts + 1` are not
  idempotent, so a reset after the commit plus a retry would apply them twice. The reset came
  from the network path, not Postgres or Supavisor, and no client setting would have prevented
  it. Worker-only: it needs `worker/deploy.sh`. No migration.

## 2026-09-25 — Worker crisis lexicon updated (GOO-665)

- `worker/src/crisisSignal.ts` is regenerated from `packages/crisis-signal`: 14 new phrases, and
  benign idioms removed before matching, so "I take my life for granted" no longer puts an entry
  into crisis mode. Decision 019 in the app's context mesh records the review. Takes effect on the
  next `worker/deploy.sh`.

## 2026-09-25 — The worker reports a dead or hung poll loop (Sentry monitoring)

- `/health` now answers from the poll loop, not just the HTTP listener. Progress is recorded at every
  message boundary and at the end of each pass, and the endpoint returns 503 once there has been
  none for `PGMQ_LEASE_MAX_SECONDS` plus 5 minutes (65 minutes by default: longer than any batch
  may hold its leases). `/health?deep=1` also checks the database with `pingDb`, which cancels
  its query after 3 s. Before, a worker whose loop had died or hung kept answering 200 while
  draining nothing.
- A Sentry Cron monitor, `goodparts-worker-poll-loop`, gets a check-in every 5 minutes from a timer
  beside the loop: `ok` while the loop is fresh, `error` when it is stale, and nothing at all if the
  process is gone. The check-in carries its monitor config (5-minute interval, 2 failures to open
  an issue, 1 to recover), so Sentry creates the monitor itself (`loop-health.ts`).
- A fatal loop error now flushes Sentry and exits, so Cloud Run replaces the container. It used to
  only set `exitCode`, and the HTTP server held the process open.
- Worker-only. It needs `worker/deploy.sh`. No migration.

## 2026-09-25 — Analyze keeps parts to the user's own inner experience (GOO-619)

- `stages/analyze.ts` SYSTEM ends with `OWN_EXPERIENCE_GUIDE`: parts come only from the user's own
  inner experience, `[]` for a list, logistics, a quoted passage or text about someone else, and
  never from an AI assistant's reply, a reported label or a quoted author.
- Measured on the imported-text eval (`worker/evals/import-quality.eval.yaml`): the prompt before
  scored 18–20/30 (it invented "The Organizer" from a to-do list and "The Defiant One" from a
  pasted poem), and 27–30/30 after, across four runs, two of them at production's 4096-token first
  attempt. Most misses are over-interpretation. One run in nine on a ChatGPT export still took the
  assistant's parts, so the Day-Zero import must also strip chat exports to the user's own turns. On the five spoken-take cases, four kept the same part counts. The calm "walk" entry went from
  parts in 1 of 3 runs to none, which is the rule working, since Self is not a part (decision 017). It clears GOO-584's kill
  criterion #3 for the Day-Zero import, and it covers live takes as well, for example a
  recording of someone reading a poem aloud.
- Worker-only. Takes effect on the next `worker/deploy.sh`. No migration.

## 2026-09-25 — The account claim carries go-deeper consent across (GOO-745)

- `claim_anonymous_data` re-owned parts but not `part_depth_consents`, then deleted the anonymous
  user, whose cascade removed the consent: a grant made before signing in read `not_yet` after.
  Now a consent follows its part. A part that folds into the destination's namesake copies its
  consent there, unless the account already decided on that part, in which case the account's
  decision wins. A part that moves whole keeps its consent. `merge_parts` still lets the absorbed
  part's consent cascade away, which is the conservative answer for a permission.
- Migration 20260925000005, rebuilt from 20260925000003's claim plus only these lines. It applies
  to production on merge.

## 2026-09-25 — Read a part's go-deeper consent (GOO-745)

- `get_part_depth_consent(part_id)` returns the caller's consent for their own part ('not_yet'
  where none was recorded), so the part screen can show it. `set_part_depth_consent` (GOO-710)
  could write consent, but nothing could read it back. A read, so not gated on withdrawal.
  Migration 20260925000004, applied to production on merge.

## 2026-09-25 — Visits: part check-ins and self-finding practices (GOO-607)

- `part_visits` holds a Visit with one named part (`kind = 'part'`: part, unblending prompt,
  optional stance label and note) or a self-finding practice (`kind = 'self_finding'`: no part,
  a self-finding prompt, optional short label). A constraint holds each shape, so Self can never
  be recorded as a part (decision 017). Stance uses `entry_parts.stance`'s vocabulary. There are
  no scores.
- The only client doors are `create_visit` and `list_visits`, both SECURITY DEFINER; the table
  has no client grants. `create_visit` takes the account lock, refuses a withdrawn account
  (`processing_withdrawn`), validates `prompt_id` against `visit_prompt_ids(kind)`, and dedupes
  retries on an optional client key. `backend/scripts/visit-prompt-ids.test.mjs` fails if those
  ids drift from the unblending manifest or the app's self-finding prompts.
- `merge_parts` repoints the absorbed part's Visits to the survivor and records their ids;
  `undo_merge` points them back. `claim_anonymous_data` folds Visits with their parts and
  re-owns them. `delete_part` and account deletion cascade. All three functions are rebuilt
  verbatim from their newest definitions, plus only these lines.
- Migration 20260925000003. It applies to production on merge. No worker change.

## 2026-09-25 — Unblending prompt manifest (GOO-608)

- `supabase/manifests/unblending-prompts.json` is the single source for the part Visit prompts:
  ids, roles, copy, and an `exileForward` flag for the depth gate. `scripts/generate-app-contracts.mjs`
  copies it into the app, and `--check` in the required `ci` job fails on drift. The Visit RPCs
  (GOO-607) are to validate `prompt_id` against it. No migration.

## 2026-09-25 — The worker keeps a leased batch leased while it runs (GOO-751)

- The entry-pipeline, post-enrichment and transcription drains renew their batch's
  visibility timeout (`pgmq.set_vt`) every third of `PGMQ_VT_SECONDS` until the batch settles
  (`worker/src/lease-keeper.ts`). Before, a run that outlived the 900-second lease, or a
  message waiting behind its user's earlier ones, became visible again while the worker still
  held it. The redelivered copy and a claim's re-send both carry the old generation, and
  `claimJob` refuses both, so a run that then handed off left the entry with no driver until
  a recovery sweep. That residual window was the one GOO-748 left open.
- Renewal stops after `PGMQ_LEASE_MAX_SECONDS` (default 3600), so a run that hangs inside a
  live process is still redelivered. A failed renewal is logged and retried on the next tick.
- Each renewal is fenced on the `read_ct` of the read that took the lease, so a keeper whose
  lease lapsed cannot extend another worker's. The policy is recorded in decision 003.
- Worker-only. It needs `worker/deploy.sh` and a traffic shift to the new revision. No
  migration.

## 2026-09-25 — The account claim leaves leased queue messages to the worker (GOO-748)

- `claim_anonymous_data` moves the anonymous account's queued entry work only when no worker has
  leased it (`vt <= clock_timestamp()`). A leased message is left to the worker, which already
  hands it over atomically when it finds its entry re-owned (`handOffMessage`). Before, the claim
  also deleted leased messages and re-sent them at the old generation, which collided with that
  handoff and left the entry stranded until a recovery sweep. `seed_prompts` still takes leased
  messages, because the seed drain has no handoff. Migration 20260925000002.

## 2026-09-25 — Token registration takes the account lock (GOO-749)

- `register_push_token` and `register_live_activity_token` take `lock_account_for_write`, the
  key `claim_anonymous_data` holds, and raise `account_claimed` if the account is gone once they
  hold it, as the submit RPCs do (GOO-594). A registration now either commits before a claim and
  is re-owned with everything else, or waits and is refused. Before, one committing between the
  claim's re-own and its user delete was cascaded away. The client already retries both
  registrations under its new session. Migration 20260925000001.

## 2026-09-25 — Merge claims leave a record and last a day; tokens move with the account (GOO-545, GOO-546)

- `account_merge_claims.anon_user_id` is nullable `ON DELETE SET NULL`. A redeemed claim now
  survives with `consumed_at` set, where before it erased itself with the anonymous user and
  "never minted" read the same as "always succeeded". A claim whose source was erased survives
  with neither. `claim_anonymous_data` refuses a sourceless claim as `claim_not_found`, the
  answer it gave when the row cascaded away. Rows are kept indefinitely; they hold a token,
  timestamps and no personal data once the anonymous account is gone.
- `merge_claim_ttl()` is 24 hours, not one. The same TTL scopes
  `delete_claimed_anonymous_accounts`, so deleting an account erases anonymous journals claimed
  toward it up to a day earlier. The app's own 65-minute `CLAIM_CLIENT_TTL_MS` is raised
  separately (GOO-750).
- `claim_anonymous_data` re-owns `push_tokens` and `live_activity_tokens`, and repoints
  `entries.subject_id` through the part and person folds. It was rebuilt from 20260920000019,
  the newest definition. Registrations that land during a merge can still be lost (GOO-749),
  and the queue sweep's handling of already-leased messages is under review (GOO-748).
- Migration 20260924000001, applied to production on merge (2026-09-25). Worker redeployed the
  same day as revision `goodparts-worker-00060-76s`.

## 2026-09-20 — Part corrections carry forward (GOO-661)

- Added rename/merge aliases, user-owned role/description overrides with clear-to-model
  semantics, atomic worker reconciliation, and correction-aware merge undo.
- Generation stages consume the scoped corrections roster and fail closed if it cannot
  be read. The administrative reclassifier preserves user-owned roles.
- [Decision and rollout](../decisions/016-part-corrections.md) document the RPC contract
  and prospective scope; no client editor, prose backfill, or production deployment.

## 2026-09-20 — Backend-owned mobile contracts (GOO-553)

- One ordered core-stage contract drives the worker registry and generates the app copy.
- A root generator also copies the admission manifest byte-for-byte. Required CI checks both
  outputs even when backend-only changes skip the mobile build. SQL hygiene and the existing
  cross-surface Supabase pin guard remain in place.
- Execution order and completion behavior are unchanged; no migration or deployment required.

## 2026-09-20 — Account deletion residue is recorded and actually erased (GOO-670, GOO-580)

- `deletion_register` records, inside the deleting transaction, every artifact the cascade
  cannot reach: `entry-audio` objects the client's best-effort purge missed, and AssemblyAI
  transcript ids that die with their entries row. Service-role only; RLS on with no policy.
- The worker now drains it (`worker/src/deletion-register.ts`, last in `runLoop`). `erased_at`
  is written ONLY on a confirmed provider response; an explicit 404 status counts as
  confirmation, since absence is the end state asked for — but only the status, never a
  "not found" in the message, which a 500 or a misconfiguration can also say. Both provider
  calls are time-bounded, and so is the pass as a whole: the drain shares the poll loop with
  the live queues, and a per-call bound alone still allowed 25 serial timeouts to hold that
  loop for six minutes. Whatever the budget cuts short stays outstanding for the next pass. Failures record `attempts` and a truncated `last_error` and are
  retried; a ceiling parks a poisoned row and logs it rather than dropping it. Storage is gated
  per artifact kind, so a worker without Storage credentials still erases transcripts.
- `delete_claimed_anonymous_accounts` erases the journal written before signing in when the
  account it was owed to is deleted. It pins the caller, locks the claim rows before any
  account lock (matching `claim_anonymous_data`'s order, which otherwise deadlocks), re-reads
  `is_anonymous` after the lock, and returns one row per token actually acted on so the client
  says per token what happened to it — `deleted`, `absent`, or `retained` — because the client
  has to treat them differently. A `retained` token (expired past the TTL, or naming an account
  that is no longer anonymous) still names a journal on the server and is the device's only
  handle on it; dropping it during a deletion left `pendingClaimDecision` staring at a
  destination uid that no longer existed, holding forever with nothing to redeem. Only claims
  bound to the deleting uid qualify — an unbound token can be
  stale from a different interrupted sign-in.
- `delete_account` pins the caller, takes the account lock before its residue queries, and
  returns the count of artifacts it registered; the client sums that with the claim RPC's count,
  so the UI cannot report a complete deletion while a transcript is still outstanding.
- That sum also carries whether it was actually learned. The claim-erasure call is best-effort,
  and a busy gate, an unreadable claim store or a lost response all used to report zero — which
  reads exactly like "nothing outstanding". A lost response is unrecoverable by construction
  (the claim row went with the cascade, so no retry can recover the count), so the honest answer
  is `residueKnown: false`, and `deletionFullyConfirmed` refuses to claim completion on it.
- 710 worker unit tests, 31 SQL integration tests (4 new, against the real table), pgTAP for
  both RPCs including source-level assertions on the lock ordering and the post-lock re-check.

## 2026-09-20 — Worker TypeScript 7 (GOO-567, step 2)

- After the separate TypeScript 6 prerequisite merged, upgraded to `^7.0.2`
  (locked at 7.0.2) and removed the transitional `stableTypeOrdering` flag.
  NodeNext, ES2022, explicit rootDir and Node types remain unchanged.
- No configured worker tool imports the compiler API; no TypeScript 6 compatibility
  package is needed. Typecheck/build and 687 unit plus 27 SQL integration tests pass
  on Node 24. All 46 emitted JavaScript files match the saved 5.9 build byte-for-byte;
  11 source maps differ only in their mappings.
- The Node 24 Docker image builds. Deployed through the migration-gated canary script
  to `goodparts-worker-00064-jol`; `/health` returned OK, and its revision log confirms
  synthetic entry `4cca0bcc-a873-45d5-9877-4d67904a8ccc` completed on 2026-09-20.
  The job was done/enriched without error; background work finished and test data was
  removed. HTTP traffic remains 100% on `goodparts-worker-00058-sgk` (canary 0%).

## 2026-09-20 — TypeScript 6 prerequisite (GOO-567, step 1)

- Worker compilation moves from 5.9.3 to 6.0.3 with `stableTypeOrdering: true` and
  no `ignoreDeprecations`. Existing NodeNext, ES2022, rootDir and node-type settings
  already satisfy the transition; child configs inherit the ordering flag.
- Typecheck, build, 687 unit tests and 27 SQL integration tests pass on Node 24.
  All 92 emitted JavaScript/source-map files are byte-identical to the 5.9 build.
- The compiler is used through `tsc` scripts only. No worker ESLint, ts-node, compiler
  API imports or Vitest typecheck mode are configured; no compatibility API package
  is needed. TypeScript 7 and canary validation follow after this prerequisite lands.

## 2026-09-20 — Worker Sentry 10.74 (GOO-569)

- Pinned `@sentry/node` at exactly `10.74.0`, per the exact-pin policy in
  [001-tech-stack](../decisions/001-tech-stack.md). Node types remain
  `^24.13.3` for the Node 24 runtime. Dependabot has no worker entry to amend.
- Reviewed 10.71–10.74 release notes: no Node baggage/header contract changes;
  the existing 8 KiB inbound-header limit and its regression test remain intact.
- 687 unit and 27 database integration tests, typechecks, build, and license checks
  pass on Node 24. Canary deployment and live Sentry tag/trace verification remain
  pending: Google Cloud credentials require interactive reauthentication.

## 2026-09-20 — Shared Supabase client version (GOO-568)

- Worker and three edge functions now pin 2.116.0; the app already resolved 2.116.0
  and now declares it exactly. The version guard checks the app manifest and lockfile,
  with app package changes included in backend-script CI triggers.
- App fingerprints are unchanged: iOS `026428adf316bd30ca3b4816f4a0347640213f42`
  (188 sources), Android `7ac9243084d390ff9292d854452fc418d0c92128` (189 sources).
- App, worker, edge and SQL integration suites pass. The real upgraded client's
  expected-caller header reaches the fetch boundary. Run the production header verifier
  after deployment; this change has not deployed the backend.

## 2026-09-20 — Reanalysis daily allowance (GOO-659)

- `reanalyze_entry` meters non-failed runs in a dedicated `reanalyze` bucket, capped
  at five per user per database day (product choice confirmed). Failed retries are
  exempt and trial markers remain untouched. The account advisory lock is taken before
  the ownership read, so a concurrent `claim_anonymous_data` cannot delete the
  anonymous bucket row after this call incremented it; the entry row lock then precedes
  the failed-state check, and the quota upsert and entry/job/queue changes remain one
  transaction.
- `consume_mcp_entry_read` now takes the account lock too. It was the one `rate_limits` writer
  that did not, so an MCP read committing between the claim's counter copy and its source
  delete was lost and that budget forgiven — the same bypass as the reanalyze bucket, a
  different row.
- The drains group by the entry's CURRENT owner, not the queued payload's. The claim rewrites
  the queue tables but cannot reach a message `pgmq.read` already handed out, so a leased
  anonymous message would otherwise run concurrently with the destination account's own work,
  racing the shared per-user rows that grouping exists to protect.
- The claim also carries `profiles.trial_entries_used`. The target's profile still wins for
  everything describing the ACCOUNT, but a counter is not that: discarding the anonymous one
  forgave every trial entry written before signing in, and those entries carry
  `trial_counted_at`, so they were marked charged while nobody was charged for them and no
  later pass could find them. Upserted, so a destination with no profile row yet still gets it.
- A re-owned entry is requeued as a FRESH message rather than left for redelivery.
  `drainEntryPipeline` applies its `readCt` poison guard BEFORE `processEntry`, so a claim
  landing on the last allowed delivery would fail a healthy entry before anyone resolved its
  new owner. The guard itself also now checks for a re-own and hands the entry over instead of
  burying it.
- A claim landing mid-run no longer fails the entry either. The stages write user-scoped rows,
  so the first one after a claim hits the old uid's FK; `processEntry` used to mark the entry
  and job failed, showing a live user a terminal analysis failure for a merge they had just
  completed. It now returns `retry`, and both drains leave that message for redelivery rather
  than archiving — the one case where the always-archive contract does not hold, because the
  leased message is the only remaining copy of the work.
- A claim landing mid-run no longer reads as a deletion. `processPostEnrichment` saw the old
  uid gone, concluded `delete_account`, and skipped every remaining stage — costing a live
  user their prompts, part summaries and memory. The entry row distinguishes the two (it
  survives a claim, not a deletion), and since this queue always archives, the run re-enqueues
  under the current owner rather than stopping.
- The worker now takes an entry's owner from the entry ROW, not the queued payload, in both
  `processEntry` and `processPostEnrichment`. The claim rewrites queued messages on all four
  account-scoped queues. `seed_prompts` gets a DELETE plus a fresh `pgmq.send` rather than an
  in-place rewrite: it has no entry_id to re-read an owner from, so `drainSeedPrompts` uses
  the payload it parsed at lease time and then archives by msg_id — which would take a
  rewritten row with it and leave the destination unseeded. A new msg_id is beyond that
  archive's reach, and the original row is gone either way, so nobody is seeded twice. The owner is re-read again after the stages, before the
  effects that bill and enqueue, since a claim can commit during a multi-minute run. That
  narrows the window rather than closing it; closing it would mean holding
  `lock_account_for_write` across the LLM stages and blocking the user's own writes.
- The client no longer treats the cap as a fault: `services/reanalyzeGate.ts` classifies
  the refusal, so both retry surfaces show limit-specific copy and skip Sentry rather
  than reporting a connection error and printing the raw SQLSTATE. The retry button also
  guards against a double tap, which used to spend the free failed-entry retry and then a
  metered re-run against the same entry.
- The account claim now carries the counters instead of dropping them. Deleting the
  anonymous `rate_limits` rows forgave everything spent before signing in, so the same
  human got a second allowance on the same day; the lock only orders a retry against a
  claim and never carried that state across. The counts are summed for the same
  `day_key`, and the claim also rewrites queued pgmq messages from the anonymous uid to
  the destination. The worker no longer bills against the payload uid — `processEntry`
  and `chargeTrialOnce` both resolve the owner from the entry row — but the payload is
  still what the drain groups by when that lookup fails, what the poison guards compare
  against, and all there is for the entry-less seed queue, which is re-sent rather than
  rewritten so an in-flight archive cannot take it. That rewrite reads through
  `pgmq_payload()`, because `enqueue` stored a jsonb *string* rather than an object, so
  a plain `message->>'user_id'` matched nothing for exactly the messages the worker
  enqueued; the cast is fixed and already-queued rows are repaired as they are claimed.
- pgTAP covers the cap, free retries, rollback, day rollover, ownership, and denied
  client counter writes, plus source-level assertions on the lock ordering, which one
  session in one transaction cannot exercise behaviourally.
  `claim_carries_quota_test` pins the retry-before-claim bypass and fails on the old
  definition. Updated [entry analysis intent](../intent/feature-entry-analysis.md).

## 2026-09-20 — Minimum text admission (GOO-548)

- `submit_entry` rejects fewer than five whitespace-separated words before writes or
  queueing, while preserving accepted-key replay and requiring valid failed-entry retries.
- Both rejection manifests retain audio on `transcript_too_short`; the audio admission
  path is unchanged. Client guidance remains GOO-527.
- Updated [journal entry capture intent](../intent/feature-journal-entry-capture.md).

## 2026-09-20 — Worker Vitest 5 (GOO-566)

- Upgraded the worker test runner from 4.1.11 to 5.0.1 with the default mock-history
  clearing enabled. All 687 unit tests have identical passing outcomes with clearing
  disabled and enabled; no test or configuration compatibility changes were needed.
- The worker lockfile also advances shared `es-module-lexer` and
  `@jridgewell/sourcemap-codec` patch/minor versions required by the test toolchain.
- Node 24 typecheck and build pass. Mobile dependency trees are unchanged.

## 2026-09-19 — Maintained recipient disclosures (GOO-654)

- GOO-654: extended `scripts/provider-disclosure.test.mjs` to compare the complete gateway
  allowlist with the web's maintained recipient inventory, validate its disclosure fields,
  and guard the configured worker route. Both edge-function allowlists remain checked.
- Scripts CI now includes the inventory and worker deployment configuration in both triggers.
- The [web disclosure audit](../../../apps/goodparts-web/context/decisions/009-regulated-data-classification.md#disclosure-and-consent-audit-2026-09-19-goo-654)
  records the review evidence and remaining owner-review and implementation gates; this check does not certify compliance.

## 2026-09-14 — Backend docs follow the proprietary root license gate

- **Why**: PR #380 added a proprietary root `LICENSE` and the cross-surface
  `scripts/check-licenses.mjs` gate, but backend-facing docs still claimed the repository had
  no license file.
- **Fix**: `backend/README.md` now points at the monorepo root `LICENSE` and says the source
  is proprietary while third-party dependencies keep their own licenses. The backend project
  intent now records the same CI gate and fail-closed timing: lockfiles are checked before any
  install runs.
- **Deliberately unchanged**: `apps/becomingone/packages/meditation-audio/package.json` and
  `apps/becomingone/packages/meditation-popup/package.json` still declare `"license": "MIT"`.
  That mismatch with the proprietary repo-level notice is deferred on purpose, because those
  native modules ship inside existing app binaries and changing their manifests is bundled with
  Expo fingerprint / store-build handling tracked separately from the CI gate.

## 2026-09-14 — Backend workflows path-filtered, all CI on the self-hosted pool (GOO-583)

- **Why**: after the monorepo fold the six backend workflows still carried GOO-478's premise
  that they were required checks, so all six started on every PR. Five took a runner pod on
  every push only for an in-job detect step to skip the work, and `backend-scripts.yml` ran
  its tests in full. Branch protection on `main` requires only
  `ci`, `deps` and `actionlint`. pgTAP also still ran on `ubuntu-latest`, and the org's
  GitHub-hosted minutes are capped by a hard budget.
- **Fix (#388)**: `backend-edge-functions.yml`, `backend-migration-lint.yml`,
  `backend-pgtap.yml`, `backend-scripts.yml`, `backend-worker.yml` and
  `backend-worker-integration.yml` are path-filtered on both `pull_request` and `push`, with
  identical lists, and the five detect steps are gone. `backend-scripts.yml`'s list is what its
  tests read (`backend/scripts/**`, `backend/supabase/**`, the worker's package files, the
  app's admit-manifest copy); pgTAP and Worker Integration also watch
  `backend/supabase/config.toml`. `backend-pgtap.yml` moved to `[self-hosted, linux]`: Docker
  comes from the runner pod's `docker:dind` sidecar, and the steps mirror Worker Integration's
  (npm-installed Supabase CLI, best-effort image warm, one retry of `supabase db start`). Bare
  `runs-on: self-hosted` became `[self-hosted, linux]`, since the bare label also matches the
  org's macOS runner. In the app's `ci.yml`, `ci` and `deps` stay unfiltered but skip their
  steps when nothing they read changed; a migration PR still runs `ci` in full for the
  PostgREST embed check.
- **Follow-up (#390)**: no `setup-node` step uses an Actions npm cache (`cache` inputs removed,
  `package-manager-cache: false` on every step). On these pods `~/.npm` is already populated,
  so each entry was 4.4–4.7 GB whatever the lockfile; restores and saves took minutes and often
  failed, while `npm ci` took about 10–12 s with or without a hit.
- **Context updated**: Decision 011 marks its GOO-478 section as pre-fold history and records
  the post-fold required/optional split. README (badges, CI table, pre-push hook), AGENTS.md,
  project intent, Decisions 001/006/010, the pgTAP and handler-split patterns, and
  `docs/ci-migration-drift.md` now point at the `backend-*.yml` workflows.

## 2026-09-13 — Separate Shanks Awareness Training catalog

Added independent content, reflections, and session tables with the existing owner-RLS
and column-grant contract. A shared client table map selects the catalog without changing
old BecomingOne clients. See decision 014. Migration requires deployment before Shanks
can read its catalog; the design handoff contains no recordings to seed.

## 2026-09-11 — Supabase Preview stops re-applying the entry-audio bucket

- **Bug**: Supabase Preview failed branch setup with `EntityTooLarge` while applying the
  `entry-audio` Storage bucket. The config used `60MiB`; the Branching API accepts decimal
  `file_size_limit` suffixes such as `MB`, and the invalid suffix surfaced as the same
  payload-too-large error the earlier global-ceiling fix was trying to prevent. A PR preview
  branch accepted `63MB`, but the production-branch sync still failed because `config.toml`
  continued to re-apply a live bucket that the SQL migration already owns.
- **Fix**: `supabase/config.toml` now uses `63MB` only for the global Storage ceiling and no
  longer declares `[storage.buckets.entry-audio]`; preview branches still create the bucket
  from `20260724000002_entry_audio_bucket.sql`, while production sync stops rewriting the
  live bucket. `scripts/check-supabase-config.test.mjs` asserts both the accepted decimal
  limit units and that `entry-audio` stays migration-owned.

## 2026-09-11 — Migration lint handles monorepo-import merge pushes

- **Bug**: the first `main` push after PR #358 folded the backend into `backend/` compared
  the merge commit against the frontend-only first parent. Squawk treated all 67 imported
  historical migrations as changed and failed on the 10 known pre-timeout files that decision
  006 says must not be edited after landing.
- **Fix**: `backend-migration-lint.yml` keeps PR and direct-push diffs unchanged, but for
  push merge commits it rebases the lint diff to the merge commit's second parent. That
  preserves linting for merge-resolution SQL edits while avoiding a whole-history re-lint of
  the already-reviewed PR branch.
- Local check: reproduced the old diff selecting 67 migrations for `8391697..b47514f`, then
  verified the merge-parent baseline selects 0 migrations for the same failed push.

## 2026-08-20 — delete_account racing post-enrichment is a quiet skip (GOO-510)

- **Bug**: `delete_account` cascade-deletes the user while post-enrichment is mid-run;
  the next user-keyed write (memory, forecasts) violates its FK and landed in Sentry as
  an error (GOODPARTS-SERVER-F, five events on 2026-08-19 — all deploy-verification
  probes) and spawned auto-filed Linear duplicates. Messages were already always-archived
  (no retry burn); the defect was classification + wasted stage work.
- **Fix**: `isUserGoneFkError` in stage-health.ts (a 23503 pointing at a user_id FK —
  disjoint from the schema-drift codes) + `db.userExists`. The stage loop confirms the
  user is actually gone before downgrading: quiet console skip, no Sentry, remaining
  stages short-circuit, run returns `skipped`. The same FK against a LIVE user, or an
  existence check that itself fails, stays on the loud path — a genuine bug still pages.
- **Tests**: stage-health +4 (shape matching, disjointness); pipeline-user-gone.test.ts
  +4 (quiet skip / live-user pages / check-failure fails safe / non-FK untouched).
- Live on the next worker deploy; the verification-probe pattern then runs clean even
  without its 90 s post-enrichment grace.

## 2026-08-19 — Insight citations tokenize in prose form too (GOO-511)

- **Bug**: four live `insights.detail_body` rows (2026-08-17 batch) opened "In entry 11,
  you described…" — the model cited by PROMPT ordinal in prose, without the parentheses
  the system prompt asks for, and GOO-455's `tokenizeEntryRefs` only matched `(entry N)`.
  A raw prompt ordinal is meaningless to the user; the client's token renderer would have
  shown the entry's title (or "an earlier entry") instead.
- **Fix**: the tokenizer now also matches `entry N` / `Entry N` / `entry #N` with the same
  in-range-or-leave-as-written guard; its own `[entry:uuid]` output is never re-matched.
  +5 vitest assertions including the live leak shape. The four production rows were
  rewritten to "In an earlier entry," (the ordinal→uuid mapping is not recoverable
  post-hoc — the prompt list is not stored — and a guessed link would violate the
  never-wrong-evidence rule).
- Live on the next worker deploy.

## 2026-08-19 — scripts.yml and edge-functions.yml become required status checks (GOO-478)

- **Why**: `Unit tests, migration hygiene` (scripts.yml — GOO-347 migration-hygiene guard +
  GOO-471 supabase-js pin guard) and `Check, lint, test` (edge-functions.yml — the only
  typecheck/tests for the Deno functions) were not in branch protection, so under auto-merge a
  red run of either was visible but did not block the merge.
- **Precondition fixed first**: `edge-functions.yml` WAS path-filtered on `pull_request`
  (the ticket assumed otherwise); a required check that never reports wedges auto-merge on
  every unrelated PR. It now has the unfiltered-trigger-plus-detect-step shape of
  `worker.yml`: on PRs that do not touch `supabase/functions/**` the Deno steps are skipped
  and the job reports success.
- **Then**: both contexts added to `required_status_checks` on `master` via the GitHub API
  (after this PR merged, so the new trigger shape was already live). Decision 011 records the
  full required list and the rule.
- Local check: `actionlint` on the workflow.

## 2026-08-19 — Push payloads name the app's Android notification channel (GOO-486)

- **Bug**: the worker's Expo push messages carried no `channelId`, so on Android every
  "Your entry is ready" / "We couldn't finish your entry" push landed in
  expo-notifications' auto-created **"Miscellaneous"** channel — the name users saw in
  notification settings — instead of the "GoodParts" channel the app creates at setup.
- **Fix**: `worker/src/push.ts` exports `ANDROID_NOTIFICATION_CHANNEL_ID = 'default'` and
  `buildMessages` sets `channelId` on every message. The id matches the app's
  `ANDROID_NOTIFICATION_CHANNEL.id` and its `expo-notifications` plugin `defaultChannel`
  (goodparts#319). iOS ignores the field.
- **Tests**: `push.test.ts` +1 — every built message, both outcomes, names the channel.
- Live on the next worker deploy; the app half (small icon, colour, reminder routing) is
  in goodparts#319 and needs a new native build.

## 2026-08-19 — merge_persons preserves user-set relationship ownership (GOO-479)

- **Bug**: `merge_persons` (GOO-460 body, 20260817000001) folded `relationship` with a plain
  coalesce and never folded `relationship_set_by` (GOO-457). Merging a user-corrected
  secondary into a blank primary left the survivor's label model-owned, so the next
  confident detection overwrote what the user had typed. Found by a Cursor bug-hunt
  automation (#145).
- **Fix**: `20260818000001_merge_persons_relationship_set_by.sql` — same body, STEP 3 now
  keeps a user-owned survivor label, adopts a user-owned secondary label as user-owned, and
  otherwise falls back to the old coalesce with `'model'`. Comments and the "copy the body,
  patch the arm, say so" header restored per the 20260808000001 precedent.
- **Tests**: `merge_persons_test.sql` +5 assertions (plan 14 → 19; the automation's draft
  said 17, which is what failed pgTAP): merge adopts label + ownership, and a confident
  `reconcile_person` afterwards leaves it alone.
- Not live until the migration is applied to production (`./worker/deploy.sh` or
  `supabase db push`).

## 2026-08-19 — Worker currency: @sentry/node 10.70.0, vitest 4.1.11 (GOO-469)

- `@sentry/node` 10.69.0 → 10.70.0 (exact) and `vitest` 4.1.10 → 4.1.11 (exact). Neither
  changes worker behaviour: Sentry's only relevant fix samples errors after `beforeSend`
  while preserving session updates; vitest's are test-lifecycle concurrency and mocker
  allowlist fixes. Lockfile moves are confined to `@sentry/*`, `@vitest/*`, `vitest`,
  `rolldown` + its platform binaries, `@oxc-project/types` and `cjs-module-lexer`.
- Held on purpose: `@types/node` `^24.13.3` (typings major tracks the runtime major, minor
  tracks the `engines` floor — Decision 001, GOO-468) and `typescript` `^5.7.3` (7.x is a
  separate major). `@supabase/supabase-js` already moved under GOO-471.
- Verified: typecheck, 654 vitest tests and build on real Node 24.13.1 / 24.19.0; the
  `node:24-slim` image imports `@sentry/node` 10.70.0 and `@supabase/supabase-js` and reaches
  the fail-closed config guard; `npm audit` 0 vulnerabilities before and after.

## 2026-08-18 — supabase-js 2.112.2 → 2.112.3 in every home, with a drift guard (GOO-471)

- **Bumped together**: `worker/package.json` (exact `2.112.3`; in the lockfile supabase-js
  and its five `@supabase/*` sub-packages moved, nothing else), and each edge function's
  `deno.json` + `deno.lock` (`embed-query`, `suggest-part-names`, `transcribe`), regenerated
  with `deno cache --frozen=false` so `--frozen` CI checks still pass. The mobile app
  (`feeling-mindful/goodparts`) is the third surface and moves in its own PR.
- **New guard**: `scripts/check-supabase-js-pins.mjs` reads every in-repo home (worker
  package.json + package-lock, and deno.json + deno.lock for every deployable function —
  8 today) and exits non-zero if two disagree or one is missing. Both homes are recorded
  for every function directory that has an `index.ts`, as `(missing)` when the file is
  absent, so a new function without a `deno.json` cannot slip past it (review catch). Its test file runs it against the real tree
  under `scripts.yml`, so a bump that misses a home fails the unfiltered ~50 ms job. This
  answers the ticket's "nothing checks them against each other" without a shared import
  map, which Decision 010 rejects on purpose (per-function pins keep deploys independent).
- **Verified**: worker typecheck + 654 vitest tests + build on real Node 24.0.2 / 24.13.1 /
  24.19.0 binaries (an earlier local method had been resolving `node` from `~/.local/bin`
  — CI's `24.13` run was always genuine, but the local re-check is now unambiguous);
  `deno check --frozen`, `deno test --frozen` (8 + 21 + 31 tests) and `deno lint` per
  function; `node --test scripts/*.test.mjs` 114/114, including scratch-tree cases for a drifted
  pin, a function missing its `deno.json`, and `_`-prefixed helper dirs being ignored.
- Docs: Decision 001 (pin + guard), Decision 010 (guard note), edge-function handler-split
  pattern, CLAUDE.md commands.

## 2026-08-18 — Worker runtime: Node 22 → Node 24 (GOO-468)

- **Why now**: Node 22 left Active LTS on 2025-10-21 and reaches EOL on 2027-04-30.
  Nothing in the dependency tree forced the move; the calendar did. Node 24 is the LTS
  line today (Maintenance from 2026-10-20, EOL 2028-04-30). Node 26 becomes LTS on
  2026-10-28 and was deliberately not waited for — see Decision 001, Outcomes, which also
  records that the odd/even LTS rule ends with Node 27 (every major is LTS from then), so
  the next move should read `schedule.json` rather than assume "the next even line".
- **What moved, together**: `worker/Dockerfile` (`node:22-slim` → `node:24-slim`, both
  stages), `engines.node` (`>=22.12.0` → `>=24.13.0`), `@types/node` (`^22.10.5` →
  `^24.13.3`, resolving 24.13.3; `undici-types` 6.21 → 7.18 rides along as its only
  transitive dependency, nothing else in the lockfile changed), and every workflow's
  `setup-node` (`worker.yml` `22.12` → `24.13`, the floor; the other four `22` → `24`).
- **Floor rule (new)**: the `engines` minor equals `@types/node`'s minor. `@types/node`
  24.13 already types APIs that 24.0.x lacks (`tls.setDefaultCACertificates`,
  `import.meta.main`), so a `>=24.0.0` floor would let `tsc` approve calls the CI runtime
  cannot make. Bump typings minor ⇒ bump the floor and the `worker.yml` pin with it.
- **Also**: the `dev` script drops `--experimental-strip-types` — type stripping has been
  on by default since Node 23.6 (backported to 22.18), so on 24 the flag was inert.
- **Verified**: typecheck, all 654 vitest tests and `tsc` build pass on Node 24.13.1
  (the floor), 24.0.2 and 24.19.0; the image builds on `node:24-slim` (Node 24.19.0,
  npm 11.17.0) and the container reaches the fail-closed config guard at start-up; runtime
  probes (Sentry envelope, AsyncLocalStorage through fetch, http2 APNs flow, postgres.js)
  behave identically on 22.22 / 24.0.2 / 24.19; zero deprecation warnings under
  `--throw-deprecation`. The GOO-338 memory probe was re-run on the new image: `stream`
  mode peaks at 210 MB (512Mi) / 212 MB (256Mi), ~15 MB above the Node 22 numbers, still
  far inside the 512Mi ceiling (row added to `worker/scripts/memprobe.mjs`).
- **Not in this change**: the canary deploy and traffic promotion
  (`./worker/deploy.sh --canary`), which are gated on a human watching Sentry and an
  entry running submitted → enriched on the tagged revision.
- Docs touched: README (stack table, prerequisites, CI table), AGENTS.md (worker line),
  CLAUDE.md (dev-script comment, CI line), Decision 001 (runtime, packaging, header-limit
  note, Outcomes), Decision 011 (runtime, workflow list), memprobe RE-RUN block.

## 2026-08-14 — Reasoning-suppression telemetry + dashboard warn (GOO-453)

- **Telemetry**: `llm_calls` gains nullable `reasoning_tokens`
  (20260814000001), populated from the gateway's
  `usage.completion_tokens_details.reasoning_tokens` by the worker and by
  suggest-part-names. Null = provider reported no breakdown; 0 = reported and
  truly none — the warn keys on > 0, so the distinction is load-bearing.
- **Dashboard**: eighth verdict condition `reasoning_suppressed_ignored` (warn,
  24h window, self-clearing) in a full re-creation of
  `admin_operations_snapshot()` (20260814000002, refinement-chain convention).
  Any suppressed call that still burned reasoning tokens fires the warn with
  the provider named — the 2026-08-14 incident signal, turned from manual curl
  probes into a warning row. `checksEvaluated` shifts 6→7 empty / 7→8 seeded;
  the snapshot pgTAP counts updated accordingly, and the new condition has its
  own 8-assertion pgTAP file (fires / silent on zero AND null / unattributed
  placeholder / ages out).
- Auto-rerouting on the signal is explicitly out of scope — the warn is for a
  human; routing changes stay deliberate (the #136 `order` fix is the
  precedent).

## 2026-08-14 — First-entry-after-cutover incident: reasoning burn + lost attribution

- **Incident**: the first organic entry after the Gateway cutover deploy (15:26Z)
  ran ~5 minutes and failed terminally in detect-persons with
  `finish_reason=length`. Every stage needed its truncation retry; token counts
  ran 4-6x the 08-10 baseline. Root cause, measured per provider: the gateway's
  default routing preferred fireworks/baseten/togetherai, which IGNORE
  `reasoning effort:"none"` (41-50 reasoning tokens on a trivial prompt), while
  azure/deepinfra (+digitalocean on flash) honor it (0). Reasoning ate each
  stage's budget until even the doubled retry truncated.
- **Fix 1**: `gatewayZdrOptions` gains `order: [azure, deepinfra, digitalocean]`
  — honoring providers first within the GOO-390 allowlist; ignorers remain as
  availability fallback where the truncation bump is the safety net.
- **Fix 2**: every llm_calls row since the cutover had `provider=null` — the
  gateway now nests the serving provider at
  `choices[0].message.provider_metadata.gateway.routing`, which
  `servingProviderFromResponse` did not read. Extraction extended (legacy
  shapes kept); the dashboard's llm_attribution_broken warn heals on the next
  call.

## 2026-08-14 — LlmPort: provider routing behind an adapter port (GOO-418)

- **Worker**: stages call `LlmPort.chat/embed` via the `llm.ts` facade — imports
  unchanged across all 18 consumers. One HTTP engine (`llm/http-port.ts`) owns
  retry/truncation/telemetry/error-reduction; adapters own base URL, auth, the
  privacy payload, and the reasoning-off shape.
- **Adapters**: gateway (default; ZDR + non-CN allowlist) and OpenRouter
  (rollback; `data_collection: "deny"` + `zdr: true`). `LLM_PROVIDER=vercel|openrouter`,
  unknown values fail the boot; `OPENROUTER_API_KEY` is not a boot dependency.
- **Contract test**: now proves every `AdapterConfig` carries a known-shape
  privacy payload (closed-world scan — a new adapter without one fails by
  existing) and that the engine spreads it into every request body.
- Rollback lever: `worker/service.yaml` carries `LLM_PROVIDER=vercel` and an
  `OPENROUTER_API_KEY` secretKeyRef, so flipping to OpenRouter is a one-line
  `service.yaml` edit (`LLM_PROVIDER=openrouter`) applied by `deploy-config.sh`
  — with the residency caveat recorded in decision 005 (no non-CN allowlist on
  OpenRouter).

## 2026-08-13 — Gateway routing constrained to non-CN providers (GOO-390)

- **Privacy**: every gateway request (worker chat + embeddings, both edge functions)
  now sends `only: gatewayAllowedProviders` — fireworks, baseten, togetherai, azure,
  deepinfra, digitalocean, openai — beside `zeroDataRetention: true`. ZDR is a
  retention constraint, not a residency one: live probes showed Alibaba inside the
  ZDR pool and *preferred* by the router's tie-pick for flash, so cleanup calls
  carrying verbatim transcripts were preferentially routed to a Chinese-jurisdiction
  provider. Historical share (llm_calls): ~50% of pre-ZDR calls landed on CN-jurisdiction
  providers (StreamLake 96, Baidu 80, Alibaba 17, SiliconFlow 12 of 406).
- Pool impact measured by live probe, not assumed: pro keeps 5 providers, flash keeps 5,
  embeddings keeps azure — which was already its only ZDR route (`openai` skipped
  `zdr_not_supported`). gmicloud/wafer excluded as unvetted rather than known-CN.
- The edge functions' inline allowlist copies are held element-equal to the worker's
  `gatewayAllowedProviders` by two new assertions in `gateway-privacy-contract.test.ts`
  (each seen killing mutations: dropped provider, added alibaba, `only:` removed).
- Decision 015 (goodparts repo) amended with the residency position.

## 2026-08-13 — Eval prompt mirror enforced by contract test (GOO-432)

- **Evals**: `worker/evals/analyze.prompt.js` regenerated from the worker's now-exported
  `SYSTEM` (stages/analyze.ts) — the hand-copy had drifted for six weeks, missing
  `ROLE_CATEGORY_GUIDE`, the reference-archetypes instruction, and carrying the stance
  guide in the wrong position, so model comparisons graded a prompt production never ran.
- **Contract test**: new `analyze-prompt-sync.test.ts` dynamically imports the eval
  file's default export and asserts byte-identity of its system turn with the worker's
  `SYSTEM`, plus pins the bare-transcript user turn to `buildAnalyzeUser`'s no-context
  path. Seen failing against the stale copy and against a single-character mutation
  before the sync landed. The sync obligation now lives in CI (worker.yml), not a comment.
- `role-category.prompt.js` untouched — current, purpose-built (GOO-333), deliberate.

## 2026-08-13 — Migration lint: squawk 2.57.0 → 2.62.0 (GOO-409)

- **CI**: `migration-lint.yml` now pins `squawk-cli@2.62.0` (released 2026-08-06,
  latest; release notes 2.58–2.62 reviewed, no regressions relevant to this repo).
- **Triage across all 61 migrations: zero net-new findings.** 2.60.0 split
  `require-timeout-settings` into `require-lock-timeout` + `require-statement-timeout`
  — name-only churn here, since no `-- squawk-ignore` comment referenced the old name.
  2.62.0's new `ban-duplicate-column-assignments` rule fires on nothing.
- Both versions flag the same 10 pre-2026-07 migrations (missing timeout settings):
  applied production history from before the `set local lock_timeout/statement_timeout`
  convention, never edited per decision 006, never re-linted because CI lints changed
  files only. Documented in decision 006's Outcomes rather than suppressed — an ignore
  comment would require editing landed migrations.
- `.squawk.toml` unchanged: `prefer-bigint-over-int` still exists in 2.62.0
  (verified in squawk source), so the exclusion is not silently dead.

## 2026-08-13 — Perf audit fix wave: summarize-persons isolation + doc sweep

- **Worker**: `summarize-persons.ts`'s per-person `summarizeOnePerson` now catches its
  own failures instead of letting one rejecting `chat()` call escape
  `mapWithConcurrency` (util.ts), which has no cancellation — an uncaught rejection let
  up to 3 other in-flight per-person writes keep running, unawaited, past the stage
  boundary (able to outlive the batch/tail phases of the same entry, and even the same
  user's next `post_enrichment` message). Errors are now reported per person via
  `captureError`, tagged the same way `pipeline.ts`'s `runOne` tags a post-enrichment
  stage failure.
- **Worker config**: `worker/src/config.ts`'s `entryConcurrency` sizing comment was
  wrong about where `summarize-persons` fans out (it is the post-enrichment SERIAL
  HEAD, not inside the concurrent batch) — corrected the per-entry peak concurrency
  math (~4 head / ~9 batch / ~18 worst-case at the default `WORKER_ENTRY_CONCURRENCY=2`)
  and added two notes: raising `WORKER_ENTRY_CONCURRENCY` lengthens a same-user group's
  serial duration under one `PGMQ_VT_SECONDS` window (raise both together), and
  rolling back to `WORKER_ENTRY_CONCURRENCY=1` does not restore the pre-audit ceiling
  because the batch-3 and fanout-4 numbers are hardcoded elsewhere.
- **Docs**: decision 003's Outcomes now records the `PGMQ_VT_SECONDS` 300 → 900 default
  change (already shipped in code, previously undocumented) without rewriting the
  Decision section's original 300 figure. `CLAUDE.md` corrected `ENTRY_STAGES` (dropped
  `summarize-persons`, which moved to post-enrichment), described
  `POST_ENRICHMENT_STAGES`'s actual serial-head/concurrent-batch/serial-tail shape, noted
  `entry_pipeline`/`post_enrichment` now process multiple users concurrently with
  same-user messages strictly serial, and replaced the bare `deno test -A <path>`
  example (which fails standalone with `TS2307`) with the `--config`/`--lock` form CI
  actually runs. `context/knowledge/patterns/pipeline-stage-module.md` and
  `edge-function-handler-split.md` had their stage-registry snippets, a stale stage
  name/tier (`summarize-persons.ts` was still listed as `"detecting_persons"`), and an
  incomplete exported-helper list corrected against current source.
- **Tests**: `supabase/tests/hot_path_fk_indexes_test.sql`'s assertion message for
  `pipeline_jobs_user_idx` softened — `batchStateFor` filters only on `user_id`
  (`status` is consumed via a `filter (where …)` clause over the aggregate, not a
  predicate the index needs), so the message no longer claims the composite shape is
  something `batchStateFor` requires.

- **Worker**: `AI_GATEWAY_API_KEY` + `https://ai-gateway.vercel.sh/v1` replace
  OpenRouter for all `chat()` / `embed()` calls; per-request
  `providerOptions.gateway.zeroDataRetention: true`.
- **Edge Functions**: `suggest-part-names` and `embed-query` use the same gateway
  key, base URL, and ZDR payload.
- **Config**: fail-closed on `AI_GATEWAY_API_KEY`; Cloud Run `service.yaml` wires the
  new secret name (OPENROUTER may remain in Secret Manager for rollback only).
- **Tests**: privacy contract greps for `zeroDataRetention` across worker + functions;
  llm unit tests assert ZDR body shape and gateway host.
- **Docs**: decision 005 retitled and updated.

## 2026-08-10 — GOO-410: Upgrade worker Vitest 2 → 4.1.10

- **Worker devDependencies**: `vitest` pinned exact `4.1.10` (was `^2.1.8` / 2.1.9).
- **Transitive graph**: Vite `8.2.1`, PostCSS `8.5.26`, nanoid `3.3.18` — all above the
  security floors named in the issue; `npm audit` is clean.
- **No test API rewrites**: existing `vitest.config.ts` / `vitest.integration.config.ts`
  and `vi.mock` usage run green (32 files / 520 tests).
- **Prod isolation**: runtime `npm ci --omit=dev` still excludes the Vitest graph.
- **Docs**: `001-tech-stack`, `011-testing-strategy` Outcomes, changelog.

## 2026-08-10 — GOO-411: Converge supabase-js to 2.112.2

- **Worker**: `@supabase/supabase-js` pinned exact `2.112.2` (was `^2.110.8`).
- **Edge Functions** (`embed-query`, `transcribe`, `suggest-part-names`): each has an
  isolated `deno.json` importing `npm:@supabase/supabase-js@2.112.2`; handlers import
  `@supabase/supabase-js` instead of an inline `npm:…@2.45.0` specifier.
- **Tracing**: no supabase-js `/tracing` usage in the repo; worker Sentry remains
  errors-only — no opt-in path required.
- **Docs**: `001-tech-stack`, `010-edge-functions`, and the edge-function handler-split
  pattern updated to the new pin shape.

## [Current State] - Context Mesh Added

Context Mesh documentation was added on top of an existing, working codebase. Nothing in
this entry is new work — it records what already existed at the moment the documentation
tree was introduced.

### Existing Features (documented)

- **Journal Entry Capture** — a person writes an entry, it is accepted through a gated
  submission path, its processing status is observable, and a failure surfaces as an error
  rather than a silent loss.
- **Voice Journaling** — a person speaks an entry instead of typing it; short recordings
  transcribe synchronously and long recordings transcribe in the background, with a
  recovery sweep for lost completions.
- **Entry Analysis** — each entry yields a primary mood, a mood score, themes, a summary,
  and the IFS parts that appeared in it.
- **Parts Directory** — parts accumulate into a personal, deduplicated catalogue the owner
  can rename, merge, unmerge, and delete, with duplicate and rename candidates surfaced
  automatically.
- **People and Relationships** — people mentioned in entries are recognised, summarised,
  carry an emotional valence, and are linked to the parts they relate to.
- **Guided Prompts** — typed follow-up prompts are generated for thin, ambiguous, or
  unresolved areas; a person can answer one with a new entry or dismiss it, and open
  prompts appear live.
- **Forecast and Memory** — a forward-looking read on emotional trajectory with risk and
  protective factors, plus a rolling synthesis of key insights, active parts, recurring
  themes, trigger patterns, and growth areas.
- **Semantic Recall** — entries carry a stored semantic representation, computed after
  analysis and not read back by any retrieval path today; parts and people are embedded
  transiently for duplicate detection only. The `parts_knowledge_base` embedding column is
  declared but never written by any code in the repository.
- **Subscription and Trial** — a counted free-entry trial gives way to a paid
  subscription, with entitlement state kept accurate against the store of record and never
  writable by the client.
- **Guided Meditations** — a shared, read-only catalogue of meditations, audio chunks, and
  courses, with private per-user reflections and meditation session history.
- **Account Deletion** — a person can delete their own account and all associated data
  from inside the app, including telemetry that is not reached by cascading deletes.
- **Usage and Cost Observability** — every model call records tokens, provider, latency,
  and actual cost, attributed to the pipeline stage that spent it.

### Tech Stack (documented)

- **Database**: PostgreSQL 17 on the Supabase stack (Auth, Realtime, Storage, Studio).
- **Postgres extensions**: `pgvector` (`halfvec(1536)` with HNSW cosine indexes), `pgmq`
  (durable queues), `pg_cron` (scheduled sweeps), `pg_net`.
- **Worker**: Node.js 22+ with TypeScript 5.7, ESM, `strict` and
  `noUncheckedIndexedAccess` enabled.
- **Database driver**: `postgres` 3.4 with `prepare: false`, required behind the Supabase
  Supavisor transaction-mode pooler.
- **Storage access from the worker**: `@supabase/supabase-js` 2.
- **Edge functions**: Deno 2 (`deno_version = 2` in the local stack config).
- **LLM and embeddings**: OpenRouter — DeepSeek V4 Flash for the cheap cleanup pass,
  DeepSeek V4 Pro for quality-critical analysis, OpenAI `text-embedding-3-small` for
  embeddings.
- **Speech-to-text**: AssemblyAI, EU endpoint.
- **Error reporting**: Sentry (`@sentry/node` 8), a no-op when no DSN is configured.
- **Worker tests**: Vitest 2.
- **Database tests**: pgTAP via the Supabase CLI.
- **Migration lint**: Squawk, configured for Postgres 17 with `assume_in_transaction` and
  `prefer-bigint-over-int` excluded.
- **Prompt and model evaluation**: promptfoo, offline and local-only, on synthetic
  fixtures.
- **Packaging and runtime**: Docker image, Cloud Run compatible, health endpoint on the
  configured port.

### Patterns Identified

Patterns:

- **Pipeline Stage Module** — every enrichment step is a small module implementing one
  shared stage shape, so stages are composable, individually testable, and orderable.
- **Idempotent Queue Consumer** — a consumer must survive redelivery: it re-checks the
  work's real state before acting, and distinguishes "already done" from "never started".
- **Webhook Idempotency Guard** — every status-writing branch of a webhook sits behind one
  guard combining current state and a correlating identifier, so duplicate or late
  deliveries cannot overwrite newer state.
- **Security-Definer RPC** — clients call a gated server-side procedure that checks
  entitlement, validates input, writes rows, and enqueues follow-on work, instead of
  writing tables directly.
- **Transactional Write and Enqueue** — the state change and the queue message that
  depends on it are committed together, so an entry can never be updated without its
  follow-on work being queued.
- **Fail-Closed Config** — required configuration throws at import; optional secrets
  default to empty, which rejects every caller rather than opening a hole.
- **pgTAP Test** — authorization, grants, procedure semantics, queue behaviour, and
  cross-user isolation are asserted in SQL against the real migrated schema.
- **LLM JSON Parsing** — model output is extracted and validated defensively rather than
  trusted, because truncated or fenced JSON is a routine failure mode.
- **Edge Function Handler Split** — logic and pure helpers live in a handler module, and
  the entry point is a bare serve call, so tests exercise the handler without binding a
  port.
- **Additive Migration Refinement Chain** — a landed migration is never edited; each
  correction is a new ordered migration, so a capability's real definition is a chain of
  successive files.

Anti-patterns (documented as hazards this codebase deliberately avoids):

- **Count-Based Poison Detection** — treating a high delivery count as proof of a poison
  message, which wrongly fails healthy in-flight work that was merely redelivered because
  an archive call did not land.
- **Non-Terminal Status Treated as Failure** — treating any provider status that is not
  "completed" as a failure, which discards transcripts that are still queued or
  processing.
- **Split Write and Enqueue** — committing a state change and its follow-on queue message
  separately, which strands records when the process dies between the two.

---
*Context Mesh added: 2026-07-28*
*This changelog documents the state when Context Mesh was added.*
*Future changes will be tracked below.*

---

## 2026-07-28 — CI extended to the worker and the edge functions

Closes the coverage gap recorded when this tree was written: the 21 Vitest files and the
2 Deno edge-function test files did not run on a pull request.

### Added
- `.github/workflows/worker.yml` — Node 22, `npm ci`, typecheck, Vitest, build. Path-filtered
  to `worker/**`, self-hosted runner.
- `.github/workflows/edge-functions.yml` — Deno 2.9.4, `deno check`, `deno lint`,
  `deno test -A`. Path-filtered to `supabase/functions/**`, self-hosted runner.

### Notes
- `deno fmt --check` is deliberately not gated; it disagrees with the single-quote style used
  throughout the edge functions.
- Both suites were verified green before being gated — 281 Vitest tests, 34 Deno tests, clean
  `tsc --noEmit`, successful build.

### Context updated
- [Decision 011: Testing Strategy](../decisions/011-testing-strategy.md) — CI section rewritten,
  and an Outcomes entry added recording that the gap it described is now closed.
- [Project Intent](../intent/project-intent.md) — Current State no longer claims CI covers SQL only.
- [Pattern: Edge Function Handler Split](../knowledge/patterns/edge-function-handler-split.md) —
  documents the directory-wide test invocation CI uses.
- `README.md`, `CLAUDE.md`, `AGENTS.md` — CI tables and review checklists brought in line.

---

## 2026-07-30 — Entity embeddings cached instead of recomputed

First consumer of the vector storage decision (008), and it is caching rather than search.

### Changed
- `detect-duplicates` and `detect-person-duplicates` reuse persisted vectors instead of
  re-embedding up to 40 parts and 40 people on every entry.
- `EMBED_CAP` now bounds new embeddings per run rather than batch size, so a user with a
  large parts directory keeps full embedding quality instead of dropping to the pure
  name/role heuristic.

### Added
- `20260730000001_cache_entity_embeddings.sql` — `embedding` + `embedding_hash` on
  `public.parts` and `public.persons`, with a column-level UPDATE lock on `parts`
  preserving the client's pre-existing privileges exactly.
- `worker/src/embedding-cache.ts` — embed-text builders, hash key, defensive literal
  parser, and the hit/miss planner, with 14 unit tests.
- `supabase/tests/entity_embedding_cache_test.sql` — 8 pgTAP assertions on the column lock.

### Notes
- The cache key is a hash of the embedded text, not `updated_at`: `frequency` bumps on
  every mention and fires the `set_updated_at` trigger, so a timestamp key would miss
  constantly and cache nothing.
- `parts_knowledge_base` is deliberately still unpopulated — see decision 008 Outcomes for
  why the cache does not live there.

### Context updated
- [Decision 008: Vector Storage](../decisions/008-vector-storage.md) — Outcomes entry.

---

## 2026-08-10 — Worker telemetry dependencies and inbound headers hardened

### Changed
- Upgraded the Cloud Run worker from Sentry Node 8.55.2 through 9.47.1 to 10.69.0,
  moving its OpenTelemetry graph from vulnerable 1.30.1 to the patched 2.x line.
- Capped Node's complete inbound request-header block at 8 KiB, before telemetry
  propagation extraction and route dispatch.
- Added a migration-gated, tagged no-traffic canary mode to `worker/deploy.sh`.

### Verified
- A socket-level regression check proves ordinary headers reach the route listener and an
  oversized `baggage` request receives 431 without dispatch.
- Typecheck, the worker unit suite, build, dependency inventory, and canary rollout are the
  release gates for this change.

### Context updated
- [Decision 001: Technology Stack](../decisions/001-tech-stack.md) — Sentry version,
  request-header boundary, rationale, alternatives, and outcome.

---

## 2026-08-09 — Insights gained expanded detail and explicit citations

### Changed
- Memory synthesis now asks for a concise card body, a longer explanation, and numbered
  references to every recent/recalled entry and current part supplied to the model.
- References are resolved strictly against those prompt inputs before persistence.

### Added
- Nullable `insights.detail_body` for backwards-compatible expanded explanations.
- RLS-protected `insight_parts` links alongside the existing `insight_entries` evidence.

---

## 2026-07-30 — Memory synthesis retrieves by meaning, not only by recency

Second consumer of decision 008, and the first that changes what a user reads.

### Changed
- `synthesize-memory` now supplements its ten-entry recency window with up to five older
  entries retrieved by embedding similarity, labelled in the prompt as older and
  out-of-sequence so the model cannot read them as a continuation of the recent run.
- `embedStage` moved to the FRONT of `POST_ENRICHMENT_STAGES` and now puts the vector on
  `ctx.embedding`. It previously ran *after* synthesize-memory, so the current entry's
  vector did not exist at the moment the stage that most wants it ran.

### Added
- `worker/src/retrieval.ts` — `retrieveSimilarEntries`, the filtered-ANN read path the
  migration comment at `init_schema.sql:79` specified when the index was created.

### Deliberately unchanged
- `forecast` still uses pure recency. It builds a chronological mood series and asks the
  model to extrapolate a trajectory; injecting non-consecutive older entries into that
  list would corrupt the series rather than enrich it. Similarity belongs where the input
  is an unordered set, not a time series.

### Notes
- Existing entries have no embedding, so similarity contributes nothing until a user
  accumulates enriched entries after this ships. The query filters on
  `embedding is not null` and the stage degrades to its previous behaviour.
- A hand-run probe against the local stack caught a latent bug before merge: an empty
  `excludeIds` array had been substituted with a `[""]` sentinel, which is not a uuid, so
  the query raised 22P02 and the catch reported it as "no similar entries". No caller hits
  that path today, and no unit test could have.

### Context updated
- [Decision 008: Vector Storage](../decisions/008-vector-storage.md) — Outcomes entry.

## 2026-08-13 — CI toolchain pins: Deno 2.9.5, Supabase CLI 2.113.0 (GOO-407)

Deno 2.9.4 → 2.9.5 (edge-functions.yml) and Supabase CLI 2.109.0 → 2.113.0
(pgtap.yml, migration-drift.yml, worker-integration.yml's npm install).

2.114.0 was latest at execution time and was deliberately NOT taken: it is a
large Go→TypeScript port release with a known regression in exactly the command
family this ticket's review scope names — `supabase functions serve <name>`
fails to parse the positional argument (supabase/cli#6170, fix #6173 released
only in 2.114.1 betas). 2.113.0 is the newest stable predating the port. Take
2.114.x only after the serve fix ships stable.

Frozen resolution (`--frozen` deno flags, exact npm version) unchanged. The
worker-integration warm-images list is validated against what 2.113.0 actually
pulls on the PR's own CI run, per that comment's instruction. Rollback is a
pin-only revert of one commit.

## 2026-08-17 — Worker Node types made explicit (GOO-467)

The worker's shared TypeScript config now names Node's ambient types explicitly. Both the
production and test typecheck programs inherit the setting, removing their reliance on
transitive type discovery before a future TypeScript 7 upgrade. Current TypeScript 5.9.3,
an isolated TypeScript 7.0.2 check, all 654 worker tests, and the production build pass.

### Context updated
- [Decision 001: Technology Stack](../decisions/001-tech-stack.md) — worker compiler
  options and the TypeScript 7 compatibility outcome.

## 2026-09-16 — The free trial is charged once per entry (GOO-551)

A re-analysis charged the user a second time. `incrementTrial` was a bare
`trial_entries_used + 1` keyed on nothing, and `reanalyze_entry` resets the job to
`pending` and re-enqueues with no guard on the entry's state, so the whole pipeline ran
again and counted again — against a hard cap of five, with no refund path and no
reconciliation. The only ops metric is `count(*) filter (where trial_entries_used >= 5)`,
which folds an over-counted user into the legitimately-capped bucket, so it was also
invisible.

The retry was not hypothetical. `drainEntryPipeline`'s max-delivery-attempts guard failed
an entry on the redelivery count alone, with no check that it had already been enriched —
the check `drainTranscription` twelve lines above has carried since the audio-first path.
So an entry whose enrichment succeeded but whose `archiveMessage` kept throwing was shown
to the user as failed, and Retry is the obvious response.

Three changes, all in the worker and the schema; no app surface, so no fingerprint
movement and no OTA involvement:

- `entries.trial_counted_at` (new, nullable) plus `chargeTrialOnce(entryId)`, which stamps
  the entry and increments the owner's count in one transaction and reports whether this
  call was the one that charged. The owner comes from the entry row, never from the queued
  payload — `claim_anonymous_data` re-owns entries without rewriting queued pgmq messages.
- `completeJob` is now a guarded transition (`status <> 'done'`). A run that loses returns
  `skipped` and fires no post-completion effect, so the push and the post-enrichment
  enqueue cannot double-fire.
- `drainEntryPipeline`'s poison guard reads the job row and only fails an entry that did
  not finish. It archives either way; absence of a job row is not read as success.

Deliberately NOT a claim lease, which is how the issue was originally written.
`processTranscription` leaves its job `running` and never releases it, and `worker.ts`
archives a `skipped` result with no sweep covering `entry_pipeline`, so an exclusive claim
predicate would archive every audio-originated entry — silent, permanent loss of the
user's only recording, since the audio is deleted at submission. The claim stays
permissive; only the completion and the charge are made once-only.

The backfill stamps entries whose job already reached `done`, so the first post-deploy
re-analysis of an old entry cannot charge again. It errs toward under-counting: an entry
whose `afterCompletion('incrementTrial')` had rejected is stamped despite never having
been counted. That is the same direction the pre-existing merge gap already leans
(`claim_anonymous_data` drops the anonymous `profiles` row, so merged entries arrive
uncharged) and the side of the error a user should never notice.

One-way door: once `trial_counted_at` is set, rolling back to the unconditional increment
re-enables re-charging.

Corrected alongside: `service.yaml` claimed a second instance "would not corrupt
anything" on the strength of PGMQ's visibility timeout, which only makes a double-run
rare. What makes it harmless is the two guards above. `deploy.sh --canary` and
`backend/CLAUDE.md` both implied a canary is isolated from production work; it is not —
this is a pull worker, `runLoop` starts at container boot regardless of traffic, and the
tagged revision inherits `minScale: '1'`.
# 2026-10-06 — GOO-953 PR review fixes

- Relationship verdicts now carry through anonymous-account claim collisions, using the existing
  row owner until the claim transaction re-owns the surviving relationship.
- Added claim-collision pgTAP coverage and shared generated crisis-term vocabulary for the worker
  and mobile display gate.
