# Decision: Technology Stack

## Context

The repository holds seven installable surfaces and the backend's database, edge functions and
scripts. Each surface picked its framework before the fold and keeps it. What the root adds
is the shared toolchain: how dependencies are installed, which Node version runs where, where
CI runs, and how each surface is built and deployed. This decision records the whole stack
at the monorepo level. Each surface's own `001` carries its detail.

## Decision

Per surface, as pinned at HEAD:

| Surface | Framework and language | Tests | Node in CI |
|---|---|---|---|
| `apps/goodparts` | Expo SDK `~57.0.24`, React Native `0.86.2`, React `19.2.3`, TypeScript `~6.0.3` | Jest `^29.7.0` (`jest-expo`) | `22.23.2` |
| `apps/goodparts-web` | Next.js `^16.3.5`, React `^19.3.0`, TypeScript `^7.0.2`; `engines.node` `>=22` | `node --test` | `22.23.2` |
| `apps/becomingone` | Expo SDK `~56.0.11`, React Native `0.85.3`, React `19.2.3`, TypeScript `~6.0.3` | Jest `^29.7.0` | `22` |
| `apps/shanks-awareness` | Expo SDK `~56.0.11`, React Native `0.85.3`, TypeScript `~6.0.3`; BecomingOne through `file:` dependencies | Jest `^29.7.0` | `22` |
| `apps/simplerituals` | Expo SDK `~57.0.11`, React Native `0.86.2`, TypeScript `~6.0.3`; `engines.node` `>=22.13.0` | Vitest `^4.1.8` | `22` |
| `backend/worker` | Node `engines` `>=24.13.0`, TypeScript `^7.0.2`, Docker `node:24-slim` image on Cloud Run | Vitest `^5.0.1` | `24.13` |
| `backend/supabase` | PostgreSQL 17 (`major_version = 17` in `config.toml`), Deno `v2.9.5` in the edge-function workflow, Supabase CLI `2.113.0` in the drift check | pgTAP, `deno test` | `24` for the backend scripts |
| `backend/firebase/functions` | `firebase-functions` `^7.2.5`, `firebase-admin` `^14.5.0`, TypeScript `^6.0.3`; `engines.node` `22`; firebase-tools `15.30.2` through `npx` | Vitest `^4.1.2`; `@firebase/rules-unit-testing` against the Firestore emulator | `22` |

Shared toolchain:

- **npm, one lockfile per surface.** Every surface installs from its own `package-lock.json`.
  There is no root `package.json` and no workspace (see decision 004).
- **Node locally through mise.** `mise.toml` at the root pins `node = "22"`. The worker needs
  Node `>=24.13.0`, so work in `backend/worker` switches versions (`README.md`).
- **GitHub Actions on a self-hosted Linux pool.** Thirteen workflows under `.github/workflows/`,
  every job on `runs-on: [self-hosted, linux]` (see decision 009). Workflow files are linted by
  actionlint `1.7.12`, downloaded and checksum-verified in `lint-workflows.yml`.
- **EAS for the Expo apps.** Each Expo app has its own `eas.json`, and all four `app.json` files
  set `runtimeVersion.policy` to `fingerprint` (see decision 013).
- **Root scripts are mostly Node ES modules.** `scripts/*.mjs` run with `node` from the
  repository root; the one exception is `scripts/withMobileNotices.cjs`, a CommonJS Expo
  config plugin. The license, notice and contract scripts have `node --test` suites that
  `ci.yml` runs; `sync-crisis-signal.mjs` and `check-ios-notices.mjs` have none.
  `scripts/generate-app-contracts.mjs` imports the worker's `.ts` file directly and states
  "Node 22.18+".
- **Deploy targets.** The worker deploys to Cloud Run with `backend/worker/deploy.sh`,
  GoodParts Web documents Vercel, and the Expo apps ship through EAS builds and updates.
  Simple Rituals' Apple-revoke function and the `goodparts-prod` Firestore rules deploy by
  hand from `backend/firebase/`, with the scoped commands in its `README.md` (decision 018).
- **Prose and content tooling.** Vale lints the GoodParts app's user-facing copy (decision
  014). `tools/meditation-pipeline/` is Python with its own `requirements.txt` and virtual
  environment; the Shanks Awareness Training mesh records it.
- **Agent tooling.** Skills live in `.agents/skills/` and reach Claude through
  `.claude/skills/` symlinks, and `.claude/settings.json` pins the shared plugin set
  (decision 015).

## Rationale

Rationale not documented in existing codebase, inferred from implementation.

Each surface kept the stack it had before the fold, and the fold changed file locations
rather than toolchains; the fold commit reports the app tree "moves wholesale" with 517 pure
renames. Two version choices are recorded. `ci.yml` pins Node to `22.23.2` rather than `22`
because "the bundled npm decides how peer conflicts resolve", so a floating version could turn
a correctly red dependency PR green without a commit. `backend-worker.yml` pins `24.13` to
match the worker's `engines` floor "so CI fails on syntax the minimum supported runtime can't
execute". The meditation apps, Simple Rituals and the Firebase functions still float on
`"22"`.

## Alternatives Considered

Alternatives not documented in existing codebase.

## Outcomes

- **2026-10-04 (GOO-945):** The backend now has an AWS EC2 deployment path, preserving the
  migration gate and requiring the old Cloud Run consumers to stop before AWS activation.
  [Backend decision 026](../../backend/context/decisions/026-aws-worker-hosting.md) records
  the host choice. Production cutover and measured billing savings remain pending.

## Related

- [Backend Decision: One EC2 Worker with a Stable HTTPS Endpoint](../../backend/context/decisions/026-aws-worker-hosting.md)

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Feature: GoodParts Web and ChatGPT Connector](../intent/feature-goodparts-web.md)
- [Feature: BecomingOne Meditation](../intent/feature-becomingone.md)
- [Feature: Shanks Awareness Training](../intent/feature-shanks-awareness.md)
- [Feature: Simple Rituals](../intent/feature-simple-rituals.md)
- [Feature: Shared Backend Platform](../intent/feature-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Self-Hosted Linux Runner Pool](009-self-hosted-runner-pool.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](013-per-app-eas-projects.md)
- [Decision: Vale Lint for User-Facing Copy](014-user-facing-copy-lint.md)
- [Decision: Shared Agent Tooling Layout](015-agent-tooling-layout.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](018-backend-firebase-custody.md)
- [Decision: Tech Stack: Expo SDK 57 / React Native 0.86 / TypeScript](../../apps/goodparts/context/decisions/001-tech-stack.md)
  — the GoodParts app mesh
- [Decision: Technology Stack](../../apps/goodparts-web/context/decisions/001-tech-stack.md)
  — the GoodParts Web mesh
- [Decision: Technology Stack](../../apps/becomingone/context/decisions/001-tech-stack.md) —
  the BecomingOne mesh
- [Decision: Technology Stack](../../apps/shanks-awareness/context/decisions/001-tech-stack.md)
  — the Shanks Awareness Training mesh
- [Decision: Expo SDK 57 / React Native / TypeScript stack with generated native projects](../../apps/simplerituals/context/decisions/001-expo-react-native-typescript-stack.md)
  — the Simple Rituals mesh
- [Decision: Technology Stack](../../backend/context/decisions/001-tech-stack.md) — the
  backend mesh
- [Decision: Isolated Pipeline Dependencies](../../apps/shanks-awareness/context/decisions/017-isolated-pipeline-dependencies.md)
  — the Shanks Awareness Training mesh's record of the Python content pipeline

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
