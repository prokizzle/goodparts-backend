# Decision: Technology Stack

## Context

The system stores journal entries, runs multi-stage LLM analysis over them, keeps vector
embeddings for recall, gates paid access, and transcribes long audio recordings through a
third-party provider. Those workloads have very different shapes:

- Domain writes must be gated and owner-scoped, and must never be bypassable by a mobile
  client.
- Analysis is a chain of LLM calls per entry — `ENTRY_STAGES` plus
  `POST_ENRICHMENT_STAGES` in `worker/src/pipeline.ts` is thirteen stage modules, each
  making at least one model call.
- Background work has to be durable across process restarts, and the process that drains
  it has to keep running when no HTTP request is in flight (`runLoop` in
  `worker/src/worker.ts` is a `while (!stopped)` poll loop).
- Two surfaces need to answer inbound HTTP: provider webhooks (RevenueCat, AssemblyAI)
  and short synchronous AI calls from the client.

The stack below is what the repository actually installs and configures.

## Decision

**Database and platform.** PostgreSQL 17 hosted on the Supabase stack.
`supabase/config.toml` pins `[db] major_version = 17` and enables `[auth]`,
`[realtime]`, and `[storage]` (including the `entry-audio` bucket used by the audio
path). `.squawk.toml` pins the same version for migration linting: `pg_version = "17.0"`.

**Postgres extensions.** `supabase/migrations/20260621000001_init_schema.sql` installs
four, each with the comment that states its job:

```sql
create extension if not exists vector       with schema extensions;  -- pgvector (vector/halfvec, HNSW)
create extension if not exists pg_net        with schema extensions;  -- async HTTP from Postgres
create extension if not exists pg_cron;                               -- scheduled jobs
create extension if not exists pgmq;                                  -- durable queues (Cloud Tasks replacement)
```

**Worker runtime.** Node.js 22 with TypeScript 5.7, ESM. `worker/package.json` declares
`"type": "module"`, `"engines": { "node": ">=22" }`, and pins `typescript ^5.7.3`,
`vitest ^2.1.8`, `@sentry/node ^8.55.2`, `@supabase/supabase-js ^2.110.8`, and
`postgres ^3.4.5`. `worker/tsconfig.json` sets `"target": "ES2022"`,
`"module": "NodeNext"`, `"strict": true`, `"noUncheckedIndexedAccess": true`, plus
`"allowImportingTsExtensions": true` and `"rewriteRelativeImportExtensions": true` —
which is why every relative import in `worker/src/` carries an explicit `.ts` extension.

**Database driver.** The `postgres` 3.4 driver, configured in `worker/src/db.ts` with
prepared statements disabled:

```ts
// `prepare: false` is required behind the Supabase transaction-mode pooler
// (Supavisor). Use the pooler connection string in production.
export const sql = postgres(config.databaseUrl, {
  prepare: false,
  ssl: process.env.DB_SSL === "disable" ? false : "require",
  max: Number(process.env.DB_POOL_MAX ?? 5),
  idle_timeout: 20,
});
```

Transaction-mode pooling hands a client a different backend connection per transaction,
so a server-side prepared statement created on one connection is not there on the next.
`prepare: false` keeps every statement self-contained.

**Edge functions.** Deno 2 — `supabase/config.toml` sets `[edge_runtime] deno_version = 2`.
Functions live in `supabase/functions/` (`transcribe/`, `suggest-part-names/`), each split
into `handler.ts`, a one-line `index.ts`, and `index.test.ts`.

**Error reporting.** `@sentry/node` 8, wired in `worker/src/sentry.ts` and initialized as
the first statement of `worker/src/index.ts`.

**Testing.** Vitest 2 for the worker (`worker/vitest.config.ts` injects placeholder env so
the fail-fast `config.ts` can be imported); pgTAP for the database, run by
`supabase test db` over `supabase/tests/*.sql`; Deno's own test runner for edge functions.

**Migration linting.** Squawk, configured by `.squawk.toml` and run per changed file by
`.github/workflows/migration-lint.yml` (pinned `squawk-cli@2.57.0`).
`.github/workflows/pgtap.yml` pins Supabase CLI `2.109.0`.

**Prompt evaluation.** promptfoo, run locally against the configs in `worker/evals/`.

**Packaging.** Docker targeting Cloud Run. `worker/Dockerfile` is a two-stage
`node:22-slim` build ending in `EXPOSE 8080` / `CMD ["node", "dist/index.js"]`, and
`worker/src/index.ts` notes "Cloud Run requires the container to listen on `$PORT`" above
the server it binds.

**The deliberate split: why a separate long-running worker exists.** The pipeline is not
run inside an edge function or inside Postgres. It runs in a container that outlives any
single request. Three properties in the code require that:

1. *It is a loop, not a handler.* `worker/package.json` describes the package as
   "External pipeline worker: polls the entry_pipeline pgmq queue and runs the LLM stages,
   writing results to Supabase Postgres." `runLoop` polls four queues in order forever,
   sleeping `config.idlePollMs` when everything is empty. Nothing triggers it; it is
   always running.
2. *The unit of work is long.* One entry runs five `ENTRY_STAGES` sequentially, then eight
   more off the post-enrichment queue, each an LLM round trip. The pgmq visibility timeout
   defaults to `PGMQ_VT_SECONDS = 300` (`worker/src/config.ts`), i.e. a single claimed job
   is expected to be able to hold its message for five minutes.
3. *It must survive the request that started it.* The audio path is explicitly split
   across processes: `processTranscription` submits to AssemblyAI and returns without
   waiting, and the completion arrives minutes later on a webhook to a different process
   invocation. Shutdown is likewise bounded to Cloud Run's SIGTERM grace window in
   `worker/src/index.ts` — `Promise.race([loop, new Promise((r) => setTimeout(r, 8000))])`
   — which only makes sense for a process holding in-flight background work.

Short, synchronous, request-shaped AI work does live in edge functions
(`supabase/functions/transcribe/handler.ts`, `supabase/functions/suggest-part-names/handler.ts`),
which is the complementary half of the same split.

## Rationale

Where the code records reasoning, it is quoted above: `prepare: false` is required behind
Supavisor transaction pooling (`worker/src/db.ts`); pgmq is chosen as a "Cloud Tasks
replacement" and pgvector/pg_cron/pg_net each carry a one-line justification in the init
migration; embeddings are pinned to OpenAI because "DeepSeek has no embedding model"
(`worker/src/config.ts`); OpenRouter is used rather than calling DeepSeek directly so that
`provider: { data_collection: "deny" }` keeps journal text off retaining and training
providers (`worker/src/config.ts`, applied in `worker/src/llm.ts`); halfvec is used
"to halve index RAM" (init migration header).

For the split between the external worker and the edge functions — the reasoning is
visible in the shapes described above (an unbounded poll loop, a 300s default visibility
timeout, a cross-process webhook completion, a bounded SIGTERM drain), but no file states
it as a choice. Rationale not documented in the existing codebase; inferred from
implementation.

## Alternatives Considered

Two are recoverable from comments:

- **A managed external queue.** The init migration labels pgmq "durable queues (Cloud
  Tasks replacement)", naming Cloud Tasks as the thing it replaces.
- **Calling the model provider directly.** `worker/src/config.ts` records that traffic is
  "Routed through OpenRouter (not DeepSeek-direct) so the chat() call's
  `provider: { data_collection: "deny" }` still keeps journal text off retaining/training
  providers."

The init migration also describes the schema as one that "Ports the Firestore IFS model to
relational Postgres", indicating a document store preceded this stack. Beyond these,
alternatives are not documented in the existing codebase.

## Outcomes

Outcomes to be documented as the project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Decision: PGMQ Queues and the Two-Tier Failure Contract](003-queue-architecture.md)
- [Decision: LLM Provider Routing](005-llm-provider-routing.md)
- [Decision: Vector Storage](008-vector-storage.md)
- [Decision: Testing Strategy](011-testing-strategy.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
