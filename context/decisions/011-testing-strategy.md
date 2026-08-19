# Decision: Layered Testing: pgTAP, Vitest, Deno, promptfoo

## Context

The system spans four runtimes that cannot test each other. Authorization, grants, and RPC
transactional semantics live in Postgres and are invisible to TypeScript's type system — a
type-checked worker cannot tell you whether `authenticated` can update a billing column.
Worker pipeline logic is Node 24 TypeScript (moved from 22 in GOO-468). The two edge functions are Deno modules. And
the LLM prompts themselves have a quality dimension no unit test can assert: whether a
generated question is anchored to something the reader can see, or whether an analysis is
warm rather than clinical.

The repo therefore carries four separate test suites, each owning one layer, plus a CI
configuration that covers only part of them.

## Decision

Four suites, one per layer:

- **pgTAP** (`supabase/tests/*.sql`, 17 files, run with `supabase test db`) — RLS, column
  privileges, security-definer RPC behavior, queue semantics, and cross-user isolation.
- **Vitest** (`worker/src/__tests__/*.test.ts`, 21 files, run with `npm test` from
  `worker/`) — worker stage parsing, pipeline sequencing, webhook handlers, config, and
  observability.
- **Deno tests** (`supabase/functions/*/index.test.ts`) — edge-function handlers, exercised
  by importing the pure helpers and the handler directly from `handler.ts`.
- **promptfoo** (`worker/evals/`) — offline prompt and model evaluation, run manually with
  `npx promptfoo@latest eval`.

CI runs four path-filtered workflows, one per layer:

- `.github/workflows/pgtap.yml` — Supabase CLI pinned to `2.109.0`, `ubuntu-latest`.
- `.github/workflows/migration-lint.yml` — `squawk-cli@2.57.0`, self-hosted runner, changed
  migration files only.
- `.github/workflows/worker.yml` — Node 24 (pinned to the `24.13` floor; moved from 22 in GOO-468), `npm ci`, typecheck, Vitest, build; self-hosted.
- `.github/workflows/edge-functions.yml` — Deno `v2.9.4`, `deno check`, `deno lint`,
  `deno test -A`; self-hosted.

Only `pgtap.yml` uses `ubuntu-latest`, because `supabase db start` needs Docker.

## Rationale

**Why pgTAP owns the database layer.** Stated in the workflow header:

```yaml
# Runs the pgTAP SQL tests (supabase/tests/*.sql) against a local Postgres with
# the migrations applied. These cover the security-definer RPCs (rename/delete/
# merge_parts, resolve_prompt, submit_entry) — auth gating, owner isolation, and
# transactional semantics that squawk/migration-lint can't see. Kept separate
# from migration-lint so a lint-only change doesn't spin up Docker.
```

The suite asserts things that only exist at runtime in Postgres. `supabase/tests/rls_test.sql`
opens with its scope:

```sql
-- RLS + column-privilege guarantees (pgTAP). Run with: supabase test db
-- Mirrors the Firestore-rules test intent: per-user isolation, server-only
-- billing fields, server-only tables, insights read + is_read-only.
```

The reconcile test similarly pins behavior no type checker could see — that the sweep leaves an entry alone
when the worker has not yet submitted it, and that client roles cannot call the function at
all.

**Why the two CI workflows are split.** The comment above says it: keeping pgTAP separate
from migration-lint means a lint-only change does not spin up Docker. `pgtap.yml` needs
`ubuntu-latest` specifically — `# ubuntu-latest guarantees Docker, which \`supabase db start\`
needs.`

**Why the CI tool versions are pinned.** From `pgtap.yml`:

```yaml
      - name: Setup Supabase CLI
        # Pinned for reproducible CI (bump intentionally), like migration-lint
        # pins squawk-cli. Matches the version the suite was validated against.
        uses: supabase/setup-cli@v1
        with:
          version: 2.109.0
```

`migration-lint.yml` does the same with `npm install --global squawk-cli@2.57.0`. Both are
tools whose *output* is the gate: a CLI bump that changes lint rules or local-stack behavior
would turn a green branch red without any source change, so the version is treated as part of
the test definition and bumped deliberately.

**Each layer is gated by the workflow that can actually see it.** A suite that runs only when
someone remembers to run it is not a gate, and for most of this repository's history the 21
Vitest files and the Deno edge-function tests were in exactly that position — see Outcomes
below. The four workflows now map one-to-one onto the four suites, so a change to `worker/`
runs Vitest and a change to `supabase/functions/` runs the Deno tests, without either
spinning up the Postgres stack the SQL workflows need.

Path filtering is what makes four workflows cheaper than one: a migration-only change never
installs npm dependencies, and a worker-only change never starts Docker. The cost is that
"CI is green" means only that the workflows matching the changed paths are green — which is
why `AGENTS.md` still names the local commands per change type rather than deferring
entirely to CI.

**Two pgTAP operational facts worth knowing**, both recorded in `CLAUDE.md`:

> `supabase test db` has no per-file filter — it runs every `supabase/tests/*.sql` in one
> pass (they're small; this is fine). The pgTAP extension is installed by the test runner,
> not by any migration, so a file run manually against the local DB fails on `plan()` unless
> you `create extension pgtap` first.

**Why Vitest needs an env fixture.** `worker/vitest.config.ts` injects environment values
because the fail-closed config module (see
[Decision: Fail-Closed Configuration](007-fail-closed-configuration.md)) refuses to import
without them — and two of those values are pinned *empty* on purpose:

```ts
      // Pinned EMPTY on purpose. storage.test.ts asserts the unconfigured-worker
      // contract (getClient throws a named error rather than letting supabase-js throw
      // synchronously at import). `test.env` only supplies defaults, so without these a
      // developer or CI runner that happens to export real Supabase credentials would
      // make storage.ts look configured and those tests would silently stop asserting
      // what they claim to.
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
```

**Why edge functions are testable at all.** Each `index.ts` is two lines of server startup;
everything else lives in `handler.ts`:

```ts
// Deployed entrypoint. All logic (and its pure, unit-tested helpers) lives in
// handler.ts so the test module can import them without starting a server.
```

**Why promptfoo is a separate, offline layer.** From `worker/evals/README.md`:

> Offline comparison of candidate models for the `analyze` stage — quality **and**
> cost/tokens — so a model swap (e.g. DeepSeek V4 Pro vs Sonnet 4.6) is a measured
> decision, not a vibe. Runs locally via [promptfoo](https://promptfoo.dev); no
> journal data leaves your machine and nothing here is wired into the deployed
> worker.

The second config (`suggest-prompts.eval.yaml`) exists to pin a specific regression, and its
README explains why the check lives in the eval harness rather than in the worker: a broader
mechanical rule would flag known-good production output, and "silently dropping good prompts
in production would be worse than the bug." The eval README also declines to assert word
count for the same reason — "A hard assert would fail exactly the output this eval exists to
protect, so brevity is left to the rubric."

**Synthetic fixtures only.** Both the eval README ("Entries are **synthetic on purpose** —
never paste real user transcripts here.") and `AGENTS.md` ("Do not add real user journal data
to tests or promptfoo fixtures. Use synthetic entries only.") state the rule. It applies to
every suite, not just the evals.

## Alternatives Considered

- **Testing RLS from the worker's TypeScript tests.** Rejected implicitly by the pgTAP
  workflow's own justification — these are "transactional semantics that squawk/migration-lint
  can't see," and the suite runs against a real Postgres with migrations applied rather than
  against a mock.
- **Running the prompt-anchoring check in the worker instead of the eval harness.**
  Explicitly rejected in `worker/evals/README.md`: a broader demonstrative+generic-noun regex
  produced false positives against the app's own good history, "That is also why the check
  lives here and **not** in the worker."
- **Asserting a hard word count on generated prompts.** Explicitly rejected in the same file,
  with measured counterexamples (13 and 15 words) from output considered good.

Beyond those, alternatives not documented in the existing codebase.

## Outcomes

**2026-07-28 — the CI gap this decision originally recorded has been closed.** When this
tree was first written, CI ran only `migration-lint.yml` and `pgtap.yml`, both path-filtered
to `supabase/**`. Neither the 21 Vitest files nor the Deno edge-function tests ran on a pull
request; `README.md`, `CLAUDE.md`, and `AGENTS.md` all documented that plainly and leaned on
a convention that contributors run them locally.

`worker.yml` and `edge-functions.yml` were added to close it. Two notes for whoever revisits
this:

- **`deno fmt --check` is deliberately excluded** from `edge-functions.yml`. The edge
  functions use single quotes throughout and `deno fmt` rewrites them to double, so gating on
  it would fail all six files and force a reformat unrelated to any behavior change. `deno
  check` and `deno lint` were both already clean and are gated.
- **The suites were verified green before being gated**, not after: 281 Vitest tests across
  21 files, 34 Deno tests across 2 files, plus a clean `tsc --noEmit` and a successful build.

**2026-08-10 — GOO-410: Vitest 2 → 4.1.10.** Worker pin moved from `^2.1.8` (resolved
2.1.9, GHSA-5xrq-8626-4rwp) to exact `4.1.10`. The suite needed no API migration: configs
already used `test.env` / `include` / `exclude` / `fileParallelism`, and tests import
`describe`/`it`/`expect`/`vi` from `"vitest"` directly. Resolved graph after upgrade:
Vite `8.2.1`, PostCSS `8.5.26`, nanoid `3.3.18`. `npm audit` reports 0 vulnerabilities.
Production image stays clean because `worker/Dockerfile` runs `npm ci --omit=dev` in the
runtime stage; a local `npm ci --omit=dev` confirms vitest/vite/postcss/nanoid are absent.
Configs and scripts (`vitest run`, integration config) needed no obsolete-option rewrites.

### Required status checks on `master` (2026-08-19, GOO-478)

"Four workflows, one per layer" only gates merges if all four are **required** in branch
protection. Until today only `pgTAP`, `Squawk`, `Typecheck, test, build` (worker.yml) and
`SQL integration` were; `Unit tests, migration hygiene` (scripts.yml — which carries the
GOO-347 migration-hygiene guard and the GOO-471 supabase-js pin guard) and `Check, lint, test`
(edge-functions.yml — the only typecheck/tests for the Deno functions) were red-but-mergeable
under auto-merge. Both are now required.

The precondition: a required check must **always report** on a PR, and GitHub never reports
a check whose workflow a path filter skipped. `scripts.yml` already had an unfiltered PR
trigger; `edge-functions.yml` did not (contrary to what the ticket assumed), so it gained the
same unfiltered-trigger-plus-detect-step shape as `worker.yml`, skipping the Deno work (and
reporting success) on PRs that do not touch `supabase/functions/**`. If any required workflow
ever becomes path-filtered on `pull_request` again, add a no-op success job for the
filtered-out case or auto-merge wedges on every unrelated PR.

Required contexts as of 2026-08-19: `pgTAP`, `Squawk`, `Typecheck, test, build`,
`SQL integration`, `Unit tests, migration hygiene`, `Check, lint, test`.

### CI pins moved: Supabase CLI 2.113.0, Deno 2.9.5 (2026-08-13, GOO-407)

The version numbers quoted above were current when this decision was written and
are kept as-is — this document records the decision (exact pins, frozen
resolution), not a live version registry. Current pins live in the workflows
themselves; the bump and its reasoning (including why 2.114.0 was skipped) are
in [the changelog](../evolution/changelog.md).

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Entry Analysis](../intent/feature-entry-analysis.md)
- [Feature: Guided Prompts](../intent/feature-guided-prompts.md)
- [Decision: Technology Stack](001-tech-stack.md)
- [Decision: Edge Functions for Synchronous AI](010-edge-functions-for-synchronous-ai.md)
- [Pattern: pgTAP Test](../knowledge/patterns/pgtap-test.md)
- [Pattern: Edge Function Handler Split](../knowledge/patterns/edge-function-handler-split.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
