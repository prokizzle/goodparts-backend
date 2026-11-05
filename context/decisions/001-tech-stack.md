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

**Worker runtime.** Node.js 24 (LTS; was 22 until GOO-468, see Outcomes) with
TypeScript 7, ESM. `worker/package.json` declares `"type": "module"`,
`"engines": { "node": ">=24.13.0" }`, and pins `typescript ^7.0.2`,
`vitest ^5.0.2`, `@sentry/node 11.11.0` (exact), `@supabase/supabase-js 2.117.3` (exact),
and `postgres ^3.4.5`. `worker/tsconfig.json` sets `"target": "ES2022"`,
`"module": "NodeNext"`, `"strict": true`, `"noUncheckedIndexedAccess": true`, plus
`"types": ["node"]`, `"allowImportingTsExtensions": true`, and
`"rewriteRelativeImportExtensions": true` — which is why every relative import in
`worker/src/` carries an explicit `.ts` extension.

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
Functions live in `supabase/functions/` (`transcribe/`, `suggest-part-names/`,
`embed-query/`, `recall-answer/`), each split into `handler.ts`, a one-line `index.ts`, and
`index.test.ts`, with an isolated `deno.json` pinning `@supabase/supabase-js` exact
`2.117.3` (GOO-411 converged the pins at 2.112.2; GOO-471 moved them together to 2.112.3
and added `scripts/check-supabase-js-pins.mjs`, run by `backend-scripts.yml`, so the worker
and every function must name the same version or CI fails; GOO-568 moved every home to
2.116.0 and added the GoodParts app; GOO-1080 moved all 24 homes to 2.117.3, see Outcomes).

**supabase-js pin: hold at 2.116.0 (GOO-793, 2026-09-30; ended by GOO-1080, see Outcomes).**
The guard's homes are the
worker, every deployable edge function (enumerated from the directory, so a new function
is covered automatically), the GoodParts app and goodparts-web, each manifest plus its
lockfile. A `package.json` home must be an exact version; a range fails the check.
Dependabot's entries for the app and web ignore the package outright, and the check fails
if either loses that ignore, because the check itself is not a required status.
2.117.x was declined: its changes are auth-side (passkeys on by default, cross-tab refresh)
and postgrest typing, with no benefit to the service-role worker or the functions and no
advisory, while the app bump moves the Expo fingerprint through the lockfile-fed
`bundled-license-notices` extraSource and so costs a store build. Revisit with the next
store build or an advisory, and bump every home in one PR.

**Error reporting and inbound header bound.** `@sentry/node` 11.11.0 (10.74.0 until GOO-802, 10.75.3 until GOO-801, 11.8.0 until goodparts-dtt) is wired in
`worker/src/sentry.ts` and initialized as the first statement of `worker/src/index.ts`.
The worker's Node HTTP server sets `maxHeaderSize` to 8 KiB, so oversized `baggage`
headers are rejected by Node's parser before Sentry instrumentation or route dispatch.
The cap applies to the complete request-header block; that is intentionally stricter than
the W3C Baggage recommendation of 8 KiB for `baggage` alone and keeps enforcement at the
earliest application-controlled boundary.

**Testing.** Vitest `4.1.11` (exact; 4.1.10 until GOO-469) for the worker (`worker/vitest.config.ts` injects
placeholder env so the fail-fast `config.ts` can be imported; Vite/PostCSS/nanoid come in
as Vitest's graph and stay in `devDependencies`); pgTAP for the database, run by
`supabase test db` over `supabase/tests/*.sql`; Deno's own test runner for edge functions.

**Migration linting.** Squawk, configured by `.squawk.toml` and run per changed file by
`.github/workflows/migration-lint.yml` (pinned `squawk-cli@2.57.0`).
`.github/workflows/pgtap.yml` pins Supabase CLI `2.109.0`. (Pre-fold file names and
decision-time pins. The workflows are now `backend-migration-lint.yml` and
`backend-pgtap.yml` and carry the current pins; see the GOO-407 section below.)

**Prompt evaluation.** promptfoo, run locally against the configs in `worker/evals/`.

**Packaging.** Docker targeting Cloud Run. `worker/Dockerfile` is a two-stage
`node:24-slim` build ending in `EXPOSE 8080` / `CMD ["node", "dist/index.js"]`, and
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

The explicit 8 KiB request-header cap is defense in depth for GHSA-8988-4f7v-96qf.
Sentry 8 and 9 resolved `@opentelemetry/core` 1.30.1, whose W3C baggage extractor did not
bound inbound entry count, per-entry length, or aggregate length. Sentry 10 moves the
worker to OpenTelemetry 2, but the parser cap remains so a future tracing regression cannot
receive an unbounded header block from this service. Node 24 (like 22 before it) otherwise
defaults to a 16 KiB aggregate header limit, while Cloud Run documents request-size limits but no smaller
header-byte guarantee that the worker can rely on.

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

For the baggage limit, relying only on the OpenTelemetry patch was rejected because it
would remove the bound again if the telemetry dependency regressed. Checking the
`baggage` header inside the request listener was also rejected: Sentry instrumentation may
extract propagation data before the listener runs. A Node parser limit is earlier and uses
the runtime's existing 431 response path without custom parsing.

## Outcomes

- **2026-10-04 (GOO-945):** [Decision 026](026-aws-worker-hosting.md) adds the AWS EC2
  deployment path, native instance credentials, and a callback relay for the host migration.
  Production remains on its older Cloud Run revision until the ticket's cutover gate is met.
  The Docker worker and Supabase schema/queues retain their existing behavior.

- **2026-08-10 (GOO-408):** The worker moved through Sentry Node 9.47.1 to 10.69.0.
  The v8-to-v9 audit found no affected APIs in `worker/src/sentry.ts`; typecheck and the
  worker suite passed at the intermediate version. The v10 graph resolves OpenTelemetry
  2.9 or newer and contains no `@opentelemetry/core` below 2.8.0. The shared Node server
  now enforces the 8 KiB parser limit, with a socket-level regression test proving normal
  headers reach the listener while overflow receives 431 before dispatch.

- **2026-08-17 (GOO-467):** The base worker config now includes Node ambient types
  explicitly, so both inherited typecheck programs resolve `process`, `Buffer`, and
  `node:*` imports under TypeScript 7 instead of depending on transitive type discovery.
  The current TypeScript 5.9.3 gate, an isolated TypeScript 7.0.2 check, all 654 worker
  tests, and the production build pass.

- **2026-08-18 (GOO-468):** The worker runtime moved from Node 22 to **Node 24**. Node 22
  ("Jod") left Active LTS on 2025-10-21 and reaches end-of-life on 2027-04-30; nothing in
  the dependency tree forced the move — the EOL date did. Node 24 ("Krypton": LTS since
  2025-10-28, Maintenance from 2026-10-20, EOL 2028-04-30) was chosen over waiting for
  Node 26 (LTS from 2026-10-28, EOL 2029-04-30) because it is the line that is LTS *today*:
  a two-month wait would have bought a year of runway at the price of shipping the first
  LTS month of a new major to production. **The next EOL is a lookup, not a
  re-derivation: revisit before 2028-04-30 and target whichever line
  [nodejs/Release schedule.json](https://github.com/nodejs/Release/blob/main/schedule.json)
  then marks LTS.** Do not reason from the odd/even rule this repo grew up with — the
  Node project announced (2026-03-10) one major per year with *every* major becoming LTS
  from Node 27; Node 26 is the last line under the old model, so at that deadline the
  LTS line is expected to be Node 27 (LTS from October 2027), not 26 and not 28.
  Four surfaces name the same line and must keep moving together: `worker/Dockerfile`
  (`node:24-slim`, both stages), `engines.node` (`>=24.13.0`), every workflow's
  `setup-node` (`24`, and `worker.yml` at the `24.13` floor so the gate runs the minimum
  supported runtime), and `@types/node` (`^24.13.3`). Two rules fall out of that. (1)
  `@types/node`'s **major** moves only when the runtime major moves, in the same change:
  a typings major ahead of the runtime lets the type-checker approve APIs the container
  lacks — the concrete case that motivated the rule was `URLPattern`, which became a Node
  global in 24.0.0, so `@types/node@24` on the old Node 22 container compiled a
  `new URLPattern(...)` that threw `ReferenceError` at runtime; the same trap recurs for
  anything `@types/node@26` describes that 24 lacks. (2) The `engines` floor's **minor**
  equals `@types/node`'s minor (24.13 ↔ ^24.13) — `@types/node` 24.13 already types APIs
  absent from 24.0.x (`tls.setDefaultCACertificates`, added 24.5; `import.meta.main`), so a
  `>=24.0.0` floor would have re-opened the same gap one level down; when the typings
  minor is bumped, bump the floor and the `worker.yml` pin with it. Also dropped
  `--experimental-strip-types` from the `dev` script: type stripping is on by default from
  Node 23.6 (backported to 22.18), so on 24 the flag was a no-op. Verified: typecheck, all
  654 vitest tests and the production build pass on 24.13.1 (the floor), 24.0.2 and
  24.19.0; the image builds on `node:24-slim` (Node 24.19.0, npm 11.17.0, Debian 12) and
  reaches the fail-closed config guard at start-up; a Sentry envelope, an ALS-through-fetch
  probe, the http2 APNs flow and a postgres.js probe behave identically on 22.22 / 24.0.2 /
  24.19; zero deprecation warnings under `--throw-deprecation --pending-deprecation`. The
  GOO-338 memory probe was re-run on the new image (`worker/scripts/memprobe.mjs`, `stream`
  mode, 60 MiB payload, 3 rounds): peak RSS 210 MB at 512Mi and 212 MB at 256Mi, versus
  182–196 MB on Node 22 — ~15 MB more (V8 13.6 / undici 7), still well inside the 512Mi
  ceiling. `undici-types` moved 6.21 → 7.18 as `@types/node`'s only transitive dependency;
  the lockfile changed nothing else. Canary deploy + traffic promotion is a separate, gated
  step (`./worker/deploy.sh --canary`).

- **2026-08-19 (GOO-469):** Routine worker currency: `@sentry/node` 10.69.0 → 10.70.0
  (exact; the only worker-relevant line in its changelog is "sample errors after
  `beforeSend` while preserving session updates", #22819) and `vitest` 4.1.10 → 4.1.11
  (exact; revives the global concurrency limit for the test lifecycle and restricts
  redirect mocks to the fs allowlist — dev-only, its `rolldown` binaries move with it).
  `@types/node` deliberately stays on `^24.13` — not the `26.2.0` that `npm outdated`
  advertises — per the GOO-468 rules above: the typings major moves only with the runtime
  major, and the typings minor equals the `engines` floor minor. `typescript` also stays on
  `^5.7.3` (resolving 5.9.3): 7.0.2 is a major with its own ticket. `npm audit`: 0
  vulnerabilities before and after. Verified on real Node 24.13.1 and 24.19.0 (typecheck,
  654 tests, build) and the `node:24-slim` image imports both bumped packages and reaches
  the config guard.

### supabase-js moved to 2.117.3 in all 24 homes (2026-10-12, GOO-1080)

The GOO-793 hold above said to revisit with the next store build or an advisory, and to bump
every home in one PR. GOO-1080 did that, riding the GoodParts store build that GOO-1077 and the
GOO-1082 firebase uninstall already needed. Every home moved together:

- the exact pin and lockfile of GoodParts, goodparts-web, BecomingOne, Shanks Awareness, Simple
  Rituals and the worker;
- the `deno.json` and `deno.lock` of each of the six edge functions.

The guard's homes are now those 24, not the four listed in the hold. Dependabot still ignores the
package in every app directory, so it moves by hand, everywhere at once. Each lockfile changes
only the six `@supabase/*` packages. No advisory drove it: the upstream changes are auth
(stored session returned when another tab wins a refresh), PostgREST typing, the retry guard,
and Blob/File and multipart body handling. The transcribe upload sends an `ArrayBuffer` with an
explicit `content-type`, which 2.117.3 forwards unchanged.

### CI pins moved: Supabase CLI 2.113.0, Deno 2.9.5 (2026-08-13, GOO-407)

The version numbers quoted above were current when this decision was written and
are kept as-is — this document records the decision (exact pins, frozen
resolution), not a live version registry. Current pins live in the workflows
themselves; the bump and its reasoning (including why 2.114.0 was skipped) are
in [the changelog](../evolution/changelog.md).

## Related

- [Decision: One EC2 Worker with a Stable HTTPS Endpoint](026-aws-worker-hosting.md)

- [Project Intent](../intent/project-intent.md)
- [Decision: PGMQ Queues and the Two-Tier Failure Contract](003-queue-architecture.md)
- [Decision: LLM Provider Routing](005-llm-provider-routing.md)
- [Decision: Vector Storage](008-vector-storage.md)
- [Decision: Testing Strategy](011-testing-strategy.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
- **Historical**: its OpenRouter mentions describe the provider before GOO-415 (2026-08-10). Vercel AI Gateway is the only LLM route since GOO-864 (2026-09-30); see decision 005's amendment.
