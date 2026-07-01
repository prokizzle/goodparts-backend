# Feeling Mindful Supabase

Supabase backend and external LLM worker for Feeling Mindful / GoodParts. The repo owns the Postgres schema, row-level security policies, queue-backed entry analysis pipeline, RevenueCat subscription webhook handling, and BecomingOne meditation content migration tooling.

> Note: the `.github/copilot` documentation referenced by the README generator skill is not present in this checkout. This README is generated from the repository source, migrations, tests, and existing eval documentation.

## Technology Stack

- Supabase local development stack with Postgres 17, Auth, Realtime, Storage, pgTAP tests, and SQL migrations.
- PostgreSQL extensions: `pgvector`, `pgmq`, `pg_net`, and `pg_cron`.
- TypeScript worker running on Node.js 22+.
- `postgres` for database access from the worker.
- OpenRouter for LLM and embedding calls, with default models configured in `worker/src/config.ts`.
- Vitest for worker unit tests.
- Docker for production worker packaging.
- promptfoo for offline analyze-stage model evaluation.

## Architecture

The database is the system of record. Authenticated clients submit entries through the `submit_entry` RPC, which enforces trial/subscription gates, creates an entry and pipeline job, and enqueues work in PGMQ.

```text
Client
  -> public.submit_entry(...)
  -> Postgres entries + pipeline_jobs
  -> pgmq.entry_pipeline
  -> worker ENTRY_STAGES
  -> entries / parts / persons / relationships
  -> pgmq.post_enrichment
  -> worker POST_ENRICHMENT_STAGES
  -> forecasts / memory / embeddings / prompts
```

The worker also runs an HTTP server for Cloud Run compatibility:

- `GET /health` and `GET /` return `ok`.
- `POST /webhooks/revenuecat` applies RevenueCat subscription updates.
- `POST /admin/backfill-part-summaries` performs an authenticated, bounded backfill.

Core synchronous entry stages are cleanup, analysis, person detection, person summarization, and relationship mapping. Post-enrichment stages are forecast, part summaries, memory synthesis, embedding, and prompt suggestion.

## Getting Started

Prerequisites:

- Node.js 22 or newer.
- npm.
- Supabase CLI.
- Docker, if running the local Supabase stack or building the worker container.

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
DATABASE_URL=postgres://...
OPENROUTER_API_KEY=...
```

Common optional environment:

```bash
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
MODEL_CLEANUP=deepseek/deepseek-v4-flash
MODEL_ANALYZE=deepseek/deepseek-v4-pro
MODEL_EMBEDDING=openai/text-embedding-3-small
PGMQ_VT_SECONDS=300
PGMQ_BATCH=1
IDLE_POLL_MS=2000
MAX_ATTEMPTS=3
PORT=8080
REVENUECAT_WEBHOOK_SECRET=...
ADMIN_SECRET=...
DB_SSL=disable
DB_POOL_MAX=5
```

For production, use the Supabase pooler connection string for `DATABASE_URL`. The worker disables prepared statements to support Supavisor transaction pooling.

## Project Structure

```text
.
+-- scripts/
|   +-- seed-becomingone-content.mjs
|   +-- seed-becomingone-content.test.mjs
+-- supabase/
|   +-- config.toml
|   +-- migrations/
|   +-- tests/
+-- worker/
    +-- Dockerfile
    +-- evals/
    +-- src/
    |   +-- stages/
    |   +-- __tests__/
    +-- package.json
    +-- tsconfig.json
```

## Key Features

- Secure entry submission through `public.submit_entry`.
- Trial and subscription gating backed by server-managed profile columns.
- Durable background processing with `pgmq` queues.
- LLM-generated analysis for moods, themes, parts, persons, relationships, forecasts, memory, and prompts.
- Vector embedding storage with `pgvector` `halfvec(1536)` indexes.
- RevenueCat webhook ingestion with idempotent subscription updates.
- Strong RLS and column-level grants for owner isolation and server-only state.
- BecomingOne shared meditation/course content tables plus per-user reflections and sessions.
- Production LLM usage logging in `public.llm_calls`.
- Offline prompt/model evaluation for the analyze stage.

## Development Workflow

Use migrations as the source of truth for database changes:

```bash
supabase migration new <name>
supabase db reset
supabase test db
```

Use the worker scripts for TypeScript changes:

```bash
cd worker
npm run typecheck
npm test
npm run build
```

Build the worker container from the `worker` directory:

```bash
cd worker
docker build -t goodparts-worker .
```

Seed BecomingOne content from Firestore in dry-run mode by default:

```bash
node scripts/seed-becomingone-content.mjs
```

To upsert into Supabase, provide Firebase application credentials and Supabase service-role credentials, then pass `--live`:

```bash
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json \
SUPABASE_URL=... \
SUPABASE_SERVICE_ROLE_KEY=... \
node scripts/seed-becomingone-content.mjs --live
```

## Coding Standards

- Keep database authorization in migrations with explicit RLS policies and grants.
- Keep server-managed fields column-locked from authenticated clients.
- Prefer idempotent database operations for webhooks, seed scripts, and queue processing.
- Treat core entry stages as user-visible and terminal on failure; treat post-enrichment stages as best-effort.
- Keep worker configuration fail-fast for required production environment variables.
- Do not put real user journal transcripts in test fixtures or eval datasets.

## Testing

Run database tests:

```bash
supabase test db
```

Run worker tests:

```bash
cd worker
npm test
```

Run worker type checks:

```bash
cd worker
npm run typecheck
```

Run the seed script unit tests:

```bash
node --test scripts/seed-becomingone-content.test.mjs
```

Run analyze-stage prompt evals:

```bash
cd worker/evals
export OPENROUTER_API_KEY=...
npx promptfoo@latest eval
npx promptfoo@latest view
```

See `worker/evals/README.md` for the eval rubric, schema assertions, and cost-reporting details.

## Contributing

Before opening a change:

1. Keep schema changes in a new ordered migration.
2. Add or update pgTAP tests for RLS, RPC, grant, and queue behavior.
3. Add or update Vitest coverage for worker logic.
4. Run the relevant test commands above.
5. Keep prompt changes synchronized between production stage code and eval prompts when noted in `worker/evals/README.md`.

Useful source files:

- `supabase/migrations/20260621000001_init_schema.sql`
- `supabase/migrations/20260627000001_prompt_loop.sql`
- `worker/src/pipeline.ts`
- `worker/src/worker.ts`
- `worker/src/index.ts`
- `worker/evals/README.md`

## License

No license file is present in this repository.
