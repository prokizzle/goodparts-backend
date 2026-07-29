# Changelog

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
