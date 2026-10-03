# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

`AGENTS.md` is the authoritative source for code style, security rules, and PR expectations — read it, and keep it in sync when commands or architecture change. This file adds the commands and the cross-file invariants that aren't visible from any single file.

## Commands

Paths below are relative to `backend/`. The workflows live at the repo root as `.github/workflows/backend-*.yml`.

Worker (`cd worker` first — all npm scripts are scoped there):

```bash
npm install
npm run dev          # node --watch src/index.ts
npm test             # vitest run
npm run typecheck    # tsc --noEmit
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
```

Seed script and evals:

```bash
node --test 'scripts/*.test.mjs'                     # what backend-scripts.yml runs
node scripts/seed-becomingone-content.mjs            # dry run by default; --live to write
node scripts/check-migration-hygiene.mjs             # no prod access: order, uniqueness, tracked
node scripts/check-migration-drift.mjs --project-ref leedktubqleobkmejral  # needs SUPABASE_ACCESS_TOKEN; read-only endpoint
node scripts/check-auth-drift.mjs                    # needs SUPABASE_ACCESS_TOKEN; GET only (GOO-922)
node scripts/check-supabase-js-pins.mjs              # worker + app + every edge function pin the same supabase-js

cd worker/evals && export AWS_PROFILE=bedrock
npx promptfoo@latest eval                            # analyze-stage model comparison
npx promptfoo@latest eval -c suggest-prompts.eval.yaml
```

CI (`.github/workflows/` at the repo root): `backend-migration-lint.yml` (Squawk 2.62.0, changed migrations only), `backend-pgtap.yml` (Supabase CLI 2.113.0), `backend-worker.yml` (Node 24: `npm ci`, typecheck, Vitest, build), `backend-edge-functions.yml` (Deno 2.9.5: `deno check`, `deno lint`, `deno test -A`), `backend-worker-integration.yml` (`npm ci` + local Supabase Postgres, integration tests on worker or migration changes), `backend-scripts.yml` (`node --test scripts/*.test.mjs` + migration hygiene, filtered on every path its tests read), `backend-firebase.yml` (Node 22 for `firebase/`: `npm ci`, build, Vitest with coverage, the Firestore rules suite under the emulator; `firebase/README.md` has the deploy commands), and `backend-migration-drift.yml` (daily or manual, read-only, repo vs production). All on the **self-hosted** Linux pool, including `backend-pgtap.yml`, which starts Supabase on the runner pods' dind sidecar the same way `backend-worker-integration.yml` does. Nothing runs on GitHub-hosted runners: the org's hosted minutes are capped (GOO-583). None of these is a required check, so each one except `backend-migration-drift.yml` (schedule and manual dispatch only) is path-filtered on both pull requests and pushes (GOO-583). Check which workflows your change actually triggers before assuming it is covered, and when a test starts reading a new path, add that path to its workflow's filters.

**pgTAP and worker integration validate migrations against a throwaway local stack, which proves a migration is correct and never that it is deployed.** That distinction is GOO-347: production ran four migrations behind for five days with CI green throughout. `backend-migration-drift.yml` is the check that asks production; `docs/ci-migration-drift.md` covers which check fires when, and what to do about each.

Deploying the worker (Cloud Run `goodparts-worker`, project `goodparts-prod`, `us-central1`):

```bash
./worker/deploy.sh                                 # code — migrations first, then deploy
./worker/deploy.sh --canary                       # code — same gates, tagged/no traffic
./worker/deploy-config.sh                          # settings — from worker/service.yaml
```

**Use `./worker/deploy.sh`, not a bare `gcloud run deploy`.** Migrations are applied by hand and the worker is deployed by hand, and nothing used to connect the two — so code could (and did) go live against a schema that had not been migrated yet. `deploy.sh` applies pending migrations, verifies with `scripts/check-migrations-applied.mjs` that the linked database really has every migration in the checkout, and only then deploys. A pending migration stops the deploy.

**Merging a migration now applies it to production.** Observed 2026-09-25 on #586: its
migration was in the production project within minutes of the merge, before anyone ran
`deploy.sh`, whose `db push` then found nothing pending. This looks like the Supabase GitHub
integration (the "Supabase Preview" check), but no config for it lives in this repo. The worker
is still deployed only by `deploy.sh`. So arming auto-merge on a migration PR is a production
schema change once CI is green: do it only when the migration is ready to go live, deploy the
worker promptly if the new code depends on the schema, and confirm what production actually has
(`list_migrations`) instead of assuming a merged migration is still pending.

For a canary, `./worker/deploy.sh --canary` preserves those gates and deploys the `canary`
tag with no traffic. Validate its tagged URL, then promote with `gcloud run services
update-traffic goodparts-worker --to-tags canary=100`; roll back with
`--to-revisions PREVIOUS_REVISION=100`. `apps/goodparts/docs/rollback-runbook.md` §3 has the
full sequence, including unpinning with `--to-latest` after the fix deploys.

**Once any imported entry exists, do not roll the worker back past GOO-620 PR 2; fix forward.**
An older worker ignores `entries.source` and runs each imported entry through the whole take
pipeline, with a push per entry. Revoking `import_entries` and draining the queues is not
enough: Retry (`reanalyze_entry`, which never checks `source`) still sends an existing import to
that worker, and its forecast, memory and seed checks read imports as takes. Decision 017's PR 2
build notes have the full rule and, for an unavoidable rollback, the three-way zero check (import
jobs, and import messages on `entry_pipeline` and on `post_enrichment`).

**A canary isolates HTTP, not queue work.** This is a pull worker: `runLoop` starts at
container boot regardless of traffic, and the tagged revision inherits
`autoscaling.knative.dev/minScale: '1'` from the template, so it drains the same production
queues alongside the live revision. Use `--canary` to validate the webhook handlers and
`/health` on a tagged URL; do not read it as "this code is not touching production work."
The same overlap exists for a few seconds during any ordinary revision swap, which is why a
migration whose old and new code disagree about a column should land off-peak.

That gap caused GOO-343/GOO-344: PR #72 added `parts.embedding`/`persons.embedding` and the worker code selecting them in one commit, only the code shipped, and for five days every entry's post-enrichment run died on `column "embedding" does not exist` in two stages while the embedding cache never populated a row. The verify step is separate from the push on purpose — a push can be aimed at the wrong project or skipped, so the check asks the linked database what it actually has.

`worker/service.yaml` is the versioned record of the service's configuration; read its header before changing anything there. Two of its settings are load-bearing rather than tuning: `minScale=1` and `cpu-throttling=false`. The worker is a **pull** worker, so it has no requests to scale up on — at zero instances, or with CPU throttled between requests, the queues simply stop draining. Neither failure raises an error; a voice entry just never finishes and it reads as a transcription bug.

## Architecture

The database is the authority. Clients never write domain tables directly: they call `security definer` RPCs (`submit_entry`, `submit_audio_entry`, `submit_letter_entry`, `submit_audio_letter_entry`, `rename_part`, `merge_parts`, `merge_persons`, `resolve_prompt`, `reanalyze_entry`, `delete_account`, …) which enforce the trial/subscription gate, write rows, and enqueue PGMQ work. RLS + column grants are the backstop; the RPC is the intended door.

Four PGMQ queues, drained in order by one poll loop (`worker/src/worker.ts:runLoop`):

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

The worker also serves `GET /health`, `POST /webhooks/revenuecat`, `POST /webhooks/transcription`, and `POST /admin/backfill-part-summaries` on `PORT` (Cloud Run). The server and drain loops are skipped under Vitest via `shouldStartServer(process.env.VITEST)` so tests can import handlers from `index.ts` without binding a port.

The worker's LLM calls go to AWS Bedrock in us-east-1 directly (GOO-872, GOO-875); the Vercel AI Gateway route was retired on 2026-10-01 (GOO-887). The three synchronous edge functions (`recall-answer`, `suggest-part-names`, `embed-query`) instead call AWS Bedrock in us-east-1 directly with `BEDROCK_API_KEY` (GOO-873): chat on DeepSeek V3.2 through the OpenAI-compatible path, embeddings on Titan Text V2 at a pinned 1024 dimensions. Each keeps a byte-identical `bedrock.ts` that fails closed on any `BEDROCK_BASE_URL` off `bedrock-runtime.us-east-1.amazonaws.com`; `gateway-privacy-contract.test.ts` holds the copies and the request shapes. Per-call tokens/cost land in `public.llm_calls`, attributed via an `AsyncLocalStorage` context (`observability.ts`) that the pipeline runner sets around each stage — call sites don't thread it. Writes there are deliberately swallowed on error. Routing sits behind `LlmPort` (`worker/src/llm/`): one HTTP engine and exactly one adapter, Bedrock (decision 005 amendments). `LLM_PROVIDER` unset or `bedrock` selects it (SigV4 from STS web-identity credentials, no static keys); `vercel`, the retired gateway, and any other value fail the boot, as does any `EMBEDDING_DIMENSIONS` but 1024 or a model missing from `BEDROCK_MODEL_SPECS`. A second route is a code change reviewed against the published recipient list, never an env flip.

Embeddings live in two sets of columns until the GOO-874 contract step (migration `20261001000002`): the legacy 1536-wide `embedding` / `embedding_hash` from the retired gateway, and the 1024-wide `embedding_1024` / `embedding_1024_hash` Bedrock writes, on `entries`, `parts_knowledge_base`, `parts` and `persons`, with `search_entries` and `search_entries_1024` beside them. The worker reads and writes the 1024 columns only (GOO-887). `worker/src/embedding-width.ts` is the one place the worker turns `EMBEDDING_DIMENSIONS` into a column; never name a 1024 column or cast to a sized `halfvec` anywhere else (`embedding-width.test.ts` enforces it). `worker/scripts/reembed-1024.ts` fills the 1024 columns, run by a person only; `context/drafts/goo-874-embedding-1024-runbook.md` has the order, and the contract step that drops the 1536 objects is a draft there, not a migration.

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

**Every new table and function in `public` is born with client grants.** Supabase's default privileges give `anon` and `authenticated` every table verb (`arwdDxtm` — including TRUNCATE, which RLS does not govern, and on PostgreSQL 17 MAINTAIN, which `information_schema` does not report) and EXECUTE on every function. A migration that creates one must state what the client roles hold — `revoke all ... from anon, authenticated` then grant back only what a client uses — and a SECURITY DEFINER function a client can call must take the account from `auth.uid()`, never an argument. Internal definer helpers that take a uid on purpose (`lock_account_for_write`, `expire_insights_naming`) are fine as long as no client role holds EXECUTE on them. Revoke `service_role` from them too: the default privileges grant it, nothing calls them with a service key (the worker connects as `postgres`, and a definer caller runs as its owner), and a leaked key could otherwise aim them at any account. `supabase/tests/service_role_internal_helpers_test.sql` pins the current set (GOO-926). Revoking one verb at a time is how this went wrong before: `revoke delete` left TRUNCATE and MAINTAIN standing, and function migrations that revoked from `public, anon` left `authenticated` holding the default grant (GOO-656, GOO-657). `supabase/tests/client_grant_surface_test.sql` asserts the whole client surface exactly and fails on a new object until you add its intended grants there. It runs on a local stack, so on its own it cannot see a grant or policy created out of band in production; `scripts/check-grant-drift.mjs` runs its same assertions against production daily (read-only, in `backend-migration-drift.yml`), so the rows in that test are the expected state for both (GOO-658).

**A client-callable SECURITY DEFINER function refuses a disconnected ChatGPT connector token itself.** RLS refuses one through the `*_connector_session_live` policies (GOO-935), but a definer function bypasses RLS. So its first plpgsql declaration is `goo937_live constant boolean := public.refuse_dead_connector();` (in a `language sql` function, the first statement is `select public.refuse_dead_connector();`). A declaration runs before any statement and outside the block's own EXCEPTION handler. `supabase/tests/connector_definer_liveness_test.sql` lists every client-callable definer function and fails on one without the guard, and calls each with a dead token (GOO-937).

**Scheduled recovery.** `reconcile_stuck_transcriptions()` runs every 5 minutes via `pg_cron` (migration `20260724000004`, refined by `…000007` and `…000009`). It is the safety net for lost webhooks — several worker branches deliberately do nothing and let it recover the entry, so don't "fix" them into eager failure.

## Conventions

Migrations are strictly ordered and additive — `YYYYMMDDNNNNNN_name.sql`, never edited after landing (see the `submit_audio_entry` / `reconcile` chains, each refinement a new file). Squawk runs with `assume_in_transaction = true` and `prefer-bigint-over-int` excluded.

Worker TypeScript is ESM with **`.ts` extensions on relative imports** (`allowImportingTsExtensions` + `rewriteRelativeImportExtensions`), `strict` and `noUncheckedIndexedAccess` on. `vitest.config.ts` injects fake env so `config.ts`'s fail-fast import works — note `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` are pinned **empty** on purpose so `storage.test.ts` keeps asserting the unconfigured-worker contract; don't "helpfully" fill them in.

**Bind JSON as text, then cast: `${JSON.stringify(x)}::text::jsonb`, never `${x}::jsonb`.** postgres.js resolves a bare `::jsonb` parameter as jsonb and serializes the bound string a second time, so the column stores a jsonb STRING: `->>` reads NULL in SQL and the app's payload reader drops it. Every `prompts.payload` row in production was a string until GOO-939. `src/__tests__/no-bare-jsonb-bind.test.ts` fails the unit suite on a new one, and since 20261003000003 `prompts_payload_is_object` refuses such a payload at the insert (23514). A question the user dismissed or answered is never asked again (decision 024, `stages/settled-prompts.ts`): a stage that writes prompts filters settled targets before its model call and refuses them in its insert.

Comments in this codebase carry the reasoning behind non-obvious control flow (why a branch acks instead of retries, why an order of writes matters). When changing that logic, update the comment — it's the only record of the failure mode being defended against.
