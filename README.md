# Feeling Mindful Supabase

[![pgTAP](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/pgtap.yml/badge.svg)](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/pgtap.yml)
[![Migration Lint](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/migration-lint.yml/badge.svg)](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/migration-lint.yml)
[![Worker](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/worker.yml/badge.svg)](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/worker.yml)
[![Edge Functions](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/edge-functions.yml/badge.svg)](https://github.com/feeling-mindful/feeling-mindful-supabase/actions/workflows/edge-functions.yml)

Supabase backend and external LLM worker for Feeling Mindful / GoodParts. The repo owns the Postgres schema, row-level security policies, the queue-backed entry analysis pipeline, async long-audio transcription, RevenueCat subscription webhook handling, and BecomingOne meditation content migration tooling.

> The `.github/copilot/` documentation set this generator normally reads (Architecture, Technology_Stack, Coding_Standards, Unit_Tests, Workflow_Analysis, Project_Folder_Structure, Code_Exemplars) and `.github/copilot-instructions.md` are **not present** in this checkout. This README is generated from the repository source itself — migrations, worker code, edge functions, tests, CI workflows, and `AGENTS.md`.

## Technology Stack

| Layer | Technology |
|---|---|
| Database | PostgreSQL 17 via the Supabase stack (Auth, Realtime, Storage, Studio) |
| Postgres extensions | `pgvector` (halfvec 1536 + HNSW), `pgmq` (durable queues), `pg_cron` (scheduled sweeps), `pg_net` |
| Worker | Node.js 24 (LTS), TypeScript 5.7 (ESM, `strict` + `noUncheckedIndexedAccess`) |
| DB access | `postgres` 3.4 (`prepare: false` for Supavisor transaction pooling) |
| Edge functions | Deno 2 (`supabase/functions/`), tested with `jsr:@std/assert` |
| LLM / embeddings | OpenRouter (DeepSeek V4 Flash + Pro, OpenAI `text-embedding-3-small`) |
| Speech-to-text | AssemblyAI (EU endpoint) |
| Error reporting | Sentry (`@sentry/node` 10.70.0) — no-op without `SENTRY_DSN` |
| Worker tests | Vitest 4.1.11 |
| DB tests | pgTAP via `supabase test db` |
| Migration lint | Squawk (`.squawk.toml`, `pg_version = 17.0`) |
| Prompt/model evals | promptfoo (offline, local only) |
| Packaging | Docker, Cloud Run compatible |

## Project Architecture

The database is the system of record. Clients never write domain tables directly — they call `security definer` RPCs that enforce the trial/subscription gate, write rows, and enqueue PGMQ work. RLS and column-level grants are the backstop; the RPC is the intended door.

Four PGMQ queues, drained in order by a single poll loop in the worker:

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

worker ENTRY_STAGES        -> entries / parts / persons / relationships  (terminal on failure)
     -> pgmq.post_enrichment
worker POST_ENRICHMENT_STAGES -> forecasts / summaries / memory / embeddings / prompts  (best-effort)

pgmq.seed_prompts          -> user-level onboarding prompt seed          (best-effort)
pg_cron (*/5 min)          -> public.reconcile_stuck_transcriptions()    (lost-webhook safety net)
```

Stage sets (`worker/src/pipeline.ts`):

- **`ENTRY_STAGES`** — cleanup, analyze, detect-persons, summarize-persons, map-relationships. User-visible and **terminal on failure**: a throw marks the entry and job `failed` and archives the message.
- **`POST_ENRICHMENT_STAGES`** — forecast, summarize-parts, synthesize-memory, embed, suggest-prompts, detect-duplicates, detect-person-duplicates, detect-rename-candidates. Each wrapped individually; a failure is logged and never disturbs the already-enriched entry.

The worker also runs an HTTP server for Cloud Run:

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

Prerequisites: Node.js 24.13+ (the `engines` floor; CI runs exactly that), npm, Supabase CLI, Docker (for the local stack and the worker image), and Deno 2 if you touch edge functions.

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
AI_GATEWAY_API_KEY=...
```

Optional environment, grouped by what it enables:

```bash
# LLM routing
AI_GATEWAY_BASE_URL=https://ai-gateway.vercel.sh/v1
MODEL_CLEANUP=deepseek/deepseek-v4-flash
MODEL_ANALYZE=deepseek/deepseek-v4-pro
MODEL_EMBEDDING=openai/text-embedding-3-small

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
SENTRY_DSN=...
DB_SSL=disable                     # local development only
DB_POOL_MAX=5
```

Configuration is **fail-closed**: `DATABASE_URL` and `AI_GATEWAY_API_KEY` throw at import if missing, and every shared secret defaults to `""`, which rejects all callers rather than opening a hole. The transcription submit path refuses to run when `PUBLIC_WEBHOOK_BASE` or `TRANSCRIPTION_WEBHOOK_SECRET` is unset, because an unreachable callback would burn a paid submission after the audio has already been deleted.

## Project Structure

```text
.
├── .github/workflows/          # migration-lint (Squawk), pgtap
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
- Vector embeddings stored as `halfvec(1536)` with HNSW cosine indexes.
- Part and person lifecycle RPCs: rename, merge, undo-merge, duplicate detection, and stale-insight expiry.
- RevenueCat webhook ingestion with idempotent subscription updates and retry-correct status codes.
- Owner-scoped RLS plus column-level grants that keep billing, quota, queue, and observability state server-only.
- BecomingOne shared meditation/course content with per-user reflections and sessions.
- Per-call LLM token and cost telemetry in `public.llm_calls`, attributed by stage.
- Offline prompt and model evaluation with promptfoo.

## Development Workflow

Branch off `master` and open a pull request; both CI workflows key off `master` and pull requests.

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

Deploy code from the repository root. The canary path runs the same linked-project and
migration gates, but creates a tagged revision with no production traffic:

```bash
./worker/deploy.sh --canary
gcloud run services update-traffic goodparts-worker --to-tags canary=100 \
  --region us-central1 --project goodparts-prod

# Roll back by sending traffic to the previously recorded revision.
gcloud run services update-traffic goodparts-worker --to-revisions PREVIOUS_REVISION=100 \
  --region us-central1 --project goodparts-prod
```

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
export AI_GATEWAY_API_KEY=...
npx promptfoo@latest eval                              # analyze-stage model/cost comparison
npx promptfoo@latest eval -c suggest-prompts.eval.yaml # prompt-anchoring regression
npx promptfoo@latest view
```

See [`worker/evals/README.md`](worker/evals/README.md) for the rubric, the schema assertions, and why word count is deliberately not asserted.

Continuous integration runs four path-filtered workflows, one per layer:

| Workflow | Triggers on | Runs |
|---|---|---|
| `migration-lint.yml` | `supabase/migrations/**` | Squawk 2.62.0 over changed migrations only |
| `pgtap.yml` | `supabase/migrations/**`, `supabase/tests/**` | `supabase test db` (Supabase CLI 2.113.0) |
| `worker.yml` | `worker/**` | `npm ci`, typecheck, Vitest, build (Node 24.13 floor) |
| `edge-functions.yml` | `supabase/functions/**` | `deno check`, `deno lint`, `deno test -A` (Deno 2.9.5) |

All run on the self-hosted runner except `pgtap.yml`, which needs `ubuntu-latest` for Docker. `deno fmt --check` is deliberately not gated — these files use single quotes and `deno fmt` rewrites them to double, so enabling it would fail every file and force an unrelated reformat.

Those filters leave gaps — `supabase/config.toml` is in no workflow's paths, yet a bad value there breaks the stack `pgtap.yml` runs against. `.githooks/pre-push` covers them locally. Enable it once per clone:

```bash
git config core.hooksPath .githooks
```

> **Set it only while on a branch that contains `.githooks/`.** `core.hooksPath` is repo-wide config; `.githooks/` is branch content. Aimed at a directory absent from your current branch, git runs **no hooks at all** — neither the repo's nor the global ones this setting overrides — and says nothing. `git config --unset core.hooksPath` restores the global hooks.

| Changed paths | Hook runs |
|---|---|
| `worker/**` | typecheck + Vitest |
| `supabase/functions/**` | `deno check`, `deno lint`, `deno test -A` |
| `supabase/migrations/**` | Squawk on the changed files |
| `supabase/{migrations,tests}/**`, `supabase/config.toml` | `supabase migration up` + `supabase test db` |

Nothing relevant changed means the hook exits immediately. It applies pending migrations with `migration up`, never `db reset`, so it cannot wipe local dev data. Missing Docker, a stopped local stack, or absent Deno produce a warning and a skip rather than a blocked push — only real check failures block. Bypass with `SKIP_PREPUSH=1 git push`, or persistently with `touch .git/hooks-disable`.

## Contributing

1. Keep schema changes in a new ordered migration; never edit one that has landed.
2. Add or update pgTAP tests for RLS, grant, RPC, and queue behavior.
3. Add or update Vitest coverage for worker logic, and Deno tests for edge functions.
4. Run the relevant commands above and report anything you could not run.
5. Keep prompt changes synchronized between the production stage and the eval prompt.
6. Keep `README.md`, `AGENTS.md`, and `CLAUDE.md` in sync when commands, setup, or architecture change.
7. Keep changes scoped to the requested behavior — no unrelated refactors, no reverting unrelated working-tree changes.

Never commit `.env`, service-role keys, OpenRouter or AssemblyAI keys, Firebase service-account JSON, or RevenueCat/admin secrets. Never put real user journal text in tests or eval fixtures.

Reference implementations worth reading before writing similar code:

- [`worker/src/pipeline.ts`](worker/src/pipeline.ts) — stage orchestration and the redelivery-safety reasoning for transcription.
- [`worker/src/index.ts`](worker/src/index.ts) — webhook idempotency guards and retry-correct status codes.
- [`worker/src/worker.ts`](worker/src/worker.ts) — queue draining, poison-message handling, `isUuid` payload guards.
- [`supabase/migrations/20260621000001_init_schema.sql`](supabase/migrations/20260621000001_init_schema.sql) — base schema, extensions, RLS, queues.
- [`supabase/migrations/20260627000001_prompt_loop.sql`](supabase/migrations/20260627000001_prompt_loop.sql) — prompt loop and prompt-aware `submit_entry`.
- [`supabase/tests/rls_test.sql`](supabase/tests/rls_test.sql) — the pgTAP style used across the suite.

Further guidance: [`AGENTS.md`](AGENTS.md) and [`CLAUDE.md`](CLAUDE.md).

## License

No license file is present in this repository.
