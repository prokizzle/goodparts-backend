# Decision: Generated Copies for Code Shared Across Surfaces

## Context

Some facts and code must be identical in more than one surface: the admission rejection codes
the database raises, the order of the worker's entry stages, and the crisis-language
detector. Each consumer builds alone. Metro bundles the app from `apps/goodparts`, and the
worker deploys with `gcloud run deploy --source worker/` from `backend/`, whose `Dockerfile`
copies only the worker's own files. Neither build can see a file outside its directory, and
decision 004 rules out a workspace.

## Decision

Each shared fact has one authority. A root Node script writes a committed copy into every
consumer, and the same script's `--check` mode fails on any byte of difference without
writing anything.

| Authority | Generator | Committed copies |
|---|---|---|
| `backend/supabase/manifests/admit-rejection-codes.json` | `scripts/generate-app-contracts.mjs` | `apps/goodparts/src/services/admit-rejection-codes.json` |
| `backend/worker/src/entry-stage-keys.ts` | `scripts/generate-app-contracts.mjs` | `apps/goodparts/src/data/entry-stage-keys.ts` |
| `backend/supabase/manifests/account-deletion-scope.json` | `scripts/generate-app-contracts.mjs` | `apps/goodparts/src/data/account-deletion-scope.json` |
| `backend/supabase/manifests/analysis-error-codes.json` | `scripts/generate-app-contracts.mjs` | `backend/worker/src/analysis-error-codes.ts`, `apps/goodparts/src/services/analysis-error-codes.json` |
| `SYNTHESIS_CADENCE.eligibility` in `backend/worker/src/stages/insight-gate.ts` | `scripts/generate-app-contracts.mjs` | `apps/goodparts/src/data/insight-eligibility.ts` |
| `packages/crisis-signal/index.ts` | `scripts/sync-crisis-signal.mjs` | `apps/goodparts/src/services/crisisSignal.ts`, `backend/worker/src/crisisSignal.ts` |
| `packages/test-lab-device/index.ts` | `scripts/sync-test-lab-device.mjs` | `apps/goodparts/src/services/testLabDevice.ts`, `apps/simplerituals/src/observability/testLabDevice.ts` |

The entry-stage, insights-eligibility and crisis-signal copies open with a header naming their
generator (the eligibility copy also names its source constant); the
admission manifest copy carries no header, because it is the authority's bytes unchanged.
The analysis error codes (GOO-1039) go to the worker as a TypeScript module with a header,
because the worker image copies only `src/`, and to the app as the manifest's bytes unchanged;
`backend/scripts/analysis-error-codes.test.mjs`, run by the required `ci` job, also holds the
SQL sweeps' code and copy pairs to the manifest.
`packages/crisis-signal/package.json` declares a private `@goodparts/crisis-signal` package,
but no surface lists it as a dependency: the package directory is only the authority's home.

The checks run in CI on every relevant change:

- `ci.yml` runs `node --test scripts/generate-app-contracts.test.mjs` on every PR with no
  change guard, before the app install, so a backend-only PR still runs it. The detect step's
  `$authority` pattern also forces a full run when a PR touches only an authority.
- `ci.yml` runs `node --test scripts/sync-test-lab-device.test.mjs` (GOO-1112) on every PR next to
  the contracts gate, and its `$authority` pattern names the authority, the generator and the
  Simple Rituals copy, which sits under an ignored app. `simplerituals.yml` runs
  `node scripts/sync-test-lab-device.mjs --check` and lists the authority, the generator and the
  GoodParts copy in its path filters. Both copies open with a header naming the generator.
- `ci.yml` runs `node scripts/sync-crisis-signal.mjs --check` in the app job, and
  `backend-worker.yml` and `backend-worker-integration.yml` run it for the worker. Both
  worker workflows list `packages/crisis-signal/**` and the sync script in their path filters.

## Rationale

The GoodParts app mesh records the reasoning for the contracts: "Generated files keep Metro
and the worker Docker build self-contained. No workspace, shared lockfile, native dependency,
or package script is needed." `CLAUDE.md` repeats it: "Generated copies keep both builds
self-contained without a shared package or root lockfile." The crisis signal follows the same
shape. Its PR (#521) includes a commit titled "make crisis package deployable".

## Alternatives Considered

- **Hand-kept duplicates.** This was the state at the fold. The fold commit reports that the
  manifest copy "has already drifted, citing a migration filename that does not exist".
- **Direct imports across surfaces.** The app mesh rejects them because they "would widen
  their build contexts for two small data contracts".
- **A shared package installed by each surface.** The fold commit named `packages/` as "the
  intended home" and `README.md` still describes it as reserved for shared modules. The
  package that exists today is consumed by generation, not installation.

## Outcomes

- A PR touching only an authority used to skip the contract gate's Node setup; review on #484
  caught it, and the `$authority` pattern in `ci.yml` exists for that case.
- The crisis signal's worker half shipped in #521 (`83a27be7`, 2026-09-22). Decision 016
  records the behaviour.
- GOO-1007 (2026-10-08) added the insights cold-start bar: the GoodParts Insights tab shows
  progress toward the worker's `isEligible`, so `generate-app-contracts.mjs` writes
  `SYNTHESIS_CADENCE.eligibility` into `apps/goodparts/src/data/insight-eligibility.ts`, and
  `--check` fails when either side moves alone. The authority is one constant inside a source
  file, not a whole file, so the generator imports it. `ci.yml`'s `$authority` pattern admits
  `backend/worker/src/stages/insight-gate.ts`, and `workflow-detect-coverage.test.mjs` pins it as a
  known input of `ci` and the generated copy as one of `goodparts-web.yml` (its help-article test
  reads the copy).

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Feature: Shared Backend Platform](../intent/feature-shared-backend.md)
- [Feature: Crisis Language Safeguard](../intent/feature-crisis-safeguard.md)
- [Decision: One Monorepo per Shared Backend](002-one-monorepo-per-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Unfiltered Required Checks with In-Job Skip Detection](008-required-checks-in-job-skip.md)
- [Decision: One Crisis Signal for the App and the Worker](016-shared-crisis-signal.md)
- [Decision: Generate the mobile backend contracts](../../apps/goodparts/context/decisions/022-generated-backend-contracts.md)
  — the GoodParts app mesh's record of the two contracts
- [CLAUDE.md](../../CLAUDE.md) — "Cross-surface contracts", with the commands
- [Pattern: Generated Copy with a Check Mode](../knowledge/patterns/generated-copy-with-check.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
