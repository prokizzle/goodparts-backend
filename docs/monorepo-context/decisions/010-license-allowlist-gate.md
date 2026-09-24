# Decision: Repository-Wide License Allowlist Gate

## Context

The repository is proprietary (`LICENSE`), and its four Expo apps are built for the app
stores. GoodParts, BecomingOne and Simple Rituals have App Store Connect records; Shanks
Awareness Training has its own bundle identifier but no store record yet. Only GoodParts,
BecomingOne and Shanks bundle a notice list (decision 006). A strong copyleft dependency
bundled into one of them would put the whole app under that license. Each surface resolves
its dependencies from its own lockfile (decision 004), so no single install sees every
package, and before this gate nothing checked licenses at all ("Nothing checked for one",
`scripts/check-licenses.mjs`).

`apps/simplerituals/LICENSE` is an MIT license text carried over from the standalone
repository, while the root `LICENSE` and BecomingOne's are proprietary. The records do not say
which governs Simple Rituals.

## Decision

One root script, `scripts/check-licenses.mjs`, judges every npm dependency in every surface.

- **Input.** It lists every tracked `package-lock.json` with `git ls-files` and reads the
  `license` field npm recorded for each installed package. It needs no install. Seven
  lockfiles are read today: the five apps, `backend/worker` and `backend/firebase/functions`.
  The last came back with SIM-212 (decision 018) together with the exceptions its tree needs:
  `limiter`, whose lockfile entry has no license field, and the build-time `lightningcss`.
- **Allowlist.** `ALLOWED` holds permissive SPDX identifiers whose only obligation is
  attribution: `0BSD`, `Apache-2.0`, `BlueOak-1.0.0`, `BSD-2-Clause`, `BSD-3-Clause`,
  `CC-BY-4.0`, `CC0-1.0`, `ISC`, `MIT`, `MIT-0`, `Python-2.0` and `Unlicense`.
- **Reviewed exceptions.** A package outside the allowlist passes only through an `EXCEPTIONS`
  entry that names the package, the exact license string, the lockfiles the review covers and
  the reason. The `lockfiles` field keeps a review of one surface from blessing the same
  package elsewhere: the LGPL `sharp` binaries are accepted for GoodParts Web's server only,
  never for a shipped mobile app.
- **Elections.** `LICENSE_CHOICES` records which grant the product relies on for a compound
  SPDX expression that the allowlist already accepts (GOO-641), because the notices screens
  publish that answer.
- **Stale exceptions fail.** The repository test in `scripts/check-licenses.test.mjs` asserts
  "no dependency outside the allowlist and no stale exception", so an exception whose package
  changed license or left the tree has to be removed.
- **Placement.** It is the first work step of the required `ci` job, with its tests and the
  notice generator's tests, and it carries no skip condition: it runs on every PR before
  `npm ci`, whatever the PR touched.
- **Out of scope, by statement.** CocoaPods and Gradle dependencies, Deno edge-function
  imports and container base images. The script reads npm lockfiles only, so the Python
  requirements of `tools/meditation-pipeline/` are outside it as well.

The same script's `--inventory` mode feeds the native notice tooling (decision 006).

## Rationale

`scripts/check-licenses.mjs` records the reasoning. On scope: "This reads every tracked
`package-lock.json` — there is one per surface, because dependencies are deliberately not
hoisted". On exceptions: "If that package later changes its license, the exception stops
matching and the check fails again, which is the point: the review was of that license, not
of the package forever." `ci.yml` records the placement: it "Lives in `ci` rather than its own
job so it is covered by an existing required check", and it "Reads lockfiles only, so it needs
no install and runs before `npm ci`".

## Alternatives Considered

A post-install check is the alternative the script's header names and rejects: it "would not
raise that bar, and the `ci` job installs only apps/goodparts, so it would cover one lockfile
of five" (written when five lockfiles existed; there are seven now). No other alternative is
recorded.

## Outcomes

Two records still count three store apps. The comment above "Check dependency licenses" in
`ci.yml`, written before the fold of Simple Rituals (`21589458`), says "three apps ship as
store binaries". `MOBILE_LOCKFILES` in `scripts/check-licenses.mjs`, documented as "Lockfiles
of the store-shipped Expo apps", lists GoodParts, BecomingOne and Shanks; the fold commit
(`2a9fb632`) added Simple Rituals' lockfile beside it in two exceptions rather than to it.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Open-Source Attribution and License Compliance](../intent/feature-open-source-attribution.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Root-Owned Mobile Notice Tooling](006-root-mobile-notice-tooling.md)
- [Decision: Unfiltered Required Checks with In-Job Skip Detection](008-required-checks-in-job-skip.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](018-backend-firebase-custody.md)
- [Decision: Bundle license notices in the native apps](../../apps/goodparts/context/decisions/027-bundled-license-notices.md)
  — the GoodParts app mesh's record of the notice screens
- [CLAUDE.md](../../CLAUDE.md) — "CI"

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
