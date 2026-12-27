# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

`AGENTS.md` is the authoritative source for code style, security rules, and PR expectations — read it, and keep it in sync when commands or architecture change. This file adds the commands and the cross-file invariants that aren't visible from any single file.

## Commands

This repository is `goodparts-backend`, the shared backend for the sibling app repositories (`goodparts`, `goodparts-web`, `becomingone`, `simplerituals`, `roster`). Paths below are relative to its root. The workflows are `.github/workflows/ci.yml` (the unfiltered check) and the path-filtered `backend-*.yml`.

Scripts live in `scripts/shared/`. Checks that read an app's copy of a contract find the apps as sibling checkouts: under `GOODPARTS_APPS_ROOT` when it is set, otherwise in the directory that holds this checkout (`scripts/shared/paths.mjs`). Without the checkout those tests skip with a message naming it, and the generators write only this repository's copies.

Worker (`cd worker` first — all npm scripts are scoped there):

```bash
npm install
npm run dev          # node --watch src/index.ts
npm test             # vitest run
npm run typecheck    # tsc -p tsconfig.typecheck.json && tsc -p tsconfig.tests.json
npm run test:integration  # real-Postgres SQL tests; needs `supabase db start`, and every file SKIPS (green) when no DB answers
npm run build        # tsc -> dist/
```

Single Vitest test / file:

```bash
npx vitest run -t "<test name>"
npx vitest run src/__tests__/pipeline-transcript-guard.test.ts
```

Database:

```bash
supabase start
supabase db reset          # re-applies every migration
supabase test db           # runs every supabase/tests/*.sql (pgTAP)
supabase migration new <name>
```

`supabase test db` has no per-file filter — it runs every `supabase/tests/*.sql` in one pass (they're small; this is fine). The pgTAP extension is installed by the test runner, not by any migration, so a file run manually against the local DB fails on `plan()` unless you `create extension pgtap` first.

Migration lint (what CI runs, per changed file):

```bash
npx --yes squawk-cli@2.62.0 --config .squawk.toml supabase/migrations/<migration>.sql
```

Edge functions are Deno, not Node — Vitest never sees them, so run them directly after touching `supabase/functions/`. The bare `deno test -A <path>` fails standalone (`TS2307: Import "@supabase/supabase-js" not a dependency` — Deno does not auto-discover the function's own `deno.json` from this repo root), so pass `--config`/`--lock` explicitly, same as CI (`backend-edge-functions.yml`):

```bash
deno test -A --config=supabase/functions/transcribe/deno.json --lock=supabase/functions/transcribe/deno.lock --frozen supabase/functions/transcribe/index.test.ts
deno test -A --config=supabase/functions/suggest-part-names/deno.json --lock=supabase/functions/suggest-part-names/deno.lock --frozen supabase/functions/suggest-part-names/index.test.ts
deno test -A --config=supabase/functions/embed-query/deno.json --lock=supabase/functions/embed-query/deno.lock --frozen supabase/functions/embed-query/index.test.ts
deno test -A --config=supabase/functions/recall-answer/deno.json --lock=supabase/functions/recall-answer/deno.lock --frozen supabase/functions/recall-answer/index.test.ts
deno test -A --config=supabase/functions/bind-session/deno.json --lock=supabase/functions/bind-session/deno.lock --frozen supabase/functions/bind-session/index.test.ts
```

No workflow deploys edge functions (migrations auto-apply on merge; functions do not): `supabase functions deploy <name> --project-ref leedktubqleobkmejral` after the merge.

Seed script and evals:

```bash
node --test 'scripts/shared/*.test.mjs'              # what ci.yml runs
node scripts/shared/seed-becomingone-content.mjs            # dry run by default; --live to write
node scripts/shared/check-migration-hygiene.mjs      # no prod access: order, uniqueness, tracked
node scripts/shared/check-migration-drift.mjs --project-ref leedktubqleobkmejral  # needs SUPABASE_ACCESS_TOKEN; read-only endpoint
node scripts/shared/check-auth-drift.mjs             # needs SUPABASE_ACCESS_TOKEN; GET only (GOO-922)
node scripts/shared/check-supabase-js-pins.mjs       # worker, every edge function and each checked-out app pin the same supabase-js
node scripts/shared/generate-app-contracts.mjs [--check]  # this repo's generated copies, plus each checked-out app's

cd worker/evals && export AWS_PROFILE=bedrock
npx promptfoo@latest eval                            # analyze-stage model comparison
npx promptfoo@latest eval -c suggest-prompts.eval.yaml
```

CI (`.github/workflows/`): `ci.yml` (every pull request and push to `main`, no path filter: the contract and generator checks, `node --test 'scripts/shared/*.test.mjs'`, migration hygiene, and Biome), `lint-workflows.yml` (actionlint), `backend-migration-lint.yml` (Squawk 2.62.0, changed migrations only), `backend-pgtap.yml` (Supabase CLI 2.113.0), `backend-worker.yml` (Node 24: `npm ci`, typecheck, Vitest, build), `backend-edge-functions.yml` (Deno 2.9.5: `deno check`, `deno lint`, `deno test -A`), `backend-worker-integration.yml` (`npm ci` + local Supabase Postgres, integration tests on worker or migration changes), `backend-firebase.yml` (Node 22 for `firebase/`: `npm ci`, build, Vitest with coverage, the Firestore rules suite under the emulator; `firebase/README.md` has the deploy commands), and `backend-migration-drift.yml` (daily or manual, read-only, repo vs production). All run on GitHub-hosted `ubuntu-latest`; `backend-pgtap.yml` and `backend-worker-integration.yml` start Supabase with the runner's Docker. The `backend-*` workflows except `backend-migration-drift.yml` (schedule and manual dispatch only) are path-filtered on both pull requests and pushes. Check which workflows your change actually triggers before assuming it is covered, and when a test starts reading a new path, add that path to its workflow's filters.

**pgTAP and worker integration validate migrations against a throwaway local stack, which proves a migration is correct and never that it is deployed.** That distinction is GOO-347: production ran four migrations behind for five days with CI green throughout. `backend-migration-drift.yml` is the check that asks production; `docs/ci-migration-drift.md` covers which check fires when, and what to do about each.

Deploying the worker to AWS (GOO-945), from the repository root:

```bash
export AWS_PROFILE=goodparts-worker-deploy   # role profile from worker/aws/README.md
supabase link --project-ref leedktubqleobkmejral  # once; the deploy runs scripts/shared/check-linked-project.mjs then `supabase db push --linked`
./worker/deploy-config.sh --dry-run  # verify account and public subnet; print the change set, then delete it
./worker/deploy.sh --dry-run
./worker/deploy.sh --prepare        # immutable image, native role and HTTPS; no queue consumer
./worker/deploy.sh                  # migrations first, then one AWS consumer
# Roll back to a prior compatible image; the linked-project and migration gates still run:
./worker/deploy.sh --image 063331380238.dkr.ecr.us-east-1.amazonaws.com/goodparts-worker@sha256:<digest>
```

`worker/aws/README.md` is the deployment, release and rollback runbook. Production runs on one
EC2 `t4g.micro` in account `063331380238`, `us-east-1`, with an Elastic IP and Caddy HTTPS at
`https://worker.goodparts.ai`. `worker/aws/infrastructure.yaml` and `worker/aws/runtime.json`
are its versioned configuration. The GOO-945 cutover ran on 2026-10-07, and GOO-947 deleted the
Cloud Run service, so nothing on Cloud Run can roll back the worker.

Diagnose the host through SSM Session Manager (there is no SSH): `systemctl status
goodparts-worker`, the worker's bounded Docker logs, SSM command status, and Sentry. Treat
logs as potentially sensitive. Worker secrets are SSM parameters under `/goodparts-worker/`.

**Use `./worker/deploy.sh`, not a manual SSM/Docker start.** It verifies the AWS account and the linked
Supabase project, applies migrations, verifies every migration landed, and activates one
AWS worker. The old container stops before the replacement starts. `--prepare` starts no
consumer; there is no production `--canary`.

Cutover kept the old URL temporarily with a request-only Cloud Run relay, so AssemblyAI
callbacks submitted before the move could finish. Every original worker revision was deleted
before AWS activation, and RevenueCat's webhook URL changed to the AWS hostname. GOO-947 deleted
the relay once no callback to the old URL was pending, and with it the deploy gate that checked
Cloud Run. A worker image refuses to start on Cloud Run (`K_SERVICE`), so never deploy it there.
Firebase resources are outside this move.

**Merging a migration can apply it to production.** Observed 2026-09-25 on #586: its migration
was in production within minutes of merge, apparently through the Supabase GitHub integration.
The worker deploy remains separate. Confirm deployed migrations rather than assuming a merged
migration is still pending, and deploy compatible worker code promptly when required.

**Once any imported entry exists, do not roll the worker back past GOO-620 PR 2; fix forward.**
An older worker ignores `entries.source` and runs each imported entry through the whole take
pipeline, with a push per entry. Revoking `import_entries` and draining the queues is not
enough: Retry (`reanalyze_entry`, which never checks `source`) still sends an existing import to
that worker, and its forecast, memory and seed checks read imports as takes. Decision 017's PR 2
build notes have the full rule and, for an unavoidable rollback, the three-way zero check (import
jobs, and import messages on `entry_pipeline` and on `post_enrichment`).

**A zero-traffic worker still drains queues.** This is a pull worker: `runLoop` starts at
container boot regardless of traffic. On Cloud Run, a tagged canary revision drained the same
production queues as the live one. That is why the AWS release stops the old container before
the new one starts, and why there is no production `--canary`. A migration whose old and new
code disagree about a column should still land off-peak.

The gap between a migration and the worker code that needs it caused GOO-343/GOO-344: PR #72 added `parts.embedding`/`persons.embedding` and the worker code selecting them in one commit, only the code shipped, and for five days every entry's post-enrichment run died on `column "embedding" does not exist` in two stages while the embedding cache never populated a row. The verify step is separate from the push on purpose — a push can be aimed at the wrong project or skipped, so the check asks the linked database what it actually has.

`worker/service.yaml` is the archived Cloud Run configuration, useful for historical contracts; it is not applied by either deployment script. On Cloud Run, `minScale=1` and `cpu-throttling=false` were load-bearing: the worker is a **pull** worker with no requests to scale up on, so at zero instances or with throttled CPU the queues stopped draining without an error.

## Architecture

The database is the authority. Clients never write domain tables directly: they call `security definer` RPCs (`submit_entry`, `submit_audio_entry`, `submit_letter_entry`, `submit_audio_letter_entry`, `rename_part`, `merge_parts`, `merge_persons`, `resolve_prompt`, `reanalyze_entry`, `delete_account`, …) which enforce the trial/subscription gate, write rows, and enqueue PGMQ work. RLS + column grants are the backstop; the RPC is the intended door.

Six PGMQ queues exist. Four are drained in order by one poll loop (`worker/src/worker.ts:runLoop`); `notifications` has never had a consumer, and `seal_backfill` (decision 031 step 5, GOO-1026) has neither a producer nor a consumer until steps 6/8. Retention covers every queue through `pgmq.list_queues()`; the withdrawal readiness check reads only the four drained ones.

```
transcription    -> submit WAV to AssemblyAI, await webhook   (retryable)
entry_pipeline   -> ENTRY_STAGES (take) | IMPORT_ENTRY_STAGES (import: analyze, detect-persons)
                                                              (terminal on failure)
post_enrichment  -> POST_ENRICHMENT_STAGES (take) | [embed] (import)
                                                              (best-effort)
seed_prompts     -> user-level onboarding seed                (best-effort)
```

`entry_pipeline` and `post_enrichment` each process up to `WORKER_ENTRY_CONCURRENCY` different users' messages concurrently (default 2); `transcription` and `seed_prompts` stay fully serial. Within that, one user's own messages always run strictly serially — never two of the same user's entries in flight at once (`worker.ts`'s `groupByUserId` + `processGroupSerially`).

Three entry paths converge on `entry_pipeline`:

- **Text**: `submit_entry` writes the transcript inline and enqueues `entry_pipeline`.
- **Audio**: client uploads `{uid}/{jobId}.wav` to the `entry-audio` bucket → `submit_audio_entry` enqueues `transcription` → the worker submits to AssemblyAI and **deletes the audio** → AssemblyAI calls `POST /webhooks/transcription?entry_id=…` → `handleTranscriptionWebhook` writes the transcript and enqueues `entry_pipeline` in one transaction.
- **Import**: `import_entries` (GOO-620, decision 017) admits up to 50 entries with `source = 'import'`, one import per account, and sends one `entry_pipeline` message per entry, 30 seconds apart in `created_at` order, the first at once. The stagger keeps a take recorded during an import from waiting behind the whole batch only while each import finishes within its 30-second slot: a surfaced import still reads ahead of every take sent after the import, so slower imports pile up ahead of later takes (decision 017, PR 3 build notes). The worker runs them on the import lane below. The batch's `entry_imports.source_kind` (`chatgpt`, `text`, `file`, or `journal_export` for a journal's history, GOO-780) never picks the core lane. Since GOO-785 (decision 020) it does pick one thing: a suggest-only class (`SUGGEST_ONLY_SOURCE_KINDS` in `worker/src/part-suggestions/types.ts`, today `journal_export` alone) writes no parts at analysis and runs suggest-parts in post-enrichment, which writes `part_suggestions` the user confirms (`confirm_part_suggestion`) or dismisses. The other classes still auto-create parts (decision 017 §4).

Stages live in `worker/src/stages/`, each implementing the `Stage` shape from `stages/types.ts`. `ENTRY_STAGES` (cleanup → analyze → detect-persons → map-relationships) is user-visible and **terminal on failure**: a throw marks the entry `failed` and the job `failed`, and the message is retired (`pgmq.delete`; the worker never archives, GOO-859). `POST_ENRICHMENT_STAGES` runs as a serial head [embed, summarize-persons] → concurrent batch of 6 at concurrency 3 [forecast, summarize-parts, synthesize-memory, detect-duplicates, detect-person-duplicates, detect-rename-candidates] → serial tail [suggest-prompts]; per-stage try/catch and **always retired** — a failure there must never disturb an already-enriched entry.

The lane is read from `entries.source`, never from the queue payload: an imported entry (`source = 'import'`, GOO-620, decision 017) runs `IMPORT_ENTRY_STAGES` and then embed alone, and never sends a completion or failure push. A suggest-only import (`journal_export`, GOO-785, decision 020) runs the same core lane with analyze's part write skipped, then `SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES` [embed, suggest-parts], chosen from `entry_imports.source_kind` through `getEntry`'s join. Both import lists are allowlists, so a stage added to a take list does not reach imported writing unless it is added to the import list on purpose.

The worker also serves `GET /health`, `POST /webhooks/revenuecat`, `POST /webhooks/transcription`, and `POST /admin/backfill-part-summaries` on `PORT` behind the HTTPS proxy. The server and drain loops are skipped under Vitest via `shouldStartServer(process.env.VITEST)` so tests can import handlers from `index.ts` without binding a port.

The worker's LLM calls go to AWS Bedrock in us-east-1 directly (GOO-872, GOO-875); the Vercel AI Gateway route was retired on 2026-10-01 (GOO-887). The three synchronous edge functions (`recall-answer`, `suggest-part-names`, `embed-query`) reach Bedrock only through the worker's `/llm/v1` proxy (goodparts-2td, step 16 split): they forward the caller's JWT, and the worker signs each allowlisted request with its instance role, so no Bedrock credential lives in Supabase once `BEDROCK_API_KEY` is deleted at cutover. Chat is DeepSeek V3.2 through the OpenAI-compatible path, embeddings Titan Text V2 at a pinned 1024 dimensions. Each keeps a byte-identical `bedrock.ts` that fails closed on any `WORKER_LLM_URL` other than `https://worker.goodparts.ai/llm/v1`; `gateway-privacy-contract.test.ts` holds the copies and the request shapes. Per-call tokens/cost land in `public.llm_calls`, attributed via an `AsyncLocalStorage` context (`observability.ts`) that the pipeline runner sets around each stage — call sites don't thread it. Writes there are deliberately swallowed on error. Routing sits behind `LlmPort` (`worker/src/llm/`): one HTTP engine and exactly one adapter, Bedrock (decision 005 amendments). `LLM_PROVIDER` unset or `bedrock` selects it (SigV4 with the EC2 instance role's credentials from IMDSv2, `worker/src/llm/aws-credentials.ts`; production ignores static keys, GOO-945); `vercel`, the retired gateway, and any other value fail the boot, as does any `EMBEDDING_DIMENSIONS` but 1024 or a model missing from `BEDROCK_MODEL_SPECS`. A second route is a code change reviewed against the published recipient list, never an env flip.

Embeddings live in the 1024-wide `embedding_1024` / `embedding_1024_hash` columns Bedrock writes (Titan V2, added by `20261001000002`) on `entries`, `parts_knowledge_base`, `parts` and `persons`, searched by `search_entries_1024`. The GOO-1023 contract step (migration `*_embedding_1536_contract.sql`, GOO-874 step 7) dropped the legacy 1536-wide `embedding` / `embedding_hash` columns, their HNSW indexes and the `search_entries` RPC, and scrubbed the 1536 keys from `part_merge_history.snapshot`. The `_1024` names stay. `worker/src/embedding-width.ts` is the one place the worker turns `EMBEDDING_DIMENSIONS` into a column; never name a 1024 column or cast to a sized `halfvec` anywhere else, and never name the dropped 1536 columns at all (`embedding-width.test.ts` enforces both). The one-off 1024 backfill (`reembed-1024.ts`) was deleted with the columns it read; `context/drafts/goo-874-embedding-1024-runbook.md` keeps the history.

## Invariants that will bite you

**Idempotency is load-bearing, not aspirational.** Every queue consumer and webhook must survive redelivery. The transcription path is the sharp edge: audio is deleted immediately after submission, so a wrong "retry" or a wrong "fail" destroys the user's only recording. Specifically —

- A null `entries.audio_path` does **not** mean "never submitted". If `transcript_provider_id` is set, an earlier attempt already submitted; return `done` and retire without re-submitting (`pipeline.ts:processTranscription`).
- `readCt > maxAttempts` does **not** imply a poison message on the transcription queue — a healthy submitted entry gets redelivered whenever `retireMessage` didn't land. Check the already-submitted signal before failing (`worker.ts:drainTranscription`).
- Every status-writing branch in `handleTranscriptionWebhook` sits behind one guard: entry still `transcribing` **and** `transcript_provider_id` still matches the delivered `transcript_id`. Don't split that guard across the completed/error paths.
- AssemblyAI status is `queued | processing | completed | error`. Only `error` is terminal. Treating "not completed" as failure deletes an in-flight transcript.
- The entry update and the `entry_pipeline` enqueue are one transaction (`db.ts:completeTranscription`) — the guard keys off exactly the columns that update changes, so splitting them strands entries.

**Fail-closed config.** `config.ts` uses `required()` for `DATABASE_URL` and `?? ""` for secrets — an empty secret rejects everything rather than opening a hole. `assertTranscriptionCallbackConfigured` refuses to submit audio when `PUBLIC_WEBHOOK_BASE` or `TRANSCRIPTION_WEBHOOK_SECRET` is unset, because the callback could never be received and the audio would already be gone.

**Malformed queue payloads.** PGMQ payloads are unvalidated and `readJobs` defaults a missing `entry_id` to `""`, which raises Postgres `22P02` and redelivers forever. Guard with `isUuid` (`util.ts`) before any query — same hazard in the webhook handlers against AssemblyAI's 5xx retries.

**Prompt duplication is intentional — and enforced.** `worker/evals/analyze.prompt.js` mirrors the `SYSTEM` constant in `worker/src/stages/analyze.ts`; they can't share a module (worker is Node ESM, promptfoo is its own runtime). Edit both together — `worker/src/__tests__/analyze-prompt-sync.test.ts` fails on any byte of drift, so a worker-prompt change without the mirror update breaks CI instead of silently grading a stale prompt (GOO-432). Eval datasets are synthetic on purpose — never paste real journal text into fixtures.

**Every new table and function in `public` is born with client grants.** Supabase's default privileges give `anon` and `authenticated` every table verb (`arwdDxtm` — including TRUNCATE, which RLS does not govern, and on PostgreSQL 17 MAINTAIN, which `information_schema` does not report) and EXECUTE on every function. A migration that creates one must state what the client roles hold — `revoke all ... from anon, authenticated` then grant back only what a client uses — and a SECURITY DEFINER function a client can call must take the account from `auth.uid()`, never an argument. Internal definer helpers that take a uid on purpose (`lock_account_for_write`, `expire_insights_naming`) are fine as long as no client role holds EXECUTE on them. Revoke `service_role` from them too: the default privileges grant it, nothing calls them with a service key (the worker connects as `postgres`, and a definer caller runs as its owner), and a leaked key could otherwise aim them at any account. `supabase/tests/service_role_internal_helpers_test.sql` pins the current set (GOO-926), and `name_function_grants_test.sql` the name helpers (GOO-1134). Revoking one verb at a time is how this went wrong before: `revoke delete` left TRUNCATE and MAINTAIN standing, and function migrations that revoked from `public, anon` left `authenticated` holding the default grant (GOO-656, GOO-657). `supabase/tests/client_grant_surface_test.sql` asserts the whole client surface exactly and fails on a new object until you add its intended grants there. It runs on a local stack, so on its own it cannot see a grant or policy created out of band in production; `scripts/check-grant-drift.mjs` runs its same assertions against production daily (read-only, in `backend-migration-drift.yml`), so the rows in that test are the expected state for both (GOO-658). That includes sequences: a new sequence in `public` is born with SELECT, USAGE and UPDATE for `anon`, `authenticated` and `service_role`, so revoke all of it from `public, anon, authenticated, service_role` in the creating migration (an identity insert does not need USAGE); the test and the daily check both expect every public sequence's ACL empty for those roles (GOO-1001).

**A client-callable SECURITY DEFINER function refuses a disconnected ChatGPT connector token itself.** RLS refuses one through the `*_connector_session_live` policies (GOO-935), but a definer function bypasses RLS. So its first plpgsql declaration is `goo937_live constant boolean := public.refuse_dead_connector();` (in a `language sql` function, the first statement is `select public.refuse_dead_connector();`). A declaration runs before any statement and outside the block's own EXCEPTION handler. `supabase/tests/connector_definer_liveness_test.sql` lists every client-callable definer function and fails on one without the guard, and calls each with a dead token (GOO-937).

**App-scoped sessions: `bind-session` and the access token hook (GOO-855, decision 022).** The `bind-session` edge function records which app a session belongs to in `private.session_apps`. It takes the caller's access token (verified with `getUser()`; uid and `session_id` never come from the body) and either a Sign in with Apple / Google id_token, verified against a fixed per-provider tuple (Google by `azp`, Apple by bundle ID, nonce rule by provider, replay ledger `private.id_token_replay`), or, for an anonymous user only, an asserted app. It writes through `public.bind_session_app`, a wrapper only `service_role` can execute. `private.custom_access_token_hook` then stamps the `app` claim on every issue and refresh, from that row or from a connector token's `client_id`. It is SECURITY DEFINER, executable only by `supabase_auth_admin`, and must never raise. Neither ships itself: no workflow deploys edge functions, so `bind-session` is deployed by hand (`supabase functions deploy bind-session --project-ref leedktubqleobkmejral`), and the owner enables the hook in production (Dashboard Auth > Hooks, or the Management API) after the migration's prechecks pass. `config.toml` enables it locally; `manifests/auth-config-drift.json` records the production difference until then. Never drop or rename the hook function while the hook is enabled: every app's sign-in and refresh fails (`apps/goodparts/docs/rollback-runbook.md` §5).

**Every client-reachable per-user table needs one RESTRICTIVE `<table>_app_scope` policy (GOO-854, decision 022).** `supabase/tests/app_scope_policies_test.sql` fails on a new table in `public` or an `app_*` schema that anon/authenticated can reach without exactly one (FOR ALL, TO authenticated, the null-admitting `app`-claim predicate in USING = WITH CHECK), unless it is allowlisted there as read-only catalog content. Copy the shape from `20261008000110`.

**Scheduled recovery.** `reconcile_stuck_transcriptions()` runs every 5 minutes via `pg_cron` (migration `20260724000004`, refined by `…000007` and `…000009`). It is the safety net for lost webhooks — several worker branches deliberately do nothing and let it recover the entry, so don't "fix" them into eager failure.

## Conventions

Migrations are strictly ordered and additive — `YYYYMMDDNNNNNN_name.sql`, never edited after landing (see the `submit_audio_entry` / `reconcile` chains, each refinement a new file). Squawk runs with `assume_in_transaction = true` and `prefer-bigint-over-int` excluded.

Worker TypeScript is ESM with **`.ts` extensions on relative imports** (`allowImportingTsExtensions` + `rewriteRelativeImportExtensions`), `strict` and `noUncheckedIndexedAccess` on. `vitest.config.ts` injects fake env so `config.ts`'s fail-fast import works — note `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` are pinned **empty** on purpose so `storage.test.ts` keeps asserting the unconfigured-worker contract; don't "helpfully" fill them in.

**Bind JSON as text, then cast: `${JSON.stringify(x)}::text::jsonb`, never `${x}::jsonb`.** postgres.js resolves a bare `::jsonb` parameter as jsonb and serializes the bound string a second time, so the column stores a jsonb STRING: `->>` reads NULL in SQL and the app's payload reader drops it. Every `prompts.payload` row in production was a string until GOO-939. `src/__tests__/no-bare-jsonb-bind.test.ts` fails the unit suite on a new one, and since 20261003000003 `prompts_payload_is_object` refuses such a payload at the insert (23514). A question the user dismissed or answered is never asked again (decision 024, `stages/settled-prompts.ts`): a stage that writes prompts filters settled targets before its model call and refuses them in its insert.

Comments in this codebase carry the reasoning behind non-obvious control flow (why a branch acks instead of retries, why an order of writes matters). When changing that logic, update the comment — it's the only record of the failure mode being defended against.
