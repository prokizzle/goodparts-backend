# Decision: Per-Surface Dependencies with No Hoisting

## Context

Four of the seven surfaces are Expo apps whose `app.json` sets `runtimeVersion.policy` to
`fingerprint`. When an app's fingerprint moves, every shipped build of it stops receiving
over-the-air updates until a new store build ships. What feeds that fingerprint is therefore
a release constraint, not a build detail. A monorepo invites a workspace root with one
hoisted lockfile, which would let any surface's dependency change alter what another surface
installs.

## Decision

Every surface keeps its own `package.json` and `package-lock.json`, installs inside its own
directory, and shares nothing through `node_modules`. There is no root `package.json`, no npm
workspace and no shared lockfile. Seven lockfiles are tracked: `apps/goodparts`,
`apps/goodparts-web`, `apps/becomingone`, `apps/shanks-awareness`, `apps/simplerituals`,
`backend/worker` and `backend/firebase/functions` (decision 018).

Where two surfaces must agree, the agreement is checked or generated, not installed:

- **Pinned versions are checked.** `backend/scripts/check-supabase-js-pins.mjs` asserts that
  `@supabase/supabase-js` names one version across the worker, each edge function's
  `deno.json` and `deno.lock`, and `apps/goodparts/package.json` and its lockfile (GOO-568). The
  backend mesh owns the per-function pins. The check covers only the worker, the edge
  functions and `apps/goodparts`. BecomingOne (resolved 2.116.0), Shanks Awareness Training
  (2.108.2), Simple Rituals (2.108.2) and GoodParts Web (`^2.112.1`, resolved 2.116.0) are
  unchecked. Shanks runs BecomingOne's shared Supabase code on its own 2.108.2.
- **Contracts duplicated by necessity are compared from source.**
  `backend/scripts/expected-caller-contract.test.mjs` keeps the app header, the SQL
  `assert_expected_caller()` and the transcribe edge function on one header name and error
  code (GOO-557, GOO-678), and `backend/scripts/provider-disclosure.test.mjs` keeps the
  published provider list equal to the providers the worker and edge functions route to
  (GOO-633, GOO-654). Both run in the optional `backend-scripts.yml`.
- **Shared code is generated.** `packages/crisis-signal` has a `package.json` but no surface
  depends on it; its consumers receive generated copies (decision 005).
- **Build tooling is referenced by path.** The Expo apps load the root notice tooling as
  `../../scripts/...` from `app.json` and `fingerprint.config.cjs` (decision 006).
- **Shanks Awareness Training reaches BecomingOne through `file:` dependencies** and still
  resolves from its own lockfile. Its mesh records how that mirror is kept current.
- **Root tooling installs nothing into a surface.** The root scripts use only Node built-ins
  or resolve packages through the app they serve. The Python content pipeline in
  `tools/meditation-pipeline/` keeps its own `requirements.txt` and virtual environment, and
  `CLAUDE.md` states that "Tool dependencies stay isolated from every app lockfile".

The `deps` job in `ci.yml` counts a root `package.json`, `package-lock.json` or `.npmrc` as a
gate input, "because the app's installs resolve upward: a root package.json with
`workspaces` changes what `npm ci` does here".

## Rationale

`CLAUDE.md` records the reason: "A hoisted root lockfile would let a *worker* dependency bump
move the *app's* fingerprint", and two changelog entries (GOO-465, GOO-472) measured the
fingerprint before and after a dependency change to decide between an update and a store
build. "Keep it measurable: keep the lockfiles apart."

The measurement has since been narrowed, and the narrower version is the one to rely on.
`apps/goodparts/scripts/check-dependency-bump.mjs` and `.github/dependabot.yml` record that
`package.json` reaches the fingerprint only through its `scripts` field. Adding a
devDependency, changing an `overrides` entry and bumping a JavaScript-only dependency each
left the hash byte-identical. Dependency versions still matter indirectly: installing a
different set of autolinked native modules changes `expoAutolinkingConfig`, which is a
fingerprint input. A shared lockfile would put that installed set under the control of every
surface's changes.

## Alternatives Considered

A workspace root with one hoisted lockfile is the alternative the records name and reject
(`CLAUDE.md`, the fold commit `8c3bc146`). No other alternative is recorded.

## Outcomes

- The fold kept the GoodParts fingerprint at `1c6f497a2b43387e2705d1300e420aae96013800`, 188
  sources, before and after (`CLAUDE.md`).
- `apps/shanks-awareness/README.md` records GOO-645: refreshing the sibling dependency mirror
  left both platform fingerprints unchanged at 109 sources each.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Feature: BecomingOne Meditation](../intent/feature-becomingone.md)
- [Feature: Shanks Awareness Training](../intent/feature-shanks-awareness.md)
- [Feature: Simple Rituals](../intent/feature-simple-rituals.md)
- [Feature: Shared Backend Platform](../intent/feature-shared-backend.md)
- [Decision: Technology Stack](001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](002-one-monorepo-per-shared-backend.md)
- [Decision: History-Preserving Fold of Separate Repositories](003-history-preserving-fold.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](005-generated-cross-surface-copies.md)
- [Decision: Root-Owned Mobile Notice Tooling](006-root-mobile-notice-tooling.md)
- [Decision: Tooling Invoked Outside the npm Scripts Field](007-tooling-outside-npm-scripts.md)
- [Decision: Repository-Wide License Allowlist Gate](010-license-allowlist-gate.md)
- [Decision: Per-Surface Dependabot with SDK-Owned Packages Excluded](011-dependabot-per-surface.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](018-backend-firebase-custody.md)
- [Decision: runtimeVersion policy `fingerprint`, not `appVersion`](../../apps/goodparts/context/decisions/008-ota-runtime-version.md)
  — the GoodParts app mesh's record of the fingerprint policy
- [Decision: EAS Update, gated by a fingerprint runtime version](../../apps/simplerituals/context/decisions/025-eas-update-fingerprint-runtime.md)
  — the Simple Rituals mesh
- [Decision: Fingerprint Runtime Version with License Notices](../../apps/becomingone/context/decisions/012-fingerprint-runtime-version.md)
  — the BecomingOne mesh
- [Decision: Fingerprint Runtime Version](../../apps/shanks-awareness/context/decisions/006-fingerprint-runtime-version.md)
  — the Shanks Awareness Training mesh
- [Decision: Isolated App Lockfile](../../apps/shanks-awareness/context/decisions/005-isolated-app-lockfile.md)
  — the Shanks Awareness Training mesh's record of its own lockfile
- [Decision: Deno Edge Functions for Synchronous, User-Waiting AI](../../backend/context/decisions/010-edge-functions-for-synchronous-ai.md)
  — the backend mesh's reason for per-function pins
- [Pattern: Fingerprint Extra Source for Root-Generated Native Content](../knowledge/patterns/fingerprint-extra-source.md)
- [Decision: Shared BecomingOne Meditation Engine](../../apps/shanks-awareness/context/decisions/002-shared-becomingone-engine.md)
  — the Shanks Awareness Training mesh
- [Decision: BecomingOne Source as the Shared Engine for Shanks](../../apps/becomingone/context/decisions/018-shared-engine-for-shanks.md)
  — the BecomingOne mesh
- [Decision: Isolated Pipeline Dependencies](../../apps/shanks-awareness/context/decisions/017-isolated-pipeline-dependencies.md)
  — the Shanks Awareness Training mesh
- [Decision: Zero Data Retention Is the Guarantee, and What It Is Worth](../../backend/context/decisions/015-gateway-zero-data-retention.md)
  — the backend mesh
- [Decision: Regulated Data Classification of Journal Content](../../apps/goodparts-web/context/decisions/009-regulated-data-classification.md)
  — the GoodParts Web mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
