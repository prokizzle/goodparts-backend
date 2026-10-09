# Feeling Mindful Supabase

[![pgTAP](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-pgtap.yml/badge.svg)](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-pgtap.yml)
[![Migration Lint](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-migration-lint.yml/badge.svg)](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-migration-lint.yml)
[![Worker](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-worker.yml/badge.svg)](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-worker.yml)
[![Edge Functions](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-edge-functions.yml/badge.svg)](https://github.com/feeling-mindful/goodparts/actions/workflows/backend-edge-functions.yml)

Supabase backend and external LLM worker for Feeling Mindful / GoodParts. The repo owns the Postgres schema, row-level security policies, the queue-backed entry analysis pipeline, async long-audio transcription, RevenueCat subscription webhook handling, and BecomingOne meditation content migration tooling.

> The `.github/copilot/` documentation set this generator normally reads (Architecture, Technology_Stack, Coding_Standards, Unit_Tests, Workflow_Analysis, Project_Folder_Structure, Code_Exemplars) and `.github/copilot-instructions.md` are **not present** in this checkout. This README is generated from the repository source itself — migrations, worker code, edge functions, tests, CI workflows, and `AGENTS.md`.

## Technology Stack

| Layer | Technology |
|---|---|
| Database | PostgreSQL 17 via the Supabase stack (Auth, Realtime, Storage, Studio) |
| Postgres extensions | `pgvector` (halfvec 1024 + HNSW; the 1536 columns were dropped by GOO-1023), `pgmq` (durable queues), `pg_cron` (scheduled sweeps), `pg_net` |
| Worker | Node.js 24 (LTS), TypeScript 5.7 (ESM, `strict` + `noUncheckedIndexedAccess`) |
| DB access | `postgres` 3.4 (`prepare: false` for Supavisor transaction pooling) |
| Edge functions | Deno 2 (`supabase/functions/`), tested with `jsr:@std/assert` |
| LLM / embeddings | AWS Bedrock in us-east-1, the only route (DeepSeek V3.2, Qwen3 Next 80B A3B, GLM-5, Amazon Titan Text Embeddings V2 at 1024); the Vercel AI Gateway route was retired 2026-10-01 (GOO-887) |
| Speech-to-text | AssemblyAI (EU endpoint) |
| Error reporting | Sentry (`@sentry/node` 10.75.3) — no-op without `SENTRY_DSN` |
| Worker tests | Vitest 5.0.2 |
| DB tests | pgTAP via `supabase test db` |
| Migration lint | Squawk (`.squawk.toml`, `pg_version = 17.0`) |
| Prompt/model evals | promptfoo (offline, local only) |
| Packaging | ARM64 Docker on one AWS EC2 host; GOO-945 cutover complete (2026-10-07) |

## Project Architecture

The database is the system of record. Clients never write domain tables directly — they call `security definer` RPCs that enforce the trial/subscription gate, write rows, and enqueue PGMQ work. RLS and column-level grants are the backstop; the RPC is the intended door.

Four PGMQ queues are drained in order by a single poll loop in the worker (`notifications` and `seal_backfill` also exist, with no consumer yet):

```text
                 ┌── text path ──────────────────────────────────┐
Client ──────────┤  public.submit_entry(...)                     │
                 │    -> entries (transcript inline) + pipeline_jobs
                 │    -> pgmq.entry_pipeline                     │
                 └───────────────────────────────────────────────┘

                 ┌── audio path ─────────────────────────────────┐
Client ──────────┤  upload {uid}/{jobId}.wav -> storage: entry-audio
                 │  public.submit_audio_entry(...)               │
                 │    -> entries (status 'transcribing')         │
                 │    -> pgmq.transcription                      │
                 │  worker -> AssemblyAI (audio deleted on submit)
                 │  AssemblyAI -> POST /webhooks/transcription   │
                 │    -> transcript written + pgmq.entry_pipeline (one txn)
                 └───────────────────────────────────────────────┘

                 ┌── import path (GOO-620) ──────────────────────┐
Client ──────────┤  public.import_entries(...)                   │
                 │    -> entry_imports + up to 50 entries        │
                 │       (source 'import') + pipeline_jobs       │
                 │    -> pgmq.entry_pipeline, 30 s apart         │
                 └───────────────────────────────────────────────┘

worker ENTRY_STAGES        -> entries / parts / persons / relationships  (terminal on failure)
     -> pgmq.post_enrichment
worker POST_ENRICHMENT_STAGES -> forecasts / summaries / memory / embeddings / prompts  (best-effort)

pgmq.seed_prompts          -> user-level onboarding prompt seed          (best-effort)
pg_cron (*/5 min)          -> public.reconcile_stuck_transcriptions()    (lost-webhook safety net)
```

Stage sets (`worker/src/pipeline.ts`):

- **`ENTRY_STAGES`** — cleanup, analyze, detect-persons, map-relationships. User-visible and **terminal on failure**: a throw marks the entry and job `failed` and archives the message.
- **`POST_ENRICHMENT_STAGES`** — embed and summarize-persons first, in order; then forecast, summarize-parts, synthesize-memory, detect-duplicates, detect-person-duplicates and detect-rename-candidates, three at a time; then suggest-prompts last. Each wrapped individually; a failure is logged and never disturbs the already-enriched entry.
- **`IMPORT_ENTRY_STAGES`** and **`IMPORT_POST_ENRICHMENT_STAGES`** — the import lane (GOO-620, decision 017): analyze and detect-persons, then embed alone. `processEntry` and `processPostEnrichment` pick the lane from `entries.source`, and an imported entry never sends a push.

The worker also runs an HTTP server for health and provider callbacks:

| Route | Purpose |
|---|---|
| `GET /health`, `GET /` | liveness (`ok`) |
| `POST /webhooks/revenuecat` | subscription status updates, shared-secret auth |
| `POST /webhooks/transcription` | AssemblyAI completion callback, dedicated shared secret |
| `POST /admin/backfill-part-summaries` | bounded, idempotent backfill, separate admin secret |

Node caps the complete inbound request-header block at 8 KiB, so an oversized W3C
`baggage` header is rejected with 431 before telemetry extraction or route dispatch.

`public.entries` and `public.prompts` are published to Realtime so the client sees status transitions and live prompt swaps.

## Getting Started

Prerequisites: Node.js 24.13+ (the `engines` floor; `backend-worker.yml` tests on that minor), npm, Supabase CLI, Docker (for the local stack and the worker image), and Deno 2 if you touch edge functions.

Start Supabase locally:

```bash
supabase start
supabase db reset
```

Install and run the worker:

```bash
cd worker
npm install
npm run dev
```

Required worker environment:

```bash
DATABASE_URL=postgres://...        # Supabase pooler URL in production
```

Bedrock needs no static key in production: the AWS worker reads its native EC2 role through
IMDSv2. Locally it reads `AWS_PROFILE` or `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`.
Production has run on AWS since the GOO-945 cutover on 2026-10-07.

Optional environment, grouped by what it enables:

```bash
# LLM routing (Bedrock only; any other value stops the boot)
LLM_PROVIDER=bedrock
EMBEDDING_DIMENSIONS=1024
MODEL_CLEANUP=qwen.qwen3-next-80b-a3b       # must be in BEDROCK_MODEL_SPECS
MODEL_ANALYZE=deepseek.v3.2
MODEL_SYNTHESIZE=zai.glm-5

# Async audio transcription (all four required for the audio path to work)
ASSEMBLYAI_API_KEY=...
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
PUBLIC_WEBHOOK_BASE=https://<this-worker>
TRANSCRIPTION_WEBHOOK_SECRET=...

# Queue + loop tuning
PGMQ_VT_SECONDS=300
PGMQ_BATCH=1
IDLE_POLL_MS=2000
MAX_ATTEMPTS=3

# Endpoints and ops
PORT=8080
REVENUECAT_WEBHOOK_SECRET=...
ADMIN_SECRET=...

# Vendor erasure on account deletion (GOO-867). Optional: while unset, the
# deletion_register drain leaves that vendor's rows outstanding and logs it once.
POSTHOG_PERSONAL_API_KEY=...        # person:write scope only
POSTHOG_PROJECT_ID=...
POSTHOG_API_HOST=https://us.posthog.com   # private API host, not the ingest host
REVENUECAT_V2_SECRET_API_KEY=...    # V2 secret key, customer_information:customers:read_write
REVENUECAT_PROJECT_ID=projbf601b57  # required with the key; the worker will not boot without it
SENTRY_DSN=...
DB_SSL=disable                     # local development only
DB_POOL_MAX=5
```

Configuration is **fail-closed**: `DATABASE_URL` throws at import if missing, an `LLM_PROVIDER` other than `bedrock` or an `EMBEDDING_DIMENSIONS` other than 1024 stops the boot, and every shared secret defaults to `""`, which rejects all callers rather than opening a hole. The transcription submit path refuses to run when `PUBLIC_WEBHOOK_BASE` or `TRANSCRIPTION_WEBHOOK_SECRET` is unset, because an unreachable callback would burn a paid submission after the audio has already been deleted.

## Project Structure

```text
.
├── .githooks/pre-push          # standalone-repo hook; not wired up in the monorepo
├── docs/superpowers/           # design specs and implementation plans
├── scripts/                    # BecomingOne Firestore -> Supabase seeding (+ node:test)
├── supabase/
│   ├── config.toml             # local stack + global Storage ceiling (buckets are migration-owned)
│   ├── functions/              # Deno edge functions (transcribe, suggest-part-names)
│   ├── migrations/             # ordered SQL: schema, RLS, grants, RPCs, queues, cron
│   └── tests/                  # pgTAP
└── worker/
    ├── Dockerfile
    ├── evals/                  # promptfoo configs (analyze, suggest-prompts)
    └── src/
        ├── stages/             # one module per pipeline stage
        └── __tests__/          # Vitest
```

Each edge function splits into `handler.ts` (all logic plus pure, testable helpers) and `index.ts` (a bare `Deno.serve(handler)`), so tests import the handler without starting a server.

## Key Features

- Gated entry submission through `public.submit_entry` and `public.submit_audio_entry`, with server-managed trial and subscription state.
- Async long-audio transcription: transient private Storage bucket, AssemblyAI EU submission, webhook completion, and a `pg_cron` reconciliation sweep for lost callbacks.
- Durable background processing on `pgmq`, with a two-tier failure contract (terminal core stages, best-effort enrichment).
- LLM analysis for moods, themes, IFS parts, persons, relationships, forecasts, memory, and follow-up prompts.
- Vector embeddings stored as `halfvec(1024)` (Titan V2, Bedrock) with HNSW cosine indexes, searched by `search_entries_1024`. The legacy 1536-wide columns (text-embedding-3-small, from the retired gateway route) and `search_entries` were dropped by the GOO-1023 contract step.
- Part and person lifecycle RPCs: rename, merge, undo-merge, duplicate detection, and stale-insight expiry.
- RevenueCat webhook ingestion with idempotent subscription updates and retry-correct status codes.
- Owner-scoped RLS plus column-level grants that keep billing, quota, queue, and observability state server-only.
- BecomingOne shared meditation/course content with per-user reflections and sessions.
- Per-call LLM token and cost telemetry in `public.llm_calls`, attributed by stage.
- Offline prompt and model evaluation with promptfoo.

## Development Workflow

Branch off `main` and open a pull request against it. The backend's CI workflows run on pull requests and on pushes to `main` that touch their paths; the list is under Testing below.

Database changes — migrations are the source of truth and are **additive**. Never edit a migration that has landed; add a new ordered one (the `submit_audio_entry` and `reconcile_*` chains are each a sequence of refinements):

```bash
supabase migration new <name>
supabase db reset
supabase test db
npx --yes squawk-cli --config .squawk.toml supabase/migrations/<migration>.sql
```

Worker changes:

```bash
cd worker
npm run typecheck
npm test
npm run build
```

Prompt or model changes: `worker/evals/analyze.prompt.js` deliberately mirrors the `SYSTEM` constant in `worker/src/stages/analyze.ts` — they cannot share a module, so edit both together and re-run the evals. The mirror is enforced: `worker/src/__tests__/analyze-prompt-sync.test.ts` fails on any drift between the two.

Build and ship the worker container:

```bash
cd worker
docker build -t goodparts-worker .   # entrypoint: node dist/index.js, listens on $PORT
```

Deploy from `backend/` with the [AWS worker runbook](worker/aws/README.md):

```bash
./worker/deploy.sh --prepare   # prepare image/role/HTTPS; no queue consumer
./worker/deploy.sh --dry-run
./worker/deploy.sh             # linked-project and migration gates, then AWS activation
# Roll back to a prior compatible image; the same gates still run:
./worker/deploy.sh --image 063331380238.dkr.ecr.us-east-1.amazonaws.com/goodparts-worker@sha256:<digest>
```

The worker runs on AWS at `https://worker.goodparts.ai`. Activation requires every old Cloud
Run worker revision to be stopped, including tagged canaries. AWS releases stop the previous
container before starting the replacement. Do not roll back past GOO-620 after imported
entries exist; fix forward. The GOO-945 cutover ran on 2026-10-07: it kept a
temporary request-only relay for callbacks sent to the old URL, updated the worker's public
callback base, and changed RevenueCat's webhook integration. The relay stays until the old
retry windows close. Diagnose the host through SSM Session Manager, not SSH. The new host configuration
is `worker/aws/infrastructure.yaml`; non-secret runtime settings are `worker/aws/runtime.json`.

Seed BecomingOne content from Firestore (dry run by default):

```bash
node scripts/seed-becomingone-content.mjs

GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json \
SUPABASE_URL=... \
SUPABASE_SERVICE_ROLE_KEY=... \
node scripts/seed-becomingone-content.mjs --live
```

## Coding Standards

See `AGENTS.md` for the full set. The rules that matter most here:

**SQL**

- RLS, grants, column locks, and RPC privileges belong in migrations, not in application code.
- Keep server-managed fields (subscription status, trial counters, queue metadata) revoked from `authenticated`; clients must not be able to self-grant paid status.
- Prefer idempotent operations for webhooks, seeds, backfills, and queue claim/enqueue paths.
- Index with the query path in mind, especially user-scoped reads and vector search.

**TypeScript**

- ESM with explicit `.ts` extensions on relative imports (`allowImportingTsExtensions` + `rewriteRelativeImportExtensions`).
- Preserve `strict` and `noUncheckedIndexedAccess`; keep `worker/src/config.ts` fail-fast.
- Small stage modules implementing the shared `Stage` shape from `worker/src/stages/types.ts`.
- Queue processing must be idempotent: stale redeliveries, duplicate webhooks, and retried jobs are normal, not exceptional.
- Treat `ENTRY_STAGES` as user-visible and terminal; treat `POST_ENRICHMENT_STAGES` as best-effort and non-fatal.

Comments in this codebase record *why* a branch acks instead of retries, or why two writes share a transaction. They are the only record of the failure mode being defended against — update them when the logic changes.

## Testing

Database (pgTAP) — covers RLS isolation, column privileges, RPC semantics, queue behavior, and cross-user leakage. No per-file filter; the whole suite runs in one pass. The pgTAP extension is installed by the test runner, not by a migration:

```bash
supabase test db
```

Worker (Vitest):

```bash
cd worker
npm test
npx vitest run -t "<test name>"
npx vitest run src/__tests__/transcription-webhook.test.ts
```

`worker/vitest.config.ts` injects harmless env so `config.ts` can be imported without real secrets. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are pinned **empty on purpose** so `storage.test.ts` keeps asserting the unconfigured-worker contract — do not fill them in.

Edge functions (Deno) — Vitest never sees these, so run them directly:

```bash
deno test -A supabase/functions/transcribe/index.test.ts
deno test -A supabase/functions/suggest-part-names/index.test.ts
```

Seed script:

```bash
node --test scripts/seed-becomingone-content.test.mjs
```

Prompt and model evals — synthetic fixtures only, never real journal text:

```bash
cd worker/evals
export AWS_PROFILE=bedrock
npx promptfoo@latest eval                              # analyze-stage model/cost comparison
npx promptfoo@latest eval -c suggest-prompts.eval.yaml # prompt-anchoring regression
npx promptfoo@latest view
```

See [`worker/evals/README.md`](worker/evals/README.md) for the rubric, the schema assertions, and why word count is deliberately not asserted.

Continuous integration lives in `.github/workflows/` at the monorepo root. Six workflows cover the backend. Each is path-filtered on both pull requests and pushes to `main`, and each also triggers on its own workflow file. Paths are from the repository root:

| Workflow | Check | Triggers on | Runs |
|---|---|---|---|
| `backend-migration-lint.yml` | `Squawk` | `backend/supabase/migrations/**/*.sql`, `backend/.squawk.toml` | Squawk 2.62.0 over changed migrations only |
| `backend-pgtap.yml` | `pgTAP` | `backend/supabase/migrations/**/*.sql`, `backend/supabase/tests/**/*.sql`, `backend/supabase/config.toml` | `supabase db start`, then `supabase test db` (Supabase CLI 2.113.0) |
| `backend-worker.yml` | `Typecheck, test, build` | `backend/worker/**`, `backend/supabase/functions/**` | `npm ci`, typecheck, Vitest, build (Node 24.13 floor) |
| `backend-edge-functions.yml` | `Check, lint, test` | `backend/supabase/functions/**` | per-function `deno check`, `deno lint`, per-function `deno test -A` (Deno 2.9.5) |
| `backend-worker-integration.yml` | `SQL integration` | `backend/worker/**`, `backend/supabase/migrations/**`, `backend/supabase/config.toml` | `npm ci`, `supabase db start`, `npm run test:integration` against the local stack |
| `backend-scripts.yml` | `Unit tests, migration hygiene` | `backend/scripts/**`, `backend/supabase/**`, `backend/worker/package.json`, `backend/worker/package-lock.json`, `apps/goodparts/src/services/admit-rejection-codes.json` | `node --test 'scripts/*.test.mjs'` (including the supabase-js pin and admit-manifest copy checks), then `check-migration-hygiene.mjs origin/main` |

`backend-migration-drift.yml` runs daily at 14:00 UTC or by manual dispatch and compares the repository's migrations with production, read-only; see [`docs/ci-migration-drift.md`](docs/ci-migration-drift.md).

None of these is a required check. Branch protection on `main` requires only `ci`, `deps` and `actionlint`, which belong to the mobile app's `ci.yml` and to `lint-workflows.yml`. A red backend check shows on the PR but does not block the merge by itself, and a green PR means only that the workflows matching its paths passed. When a test starts reading a new path, add that path to its workflow's filters, on both triggers.

Every job runs on the self-hosted Linux pool (`runs-on: [self-hosted, linux]`), pgTAP and SQL integration included: each runner pod carries a `docker:dind` sidecar, which is where `supabase db start` gets Docker. Nothing runs on GitHub-hosted runners, whose minutes are capped for the org (GOO-583). `deno fmt --check` is deliberately not gated — these files use single quotes and `deno fmt` rewrites them to double, so enabling it would fail every file and force an unrelated reformat.

`.githooks/pre-push` is the standalone backend repository's pre-push hook. It is kept but **not wired up** in the monorepo (see the root `CLAUDE.md`), and `git config core.hooksPath .githooks` would not enable it: that value resolves against the repository root, where there is no `.githooks/`, so git would run no hooks at all, including the global ones the setting overrides. Pointed at `backend/.githooks` it would still check nothing, because it matches paths relative to `backend/` (`^worker/`, `^supabase/`) while git reports them from the repository root. Its references to `origin/master`, for the merge base and for the fetch before the hygiene check, are also wrong for this repository, which has only `main`. What it checked, keyed on paths relative to `backend/`:

| Changed paths | Hook runs |
|---|---|
| `worker/**` | typecheck + Vitest |
| `supabase/functions/**` | per-function `deno check`, `deno lint`, per-function `deno test -A` |
| `supabase/migrations/**` | migration hygiene, then Squawk (unpinned) on the changed files |
| `supabase/{migrations,tests}/**`, `supabase/config.toml` | `supabase migration up` + `supabase test db` |

It has no counterpart to `backend-scripts.yml`'s unit tests, supabase-js pin guard or admit-manifest copy check, and does not run the SQL integration suite.

## Contributing

1. Keep schema changes in a new ordered migration; never edit one that has landed.
2. Add or update pgTAP tests for RLS, grant, RPC, and queue behavior.
3. Add or update Vitest coverage for worker logic, and Deno tests for edge functions.
4. Run the relevant commands above and report anything you could not run.
5. Keep prompt changes synchronized between the production stage and the eval prompt.
6. Keep `README.md`, `AGENTS.md`, and `CLAUDE.md` in sync when commands, setup, or architecture change.
7. Keep changes scoped to the requested behavior — no unrelated refactors, no reverting unrelated working-tree changes.

Never commit `.env`, service-role keys, AWS or AssemblyAI keys, Firebase service-account JSON, or RevenueCat/admin secrets. Never put real user journal text in tests or eval fixtures.

Reference implementations worth reading before writing similar code:

- [`worker/src/pipeline.ts`](worker/src/pipeline.ts) — stage orchestration and the redelivery-safety reasoning for transcription.
- [`worker/src/index.ts`](worker/src/index.ts) — webhook idempotency guards and retry-correct status codes.
- [`worker/src/worker.ts`](worker/src/worker.ts) — queue draining, poison-message handling, `isUuid` payload guards.
- [`supabase/migrations/20260621000001_init_schema.sql`](supabase/migrations/20260621000001_init_schema.sql) — base schema, extensions, RLS, queues.
- [`supabase/migrations/20260627000001_prompt_loop.sql`](supabase/migrations/20260627000001_prompt_loop.sql) — prompt loop and prompt-aware `submit_entry`.
- [`supabase/tests/rls_test.sql`](supabase/tests/rls_test.sql) — the pgTAP style used across the suite.

Further guidance: [`AGENTS.md`](AGENTS.md) and [`CLAUDE.md`](CLAUDE.md).

## License

See the repository-root [LICENSE](../LICENSE).

The repository's own source is proprietary and confidential. Third-party dependencies remain
under their own licenses, and `scripts/check-licenses.mjs` gates the tracked lockfiles in CI
before any install runs.
