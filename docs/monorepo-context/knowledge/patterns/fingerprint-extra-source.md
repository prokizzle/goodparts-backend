# Pattern: Fingerprint Extra Source for Root-Generated Native Content

## Description

An Expo app whose runtime version is its fingerprint must move that fingerprint whenever
something baked into the native binary changes, or an over-the-air update will reach a binary
that no longer matches it. When the native content is produced by root tooling from the app's
own dependencies, the default fingerprint sources do not see it. The app's
`fingerprint.config.cjs` adds it explicitly: a hash of the generated content, and the root
files that shape the native build.

## When to Use

- A config plugin or build script writes content into the native projects that is derived
  from data the fingerprint does not hash, such as license texts collected from
  `node_modules`.
- The generator lives outside the app directory and is referenced by relative path, so a
  change to it is otherwise invisible to the app's fingerprint.

## Pattern

1. Compute the generated content in `fingerprint.config.cjs` with the same function the
   native build uses, called with the app's own directory (`__dirname`).
2. Add it as a `contents` extra source with a stable `id` and a `reasons` entry, hashing the
   content rather than embedding it.
3. Add every root file that changes the native build, such as a Gradle script, as a `file`
   extra source with a relative `filePath`.
4. Keep the file identical across the apps that share the tooling, so one review covers all
   of them.

## Example

From `apps/goodparts/fingerprint.config.cjs` (byte-identical in `apps/becomingone` and
`apps/shanks-awareness`):

```js
// The native license list must match the dependencies in an OTA bundle.
const { createHash } = require('node:crypto');
const { collectMobileNotices } = require('../../scripts/mobile-notices.mjs');
module.exports = {
  extraSources: [
    {
      type: 'contents',
      id: 'bundled-license-notices',
      contents: createHash('sha256').update(JSON.stringify({
        notices: collectMobileNotices(__dirname),
        android: require('../../scripts/mobile-license-sources.json').androidLicenses,
      })).digest('hex'),
      reasons: ['License notices are embedded in the native binary'],
    },
    { type: 'file', filePath: '../../scripts/mobile-notices.gradle', reasons: ['Native archive notice collection'] },
  ],
};
```

The native build reaches the same function through the config plugin. From
`scripts/withMobileNotices.cjs`:

```js
  config = withXcodeProject(config, async (mod) => {
    const { collectMobileNotices } = await import('./mobile-notices.mjs');
    const entries = collectMobileNotices(mod.modRequest.projectRoot);
```

## A Config That Throws Is Silently Dropped

`@expo/fingerprint` catches an error from `fingerprint.config.cjs` and continues with an empty
config, so `fingerprint:generate` (and EAS build and update) still produce a hash, without these
extra sources. `collectMobileNotices` throws when a license text is missing, so a dependency change
can trigger it. Measure with `node scripts/check-fingerprint.mjs <app>`, which loads the config
first and checks every declared source is present (goodparts-6kx).

## Files Using This Pattern

- `apps/goodparts/fingerprint.config.cjs` — GoodParts.
- `apps/becomingone/fingerprint.config.cjs` — BecomingOne.
- `apps/shanks-awareness/fingerprint.config.cjs` — Shanks Awareness Training.
- `scripts/mobile-notices.mjs` — `collectMobileNotices(appRoot)`, the shared function both
  the fingerprint and the native build call.
- `scripts/check-fingerprint.mjs` — the guarded measurement, with floors in
  `scripts/fingerprint-floors.json`.

`apps/simplerituals` has no `fingerprint.config.cjs`, and bundles no notice list.

## Related

- [Decision: Per-Surface Dependencies with No Hoisting](../../decisions/004-per-surface-dependencies.md)
- [Decision: Root-Owned Mobile Notice Tooling](../../decisions/006-root-mobile-notice-tooling.md)
- [Feature: Open-Source Attribution and License Compliance](../../intent/feature-open-source-attribution.md)
- [Pattern: Generated Copy with a Check Mode](generated-copy-with-check.md)
- [Decision: Fingerprint Runtime Version with License Notices](../../../apps/becomingone/context/decisions/012-fingerprint-runtime-version.md)
  — the BecomingOne mesh
- [Decision: Fingerprint Runtime Version](../../../apps/shanks-awareness/context/decisions/006-fingerprint-runtime-version.md)
  — the Shanks Awareness Training mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
