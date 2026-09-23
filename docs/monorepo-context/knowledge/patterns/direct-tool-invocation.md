# Pattern: Direct Tool Invocation Outside npm Scripts

## Description

A gate or release helper that belongs to an Expo app is run as `node <path>` or `npx <tool>`
from the workflow or the command line, never added to the app's `package.json` `scripts`
field. That field is one of the contents the runtime fingerprint hashes, so a new entry moves
the runtime version and cuts every shipped build off from over-the-air updates. The GoodParts
call sites carry a comment saying so, because the npm-script form is the obvious thing to
reach for; the call site in `becomingone.yml` has no such comment.

## When to Use

- Adding a CI step, a check script or an operator tool to GoodParts. The records state the
  rule for GoodParts only; BecomingOne, Shanks Awareness Training and Simple Rituals use the
  same fingerprint policy, so it applies to them by inference (decision 007).
- Running shared root tooling against an app from inside the app's directory.

It does not apply to GoodParts Web or the worker, which have no fingerprint.

## Pattern

1. Put the tool in the app's `scripts/` directory, or in the root `scripts/` directory when
   more than one surface uses it.
2. Invoke it with `node` (or `npx` for a package binary) from the workflow step or the
   documented command, with the path relative to the step's working directory.
3. Leave a comment at the call site naming the fingerprint as the reason.
4. Existing entries in `scripts` stay; the rule is about adding new ones.

## Example

From `.github/workflows/ci.yml` (the job's default working directory is `apps/goodparts`):

```yaml
      # Invoked as a direct `npx` call, NOT an npm script, for the same reason as the
      # dependency gate below: package.json's `scripts` object is a runtimeVersion
      # fingerprint input, so adding an entry would cut every shipped build off from OTA.
      # ...
      - name: Bundle for iOS and Android (catches Metro resolution failures)
        if: steps.changes.outputs.run != 'false'
        run: |
          npx expo export --platform all --source-maps --output-dir "$RUNNER_TEMP/expo-export"
          node ../../scripts/mobile-notices.mjs . "$RUNNER_TEMP/expo-export"
```

From `apps/goodparts/scripts/play-status.mjs`:

```js
 * Deliberately NOT an npm script. `package.json`'s `scripts` field is one of the five contents
 * the runtime fingerprint hashes — `scripts/check-dependency-bump.mjs:18-27` records the
 * measurement, including that adding a single script moved the hash while dependency bumps left
 * it byte-identical. A script entry here would therefore move the runtime version and make every
 * shipped binary ineligible for the production OTA, severing OTA to the current beta candidate
 * in exchange for a shorter command.
```

## Files Using This Pattern

- `.github/workflows/ci.yml` — `npx expo export`, `node scripts/check-dependency-bump.mjs`,
  `node scripts/check-postgrest-embeds.mjs` and `node ../../scripts/mobile-notices.mjs`, each
  with the fingerprint comment.
- `.github/workflows/becomingone.yml` — `npx expo export` and
  `node ../../scripts/mobile-notices.mjs` for BecomingOne and Shanks Awareness Training, with
  no comment naming the fingerprint.
- `apps/goodparts/scripts/play-status.mjs` — the read-only Play release report.
- `apps/goodparts/scripts/play-promote.mjs` — moves an uploaded build between testing tracks.
- `apps/goodparts/.eas/workflows/publish-production-update.yml` — its config-contract step is
  "a direct `node` call rather than an npm script ON PURPOSE".

## Related

- [Decision: Tooling Invoked Outside the npm Scripts Field](../../decisions/007-tooling-outside-npm-scripts.md)
- [Feature: GoodParts Voice Journal](../../intent/feature-goodparts-journal.md)
- [Pattern: Fingerprint Extra Source for Root-Generated Native Content](fingerprint-extra-source.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
