# Decision: Tooling Invoked Outside the npm Scripts Field

## Context

An Expo app's runtime fingerprint hashes five content sources, and one of them is the
`scripts` field of its `package.json`. `apps/goodparts/scripts/check-dependency-bump.mjs`
records the measurement: "adding a devDependency, changing an `overrides` entry, and bumping
a JS-only dependency all left the hash byte-identical; adding one npm script moved it." A
moved fingerprint cuts every shipped build off from over-the-air updates. CI gates and release
helpers that belong to the app would normally be added as npm scripts.

## Decision

Tooling that lives in an Expo app, or runs against it, is invoked directly with `node` or
`npx` and is not added to that app's `scripts` field.

Every record of the rule is about GoodParts. It is applied here to BecomingOne, Shanks
Awareness Training and Simple Rituals by inference, because all four `app.json` files set
`runtimeVersion.policy` to `fingerprint`; no record extends it to them. At HEAD:

- `ci.yml` runs `node scripts/check-dependency-bump.mjs` and
  `node scripts/check-postgrest-embeds.mjs` in `apps/goodparts`, and bundles both platforms
  with `npx expo export --platform all ...`.
- The Android release helpers are `node apps/goodparts/scripts/play-status.mjs` and
  `node apps/goodparts/scripts/play-promote.mjs`.
- The shared root scripts are run as `node scripts/<name>.mjs` from the repository root, or as
  `node ../../scripts/mobile-notices.mjs` from an app directory in `ci.yml` and
  `becomingone.yml`.

The existing entries in each app's `scripts` field stay as they are; the rule governs edits to
the field. GoodParts' field holds eight entries, including `lint:copy`. BecomingOne and Shanks
Awareness Training hold ten each, and Simple Rituals thirteen. One of Simple Rituals' entries,
`eas-build-pre-install`, is an EAS build hook, which EAS reads from that field; it runs
`npm run preflight:production`.

## Rationale

The records state the reason at each call site. `ci.yml`, above the bundle step: "package.json's
`scripts` object is a runtimeVersion fingerprint input, so adding an entry would cut every
shipped build off from OTA." `CLAUDE.md`, on the Android helpers: "adding one would move the
runtime version and cut OTA to every shipped build." `play-status.mjs` adds the trade in plain
terms: a script entry would sever OTA "in exchange for a shorter command".

## Alternatives Considered

An npm script per tool is the alternative, and the records above reject it each time. No other
alternative is recorded.

## Outcomes

Outcomes to be documented as project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](013-per-app-eas-projects.md)
- [Decision: runtimeVersion policy `fingerprint`, not `appVersion`](../../apps/goodparts/context/decisions/008-ota-runtime-version.md)
  — the GoodParts app mesh
- [CLAUDE.md](../../CLAUDE.md) — "Reading Android release state", with the commands
- [Pattern: Direct Tool Invocation Outside npm Scripts](../knowledge/patterns/direct-tool-invocation.md)
- [Decision: Fingerprint Runtime Version with License Notices](../../apps/becomingone/context/decisions/012-fingerprint-runtime-version.md)
  — the BecomingOne mesh
- [Decision: Fingerprint Runtime Version](../../apps/shanks-awareness/context/decisions/006-fingerprint-runtime-version.md)
  — the Shanks Awareness Training mesh
- [Decision: EAS Update, gated by a fingerprint runtime version](../../apps/simplerituals/context/decisions/025-eas-update-fingerprint-runtime.md)
  — the Simple Rituals mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
