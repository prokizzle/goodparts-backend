# Decision: Root-Owned Mobile Notice Tooling

## Context

The GoodParts app mesh records the decision to bundle open-source license notices in the
native apps (GOO-578): native license screens in GoodParts, BecomingOne and Shanks Awareness
Training, fed by the repository's own npm collector, generated from each app's own installed
lockfile, failing prebuild on missing attribution, and included in each app's fingerprint.
That decision names three apps. The tooling that carries it out has to serve all three
without a workspace (decision 004).

## Decision

One copy of the notice tooling lives in the root `scripts/` directory, and each app refers to
it by relative path.

- **Inventory and text.** `scripts/check-licenses.mjs --inventory` lists what each lockfile
  installs. `scripts/generate-notices.mjs` harvests license text and Apache `NOTICE` files from
  `node_modules`. Three checked-in data files fill the gaps: `scripts/licence-text-sweep.json`,
  `scripts/apache-notice-sweep.json` and `scripts/mobile-license-sources.json`, the last also
  holding reviewed font licenses keyed by file hash.
- **Per-app collection.** `scripts/mobile-notices.mjs` exports `collectMobileNotices(appRoot)`,
  which reads that app's own `package-lock.json` and `assets/fonts`, and throws on a missing
  license text or a font whose hash changed.
- **Native build integration.** `scripts/withMobileNotices.cjs` is an Expo config plugin that
  each app lists in `app.json` as `"../../scripts/withMobileNotices.cjs"`. It writes the
  LicensePlist input on iOS, adds `--fail-if-missing-license` and a run of
  `scripts/check-ios-notices.mjs` to the LicensePlist build phase, replaces the Android
  library and license lists, and appends `scripts/mobile-notices.gradle` to the app's Gradle
  build.
- **Fingerprint.** Each app's `fingerprint.config.cjs` hashes the collected notices and the
  Gradle script as extra sources, so a change to the bundled dependencies that changes the
  notice list also moves the runtime version: an over-the-air update cannot ship new
  dependencies to a binary whose native notice list predates them.
- **CI.** `ci.yml` runs the generator in `--check` mode against the GoodParts acknowledgements
  data, then exports both platforms and runs `mobile-notices.mjs` against the source maps so a
  bundled package without a notice fails. `becomingone.yml` runs the same export check for
  BecomingOne and Shanks Awareness Training, and its path filter includes the shared scripts.

Simple Rituals is not wired in: its `app.json` lists no notice plugin and it has no
`fingerprint.config.cjs`. Its lockfile is still covered by the license gate (decision 010).

## Rationale

Rationale not documented in existing codebase, inferred from implementation.

The same collector, sweeps and native integration serve three apps, and the notices must be
generated "from each app's own installed lockfile" (the app mesh's decision). With no
workspace to publish a shared package into, a single root copy referenced as `../../scripts/`
keeps the three apps on identical tooling, while the `appRoot` argument keeps each app's
inventory its own. `withMobileNotices.cjs` resolves `expo/config-plugins` through the app's own
`package.json` rather than from the root, which fits the same constraint: the root has no
`node_modules`.

## Alternatives Considered

Alternatives not documented in existing codebase.

## Outcomes

Outcomes to be documented as project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: BecomingOne Meditation](../intent/feature-becomingone.md)
- [Feature: Shanks Awareness Training](../intent/feature-shanks-awareness.md)
- [Feature: Open-Source Attribution and License Compliance](../intent/feature-open-source-attribution.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Repository-Wide License Allowlist Gate](010-license-allowlist-gate.md)
- [Decision: Bundle license notices in the native apps](../../apps/goodparts/context/decisions/027-bundled-license-notices.md)
  — the GoodParts app mesh's record of the notice screens
- [Decision: Bundled License Notices](../../apps/becomingone/context/decisions/019-bundled-license-notices.md)
  — the BecomingOne mesh
- [Decision: Bundled License Notices](../../apps/shanks-awareness/context/decisions/007-bundled-license-notices.md)
  — the Shanks Awareness Training mesh
- [Pattern: Generated Copy with a Check Mode](../knowledge/patterns/generated-copy-with-check.md)
- [Pattern: Fingerprint Extra Source for Root-Generated Native Content](../knowledge/patterns/fingerprint-extra-source.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
