# Pattern: Config Contract Test

## Description

A test that asserts invariants of a config or toolchain file which **no source
file imports**. Nothing else in the suite depends on these values, so breaking
one is invisible to every behaviour test — the app compiles, the tests pass, and
the failure shows up in production or in an opaque unrelated error.

The test reads the artifact off disk rather than importing it, because the tool
that consumes it (EAS, the store, the bundler) reads the on-disk file; a
bundler-transformed copy would not prove the same thing. Each assertion carries
the incident or the mechanism that motivates it, so the test doubles as the
explanation.

## When to Use

- Values in `app.json`, `package.json`, `eas.json`, or plugin config that the
  running app depends on but that no `import` reaches: OTA runtime-version
  policy, native plugin flags, store submission keys, permission usage strings.
- Toolchain wiring whose absence produces a misleading error somewhere far from
  the cause — a jest resolver, a transform ignore pattern, a preset.
- Any invariant currently documented only in a comment or in `CLAUDE.md`. A
  comment cannot fail CI.

## Pattern

1. Read the file with `readFileSync` + `JSON.parse`, relative to `__dirname`.
2. One `it` per invariant, named as the property being preserved rather than the
   literal value.
3. Assert the **shape you want**, and separately assert the **shapes you reject**
   where a wrong-but-valid value is the actual failure mode.
4. Put the incident in the comment above the assertion.

For toolchain wiring the assertion is often the import itself: if the module
throws at module scope without the fix in place, reaching the assertion line
already proves the setup.

## Example

`src/__tests__/expoConfigContract.test.ts` opens by stating why it exists:

```ts
// Config guard for app.json, not a behaviour test.
//
// Everything asserted here is a contract the running app depends on but no source
// file references, so nothing else in the suite fails when one is broken. They were
// documented in comments and CLAUDE.md instead, and the delivery one below shows what
// that is worth: a comment cannot fail CI.
//
// Reads the file off disk rather than importing it, because EAS reads the on-disk
// artifact — a bundler-transformed copy would not prove the same thing.
import { readFileSync } from 'fs';
import { join } from 'path';

const config = JSON.parse(readFileSync(join(__dirname, '../../app.json'), 'utf8')).expo;
```

The OTA assertion pins the policy and separately rejects the two policies that
allow JS and native to drift apart — the exact 2026-07-26 production failure:

```ts
it('derives runtimeVersion from native inputs, not from a hand-maintained version', () => {
  expect(config.runtimeVersion).toEqual({ policy: 'fingerprint' });
});

// Named explicitly: these are the policies whose value a commit can leave unchanged
// while the native layer changes underneath it, which is exactly the failure above.
it('rejects policies that let JS and native drift apart silently', () => {
  expect(['appVersion', 'sdkVersion']).not.toContain(config.runtimeVersion?.policy);
});
```

Other invariants in the same file: the `expo-audio` plugin must keep
`enableBackgroundPlayback` and `enableBackgroundRecording` false (they emit
`FOREGROUND_SERVICE*` permissions that trip Google Play's undeclared-foreground-
service warning), the microphone usage string must be longer than 40 characters
(App Review rejects bare restatements, and it is what the user reads at the
permission prompt), and `ios.infoPlist.ITSAppUsesNonExemptEncryption` must be
`false` (absent, App Store Connect blocks every build on export compliance).

`src/__tests__/gestureAnimationEnv.test.ts` is the toolchain variant. The
`jest.resolver` line in `package.json`
(`react-native-worklets/jest/resolver.js`) is what stops worklets' `.native.ts`
variants resolving under jest; without it the suite fails with a
`Cannot read properties of undefined (reading 'loadUnpackers')` that names
neither jest config nor the triggering import. The test imports the stack and
asserts the imports succeeded:

```ts
it('imports @gorhom/bottom-sheet, reanimated and gesture-handler without a native binding', () => {
  // Importing at all is the assertion — these throw at module scope when the
  // worklets resolver is missing, so reaching this line already proves the setup.
  expect(BottomSheet).toBeDefined();
  expect(Animated).toBeDefined();
  expect(GestureDetector).toBeDefined();
  expect(GestureHandlerRootView).toBeDefined();
});
```

## Files Using This Pattern

- `src/__tests__/expoConfigContract.test.ts` — `app.json`: OTA delivery, audio
  capture, and App Store submission contracts.
- `src/__tests__/gestureAnimationEnv.test.ts` — the `jest.resolver` wiring in
  `package.json` for the reanimated / gesture-handler / bottom-sheet stack.

## Related

- [Covered pure helper](covered-pure-helper.md)
- [Constant with two meanings](../anti-patterns/constant-with-two-meanings.md)
- [008 — OTA runtime version](../../decisions/008-ota-runtime-version.md)
- [011 — Testing strategy](../../decisions/011-testing-strategy.md)
- [013 — Recording surface](../../decisions/013-recording-surface.md)
- [001 — Tech stack](../../decisions/001-tech-stack.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
