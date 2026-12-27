# AGENTS.md

## Project Overview

This repository (`goodparts-backend`) contains the Supabase backend and external TypeScript worker shared by the GoodParts, BecomingOne, Simple Rituals and Roster apps, which live in sibling repositories (`goodparts`, `goodparts-web`, `becomingone`, `simplerituals`, `roster`). The database is the system of record: clients call Postgres RPCs, migrations define authorization and schema, and the worker drains PGMQ queues to run LLM-backed enrichment stages.

Main components:

- `supabase/migrations/`: ordered SQL migrations for schema, RLS, grants, RPCs, queues, and extensions.
- `supabase/tests/`: pgTAP database tests for RLS, RPC, and permission behavior.
- `worker/`: Node.js 24 TypeScript worker that polls `entry_pipeline` and `post_enrichment`.
- `worker/src/stages/`: individual pipeline stages.
- `worker/evals/`: promptfoo evals for analyze-stage model and prompt changes.
- `scripts/shared/`: contract generators and checks, migration hygiene and drift checks, operational scripts, and BecomingOne Firestore-to-Supabase seeding, with their `node:test` suites. `paths.mjs` finds sibling app checkouts (`GOODPARTS_APPS_ROOT`, else the directory holding this checkout).
- `firebase/`: the Firebase project (Firestore rules and Cloud Functions).
- `packages/`: `crisis-signal` and `test-lab-device`, the sources the sync scripts copy into the worker and the apps.
- `docs/monorepo-context/`: the cross-app Context Mesh documents from the former monorepo, including compliance runbooks.
- `context/`: Context Mesh documentation — intent, decisions, patterns, and evolution history for the existing system.

Architecture summary:

```text
client -> public.submit_entry(...) -> entries + pipeline_jobs -> pgmq.entry_pipeline
client -> public.import_entries(...) -> entry_imports + entries (source 'import') + pipeline_jobs
       -> pgmq.entry_pipeline, one message per entry, 30 s apart
worker -> ENTRY_STAGES -> enriched entry -> pgmq.post_enrichment -> POST_ENRICHMENT_STAGES
worker (journal_export import) -> part_suggestions, never parts
client -> public.confirm_part_suggestion(...) -> parts + entry_parts (decision 020)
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

`.githooks/pre-push` runs path-filtered local checks before a push; enable it with `git config core.hooksPath .githooks`. Run the commands under Testing Instructions for the paths you changed.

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
```

The LLM route is AWS Bedrock in us-east-1 with no key in the production environment: the AWS worker reads its native EC2 instance role through IMDSv2. Locally it reads `AWS_PROFILE` or `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`. Production moved from Cloud Run to AWS in the GOO-945 cutover on 2026-10-07; `worker/aws/README.md` records the sequence, releases and rollback. The Cloud Run service `goodparts-worker` is now only a temporary request-only webhook relay.

Useful local-only environment:

```bash
DB_SSL=disable
PORT=8080
```

Production or integration environments may also set `LLM_PROVIDER` (`bedrock` only), `EMBEDDING_DIMENSIONS` (`1024` only), `MODEL_CLEANUP`, `MODEL_ANALYZE`, `MODEL_EMBEDDING`, `PGMQ_VT_SECONDS`, `PGMQ_BATCH`, `IDLE_POLL_MS`, `MAX_ATTEMPTS`, `REVENUECAT_WEBHOOK_SECRET`, `ADMIN_SECRET`, `DB_POOL_MAX`, and the vendor-erasure keys `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID`, `POSTHOG_API_HOST`, `REVENUECAT_V2_SECRET_API_KEY` and `REVENUECAT_PROJECT_ID` (GOO-867, GOO-883; unset leaves those deletion_register rows pending, and a RevenueCat key without a valid project id stops the boot).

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
node --test scripts/shared/seed-becomingone-content.test.mjs
```

Analyze-stage evals:

```bash
cd worker/evals
export AWS_PROFILE=bedrock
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

- Never commit `.env`, service-role keys, AWS keys, Firebase service-account JSON, or RevenueCat/admin secrets.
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

Worker code deployment, from the repository root (see `worker/aws/README.md`):

```bash
./worker/deploy.sh --prepare  # image, role and HTTPS preparation; no consumer
./worker/deploy.sh            # migration gates, then one AWS consumer
```

Docker image:

```bash
cd worker
docker build -t goodparts-worker .
```

Runtime:

- Container entrypoint is `node dist/index.js`.
- The worker listens on `PORT`, defaulting to `8080`.
- Worker health endpoint is `/health`; the HTTPS proxy has a separate `/host-ready`.
- The GOO-945 cutover ran on 2026-10-07; production is the AWS worker at
  `https://worker.goodparts.ai`. The Cloud Run service, including its temporary webhook relay, is
  deleted (GOO-947). Never deploy the worker to Cloud Run: the image refuses to start there.
- Roll back with `./worker/deploy.sh --image 063331380238.dkr.ecr.us-east-1.amazonaws.com/goodparts-worker@sha256:<digest>`
  (a prior compatible image); a Cloud Run traffic shift no longer rolls back the worker.
  Do not roll back past GOO-620 after imported entries exist; fix forward.
  Diagnose the host through SSM Session Manager.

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
- [ ] The relevant tests pass — `supabase test db` and Squawk for migrations; `npm test` and `npm run typecheck` in `worker/`; `deno test -A` with each changed function's own `--config`, `--lock` and `--frozen` for edge functions (the commands are in `CLAUDE.md`). CI runs only the backend workflows whose paths you changed. None of them is a required check: a red one does not block the merge by itself.
- [ ] Context updated to reflect the change.
- [ ] Changelog updated.

## Troubleshooting Notes

- `worker/vitest.config.ts` injects harmless env vars so unit tests can import config without real secrets.
- If local worker DB access fails against Supabase, set `DB_SSL=disable` for local development.
- If a queue message retries repeatedly, inspect `public.pipeline_jobs` and entry status/error columns before changing archive/failure logic.
- If promptfoo evals fail after an analyze-stage prompt edit, update both the production prompt and eval prompt together.
