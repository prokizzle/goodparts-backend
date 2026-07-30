# 001 — Tech Stack: Expo SDK 57 / React Native 0.86 / TypeScript

## Context

GoodParts ships one product to iOS and Android from a single codebase. The core
interaction is voice: the user speaks a journal entry, it is transcribed, and a backend
pipeline analyses it. That forces two constraints on the stack that a generic app would
not have:

1. Transcription runs on-device through a native module (see
   [002-on-device-transcription](002-on-device-transcription.md)), so the runtime must
   allow arbitrary native code.
2. The team is one developer. Anything that requires hand-maintaining two native
   projects, two build pipelines, and two release processes is not affordable.

## Decision

Expo SDK 57 with the **prebuild / dev client** workflow, React Native 0.86, React 19.2.3,
and TypeScript 6 in `strict` mode. Tests run on `jest-expo`.

Exact versions (`package.json`):

| Package | Version |
|---|---|
| `expo` | `~57.0.4` |
| `react-native` | `0.86.0` |
| `react` / `react-dom` | `19.2.3` |
| `typescript` (dev) | `~6.0.3` |
| `jest` / `jest-expo` (dev) | `^29.7.0` / `~57.0.0` |

`tsconfig.json` extends `expo/tsconfig.base` and adds only `"strict": true` and
`"types": ["jest", "node"]`. There are no per-file strictness escapes.

The managed-workflow *config* is kept (`app.json` drives the native projects via config
plugins) but Expo Go is **not** a supported runtime — the app depends on native modules
Expo Go does not embed. Development runs against an EAS dev client
(`expo-dev-client ~57.0.5`, `eas build --profile development`), and `npm run ios` /
`npm run android` are `expo run:*`, i.e. local prebuild + native build.

Native configuration lives in `app.json` rather than in checked-in `ios/` and `android/`
directories, through config plugins: `expo-font`, `expo-router`, `expo-notifications`,
`expo-audio`, `expo-build-properties`, `expo-splash-screen`, `@sentry/react-native`,
`expo-sharing`, `expo-apple-authentication`, `@react-native-google-signin/google-signin`,
`expo-asset`. `expo-build-properties` pins the iOS side to deployment target 18.0,
`useFrameworks: "static"`, and the New Architecture. `platforms` is `["ios", "android"]`;
the `web` key exists but web is not a shipped target.

`experiments.reactCompiler` is enabled, so the React Compiler handles memoisation rather
than hand-written `useMemo`/`useCallback` on every component.

The native surface the stack has to carry: `whisper.rn`,
`@fugood/react-native-audio-pcm-stream`, `react-native-purchases`,
`@sentry/react-native`, `react-native-gesture-handler`, `react-native-reanimated` 4.5.0
with `react-native-worklets` 0.10.0, `@gorhom/bottom-sheet` 5, `expo-local-authentication`,
`expo-notifications`, and `@expo/ui` (SwiftUI primitives, used by the iOS tab bar).

## Rationale

- **Config plugins over checked-in native projects.** Every native module above needs
  Info.plist keys, permission strings, Gradle settings, or pods. Expressing that in
  `app.json` and regenerating the native projects means there is one place to read the
  native configuration and no merge conflicts in `Podfile.lock` or
  `AndroidManifest.xml`. It also makes the audio configuration auditable in one line —
  `enableBackgroundPlayback: false` / `enableBackgroundRecording: false` on the
  `expo-audio` plugin is what keeps Google Play from flagging an undeclared foreground
  service.
- **EAS build + submit + update as the whole release pipeline.** Three profiles
  (`development`, `preview`, `production`) cover dev client, simulator builds, and store
  builds; `eas submit` handles App Store Connect (app id `6757692886`). OTA updates ride
  the same infrastructure — see [008-ota-runtime-version](008-ota-runtime-version.md).
- **TypeScript strict, no exceptions.** The app's failure modes are data-shaped: an entry
  in an unexpected pipeline status, a part with a role the palette does not know, a
  transcription job resumed from disk after a cold start. Strict null and index checking
  catches most of those at `npm run typecheck` instead of in a user's journal.
- **jest-expo** matches the transform and module-resolution rules the app actually runs
  under, including the `react-native-worklets/jest/resolver.js` resolver that Reanimated 4
  requires. See [011-testing-strategy](011-testing-strategy.md) for what is tested and
  why coverage is scoped to `.ts`.
- **React 19 + New Architecture** are what SDK 57 ships; staying on the SDK default keeps
  the native module set (particularly `whisper.rn` and Reanimated 4) on their supported
  path.

## Alternatives Considered

- **Bare React Native CLI.** Would remove the config-plugin indirection and any doubt
  about whether a native change is expressible. Rejected: it moves the entire native
  build, signing, and OTA pipeline in-house for no capability gain, since prebuild
  already produces the same native projects and `npx expo prebuild` can be run whenever
  the generated output needs inspecting.
- **Expo managed workflow on Expo Go.** Not viable at all — `whisper.rn` is a native
  module, so the app cannot boot in Expo Go. This is the single most common way to lose
  an hour on this codebase, which is why it is called out in `CLAUDE.md`.
- **Native iOS + native Android.** Two codebases, two languages, two release cadences for
  a solo developer. Rejected on cost.
- **Flutter.** Would mean no reuse of the React/TypeScript ecosystem and a much thinner
  set of ready-made bindings for the specific native pieces this app needs (whisper.cpp
  bindings, RevenueCat, Sentry replay).

## Outcomes

- One codebase produces both platforms; `app.json` is the single description of the
  native configuration.
- `npm run typecheck` and `npm run test:ci` are the two gates, and both run in CI on
  every push (`.github/workflows/ci.yml`, Node 22, 25-minute timeout).
- The Expo-Go-is-not-supported constraint is permanent and has to be re-explained to
  every new environment; it is documented in `CLAUDE.md` and in
  [002-on-device-transcription](002-on-device-transcription.md).
- SDK-version-specific API changes are a real hazard: `expo-audio` in SDK 56+ requires an
  explicit `setAudioModeAsync({ allowsRecording: true })` before mic capture, and
  `expo-file-system` moved its download helpers to a legacy subpath. Versioned docs, not
  general React Native knowledge, are the source of truth here.

## Related

- [project-intent](../intent/project-intent.md)
- [002-on-device-transcription](002-on-device-transcription.md) — the native module that
  makes Expo Go impossible
- [004-backend-supabase-over-firebase](004-backend-supabase-over-firebase.md)
- [005-state-management-zustand](005-state-management-zustand.md)
- [006-navigation-expo-router](006-navigation-expo-router.md)
- [008-ota-runtime-version](008-ota-runtime-version.md) — how updates ship on this stack
- [011-testing-strategy](011-testing-strategy.md)
- [config-contract-test](../knowledge/patterns/config-contract-test.md) — how `app.json`
  invariants are held in place

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
