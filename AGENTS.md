# AGENTS.md

## Project Overview

This repository contains the Supabase backend and external TypeScript worker for Feeling Mindful / GoodParts. The database is the system of record: clients call Postgres RPCs, migrations define authorization and schema, and the worker drains PGMQ queues to run LLM-backed enrichment stages.

Main components:

- `supabase/migrations/`: ordered SQL migrations for schema, RLS, grants, RPCs, queues, and extensions.
- `supabase/tests/`: pgTAP database tests for RLS, RPC, and permission behavior.
- `worker/`: Node.js 22 TypeScript worker that polls `entry_pipeline` and `post_enrichment`.
- `worker/src/stages/`: individual pipeline stages.
- `worker/evals/`: promptfoo evals for analyze-stage model and prompt changes.
- `scripts/`: one-off and migration support scripts, currently BecomingOne Firestore-to-Supabase seeding.
- `context/`: Context Mesh documentation — intent, decisions, patterns, and evolution history for the existing system.

Architecture summary:

```text
client -> public.submit_entry(...) -> entries + pipeline_jobs -> pgmq.entry_pipeline
worker -> ENTRY_STAGES -> enriched entry -> pgmq.post_enrichment -> POST_ENRICHMENT_STAGES
```

The worker also serves `GET /health`, `POST /webhooks/revenuecat`, `POST /webhooks/transcription` (AssemblyAI completion callback), and `POST /admin/backfill-part-summaries`.

## Context Files to Load

Load the relevant Context Mesh files before starting work — they carry the intent and the technical decisions behind the code, which the code itself does not state.

The `@` prefix below is an agent-tooling reference convention (the form Claude Code and similar agents use to pull a file into context), not part of the path. On disk these live under `context/` at the repository root — `@context/intent/project-intent.md` is `context/intent/project-intent.md`.

- `@context/.context-mesh-framework.md` — framework rules and file-type separation (read first, once)
- `@context/intent/project-intent.md` — always
- `@context/intent/feature-*.md` — the feature you are touching
- `@context/decisions/*.md` — the decisions that feature links to
- `@context/knowledge/patterns/*.md` — the patterns to follow
- `@context/knowledge/anti-patterns/*.md` — the failure modes this codebase has already paid for

`AGENTS.md` (this file) and `CLAUDE.md` cover commands and invariants; `context/` covers why the system is shaped the way it is.

## Setup Commands

Enable the pre-push hook (once per clone — cloning does not carry `core.hooksPath`):

```bash
git config core.hooksPath .githooks
```

**Set this only on a branch that actually contains `.githooks/`** — i.e. once this has landed on `master`. `core.hooksPath` is repository-wide configuration, but `.githooks/` is branch *content*. Point it at a directory that does not exist on your checked-out branch and git runs **no hooks at all** — not the repo's, and not the global ones in `~/.codex/git-hooks` that this setting overrides. It fails silently, which is the worst way for a verification tool to fail. If you ever check out a branch predating this directory, `git config --unset core.hooksPath` restores the global hooks.

It runs only the checks the changed paths warrant, chains the global ECC hook so nothing is lost, and skips the pgTAP suite with a warning when Docker or the local stack is unavailable rather than blocking the push. Bypass with `SKIP_PREPUSH=1 git push`.

Install worker dependencies:

```bash
cd worker
npm install
```

Start and reset local Supabase:

```bash
supabase start
supabase db reset
```

Run the worker in watch mode:

```bash
cd worker
npm run dev
```

Required worker environment:

```bash
DATABASE_URL=postgres://...
AI_GATEWAY_API_KEY=...
```

Useful local-only environment:

```bash
DB_SSL=disable
PORT=8080
```

Production or integration environments may also set `AI_GATEWAY_BASE_URL`, `MODEL_CLEANUP`, `MODEL_ANALYZE`, `MODEL_EMBEDDING`, `PGMQ_VT_SECONDS`, `PGMQ_BATCH`, `IDLE_POLL_MS`, `MAX_ATTEMPTS`, `REVENUECAT_WEBHOOK_SECRET`, `ADMIN_SECRET`, and `DB_POOL_MAX`.

## Development Workflow

Database changes:

- Add schema or policy changes as a new ordered migration in `supabase/migrations/`.
- Treat migrations as the source of truth. Do not patch generated local database state manually.
- Add or update pgTAP tests in `supabase/tests/` for authorization, grants, RPC behavior, queue behavior, and cross-user isolation.
- Run `supabase db reset` after migration changes when validating locally.

Worker changes:

- Work from `worker/`.
- Use TypeScript ESM with explicit `.ts` extensions in local imports.
- Run `npm run typecheck` before considering TypeScript changes complete.
- Run `npm test` for Vitest coverage.
- Build with `npm run build`; output goes to `worker/dist/`.

Prompt or model changes:

- Keep production prompt logic in `worker/src/stages/` synchronized with `worker/evals/` when the eval README says the files cannot share a module.
- Do not add real user journal data to tests or promptfoo fixtures. Use synthetic entries only.

## Testing Instructions

Database tests:

```bash
supabase test db
```

Migration lint for changed SQL files:

```bash
npx --yes squawk-cli --config .squawk.toml supabase/migrations/<migration>.sql
```

Worker unit tests:

```bash
cd worker
npm test
```

Run one Vitest test by name:

```bash
cd worker
npx vitest run -t "<test name>"
```

Type checks:

```bash
cd worker
npm run typecheck
```

Build check:

```bash
cd worker
npm run build
```

Seed script tests:

```bash
node --test scripts/seed-becomingone-content.test.mjs
```

Analyze-stage evals:

```bash
cd worker/evals
export AI_GATEWAY_API_KEY=...
npx promptfoo@latest eval
npx promptfoo@latest view
```

Use the smallest relevant test set while iterating, then run the broader affected suite before finalizing. For schema or RLS changes, `supabase test db` and Squawk on the changed migration files are required. For worker stage, pipeline, webhook, LLM, or observability changes, `npm test` and `npm run typecheck` are required.

## Code Style

TypeScript:

- Strict TypeScript is enabled. Preserve `strict` and `noUncheckedIndexedAccess` assumptions.
- Use ESM imports and include `.ts` extensions for relative imports.
- Keep configuration fail-fast in `worker/src/config.ts` for required env vars.
- Prefer small stage modules that implement the shared `Stage` shape from `worker/src/stages/types.ts`.
- Keep queue processing idempotent: stale redeliveries, repeated webhooks, and retried jobs must be safe.
- Treat `ENTRY_STAGES` as user-visible and terminal on failure; treat `POST_ENRICHMENT_STAGES` as best-effort and non-fatal.

SQL:

- Put RLS, grants, column locks, and RPC privileges in migrations.
- Keep server-managed fields protected from `authenticated` clients with explicit column grants/revokes.
- Use owner-based RLS for per-user data and server-only tables for billing, quotas, queue metadata, and observability as appropriate.
- Prefer idempotent operations for webhooks, seeds, backfills, and queue enqueue/claim behavior.
- Add indexes with the query path in mind, especially for user-scoped reads and vector searches.

Scripts:

- Keep one-off scripts importable for tests. Avoid running side effects on import.
- Require service-role credentials only for live operations that bypass RLS.

## Security Considerations

- Never commit `.env`, service-role keys, OpenRouter keys, Firebase service-account JSON, or RevenueCat/admin secrets.
- `DATABASE_URL` in production should use the Supabase pooler URL. The worker uses `prepare: false` to support transaction pooling.
- Client access must go through RLS, grants, and RPCs. Do not grant broad table access to `anon` or `authenticated`.
- Subscription and trial fields on `profiles` are server-managed. Clients must not be able to self-grant paid status or reset trial counters.
- RevenueCat webhook handling should acknowledge permanent bad input and return 5xx only for transient errors worth retrying.

## Build and Deployment

Worker build:

```bash
cd worker
npm run build
```

Worker code deployment, from the repository root:

```bash
./worker/deploy.sh             # migrations first, then production traffic
./worker/deploy.sh --canary    # same gates, tagged revision with no traffic
```

Docker image:

```bash
cd worker
docker build -t goodparts-worker .
```

Runtime:

- Container entrypoint is `node dist/index.js`.
- The worker listens on `PORT`, defaulting to `8080`.
- Cloud Run-compatible health endpoint is `/health`.

## File Map

- `worker/src/index.ts`: HTTP server, RevenueCat webhook, admin backfill, shutdown handling.
- `worker/src/worker.ts`: queue polling and poison-message behavior.
- `worker/src/pipeline.ts`: entry and post-enrichment stage orchestration.
- `worker/src/db.ts`: Postgres, PGMQ, entry/job/profile data access.
- `worker/src/config.ts`: environment-derived worker configuration.
- `worker/src/revenuecat.ts`: webhook authorization, parsing, and subscription event mapping.
- `worker/src/observability.ts`: LLM usage/cost logging context.
- `supabase/migrations/20260621000001_init_schema.sql`: base schema, extensions, RLS, queues.
- `supabase/migrations/20260627000001_prompt_loop.sql`: prompt loop and prompt-aware `submit_entry`.
- `worker/evals/README.md`: analyze-stage eval guidance.

## Pull Request Guidelines

Before handing off a change:

- Run the relevant checks listed above and report any command that could not be run.
- Add or update tests for behavior changes.
- Keep README and AGENTS.md in sync when commands, setup, or architecture changes.
- Keep changes scoped to the requested behavior; avoid unrelated refactors.
- Do not revert unrelated user changes in the working tree.

## AI Agent Rules

### Always

- Load the relevant context files (above) before implementing.
- Follow the decisions in `@context/decisions/`. If a decision is wrong, supersede it with a new decision file — do not silently contradict it in code.
- Use the patterns in `@context/knowledge/patterns/`, especially the idempotency and fail-closed ones. This codebase's redelivery and webhook handling are load-bearing, not stylistic.
- Update context after changes.

### Never

- Ignore a documented decision without superseding it.
- Reintroduce anything in `@context/knowledge/anti-patterns/`. Each of those documents a real data-loss path, not a style preference.
- Leave context stale after a behavior change.

### After Any Change

- Update the feature intent if user-visible behavior changed.
- Add an entry to the relevant decision's Outcomes section if the implementation diverged from what was decided.
- Update `@context/evolution/changelog.md`.
- Add a new decision file if you made a technical choice that has a real alternative and a cost to reversing.

## Definition of Done

Before considering an implementation complete:

- [ ] A decision file exists for any new technical choice, written before the implementation.
- [ ] Code follows the documented patterns.
- [ ] Existing decisions are respected, or explicitly superseded.
- [ ] The relevant tests pass — `supabase test db` and Squawk for migrations; `npm test` and `npm run typecheck` in `worker/`; `deno test -A supabase/functions/` for edge functions. CI runs all four, but path filters mean only the workflows matching your changed paths will fire.
- [ ] Context updated to reflect the change.
- [ ] Changelog updated.

## Troubleshooting Notes

- `worker/vitest.config.ts` injects harmless env vars so unit tests can import config without real secrets.
- If local worker DB access fails against Supabase, set `DB_SSL=disable` for local development.
- If a queue message retries repeatedly, inspect `public.pipeline_jobs` and entry status/error columns before changing archive/failure logic.
- If promptfoo evals fail after an analyze-stage prompt edit, update both the production prompt and eval prompt together.
