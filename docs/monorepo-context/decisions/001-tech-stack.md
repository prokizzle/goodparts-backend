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
| `expo` | `~57.0.13` |
| `react-native` | `0.86.2` |
| `react` / `react-dom` | `19.2.3` |
| `typescript` (dev) | `~6.0.3` |
| `jest` / `jest-expo` (dev) | `^29.7.0` / `~57.0.4` |
| `@react-native/jest-preset` (dev) | `0.86.2` |

`tsconfig.json` extends `expo/tsconfig.base` and adds only `"strict": true` and
`"types": ["jest", "node"]`. There are no per-file strictness escapes.

The managed-workflow *config* is kept (`app.json` drives the native projects via config
plugins) but Expo Go is **not** a supported runtime — the app depends on native modules
Expo Go does not embed. Development runs against an EAS dev client
(`expo-dev-client ~57.0.12`, `eas build --profile development`), and `npm run ios` /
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
`@sentry/react-native`, `react-native-gesture-handler`, `react-native-reanimated` 4.5.1
with `react-native-worklets` 0.10.1, `@gorhom/bottom-sheet` 5, `expo-local-authentication`,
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

### Outcome — 2026-08-10 SDK 57 patch alignment (GOO-404)

`npx expo install --fix` aligned all 19 packages reported by Expo Doctor, including Expo
57.0.11, React Native 0.86.2, TypeScript 6.0.3, Reanimated 4.5.1, Worklets 0.10.1, and
jest-expo 57.0.3. React Native's optional peer also required
`@react-native/jest-preset` 0.86.2; keeping it at 0.86.0 made a clean install fail rather
than merely warn. `npm ci`, `npx expo install --check`, and all 20 Expo Doctor checks pass.
Clean prebuilds also pass local iOS simulator Debug/Release and Android APK Debug/Release
builds; the Android matrix needs a one-off 2 GiB Gradle metaspace allocation on this host.
The production fingerprints are `d875978e18fecfc4f3dbc858e085f217245173c1` on iOS and
`42d53770a90ddfc5a35e93983303586439f99003` on Android, so this patch requires new binaries.

The compatible `npm audit fix` set patched the reachable development-tool graph: Expo MCP
now resolves `@modelcontextprotocol/sdk` 1.30.0, `@hono/node-server` 2.1.0, Hono 4.13.1,
`fast-uri` 3.1.5, and `ip-address` 10.5.0; Jest paths resolve `brace-expansion` 1.1.18 and
`js-yaml` 3.15.1; the existing semver override resolves 7.8.5. RevenueCat's allowed patch
range also advanced to 10.7.0. No native major was introduced.

Both full and `--omit=dev` audit views retain 26 attributed findings (17 high, 9 moderate),
all cascading from two build-time roots:

| Root advisory path | Audit-attributed packages | Disposition |
|---|---|---|
| `expo@57.0.11 -> @expo/cli@57.0.13 -> @expo/metro-config@57.0.7 -> @expo/metro@56.0.0 -> metro@0.84.4 -> image-size@1.2.1`; `react-native@0.86.2 -> @react-native/community-cli-plugin@0.86.2 -> metro@0.84.4 -> image-size@1.2.1` | `@expo/cli`, `@expo/metro`, `@expo/metro-config`, `@react-native/community-cli-plugin`, `@react-native/metro-config`, `@react-native/virtualized-lists`, `@testing-library/react-native`, `expo`, `image-size`, `metro`, `metro-config`, `metro-transform-worker`, `react-native`, `react-native-purchases`, `react-native-purchases-ui`, `react-native-reanimated`, `react-native-worklets` | Metro parses developer-controlled assets on the development/build host; this parser is not shipped in the mobile runtime. npm's only proposed forced fix is Expo 53.0.27, which violates the SDK 57 baseline. |
| `expo@57.0.11 -> @expo/config@57.0.7 -> @expo/config-plugins@57.0.7 -> xcode@3.0.1 -> uuid@7.0.3` (also reached through Expo CLI, prebuild config, sharing, and splash-screen) | `@expo/config`, `@expo/config-plugins`, `@expo/inline-modules`, `@expo/local-build-cache-provider`, `@expo/prebuild-config`, `expo-sharing`, `expo-splash-screen`, `uuid`, `xcode` | The Xcode project writer runs during prebuild on the build host and is not imported by the app. npm again proposes the incompatible Expo 53.0.27 downgrade; there is no patched SDK-57-compatible path. |

The two rows enumerate every package named by the remaining audit report. `--omit=dev`
reports the same cascade because Expo and React Native are production dependencies even
though the vulnerable descendants are CLI/build modules.

### Outcome — 2026-08-17 SDK 57 patch refresh (GOO-464)

Expo's installer aligned all 17 patch-level drifts to the current SDK 57 baseline, including
Expo 57.0.13, Router 57.0.13, Updates 57.0.14, File System 57.0.4, Notifications 57.0.11,
and jest-expo 57.0.4. TypeScript 7 remains temporarily excluded from Expo dependency
validation so this native patch refresh does not absorb the separate governance change in
GOO-470. A clean install, Expo validation, all 21 Doctor checks, typecheck, full coverage,
and an iOS export pass.

The clean iOS fingerprint is now `b36d266939d284b3d59764138ea6a7e3eb2d285f`, replacing
`d875978e18fecfc4f3dbc858e085f217245173c1`. Existing binaries therefore cannot receive
this dependency set over the air; it must be included in the next native store build.

### Outcome — 2026-08-17 TypeScript governance (GOO-470)

The app returned to Expo SDK 57's TypeScript 6.0.3 baseline, and `@types/node` returned to
the Node 22 line used by CI. Dependabot now ignores semver-major updates for both packages
while continuing to offer compatible minor and patch updates. The temporary TypeScript
validator exclusion from GOO-464 is removed; Expo validation and all Doctor checks pass.
Because these are development-only dependencies, the clean iOS fingerprint remains
`b36d266939d284b3d59764138ea6a7e3eb2d285f` and no native rebuild is required.

### Outcome — 2026-08-17 npm audit attribution (GOO-465)

`nanoid` now resolves to 3.3.18, and the existing `package.json` overrides block pins
`uuid` 11.1.1 only inside Xcode's build-time path. The lockfile changes only those two
transitive nodes. `npm audit` falls from 27 findings (18 high, 9 moderate) to 17 high
findings and no moderates.

All 17 residual findings propagate from Metro's `image-size` 1.2.1 dependency. The root
advisories are GHSA-w3rx-r6r6-pgpr (the ICNS parser) and GHSA-5p2g-fcmc-qvqq (the JXL and
HEIF parsers); each can loop forever on crafted input. Metro runs this parser only while
bundling repository assets on a developer or CI host, so it is absent from the mobile
runtime, but a poisoned asset can still hang a build.

There is no released upstream fix: npm lists 2.0.2 as the latest `image-size` version, both
advisories cover every version through 2.0.2, and the upstream repository is archived.
npm's proposed fixes instead downgrade Expo to 53.0.27 or React Native to 0.72.17, which
violate the SDK 57 baseline. No unofficial fork is substituted into Metro's toolchain.

Although no application or native source changes, `package.json` and `package-lock.json`
are fingerprint inputs. The merge therefore publishes under a runtime version that current
binaries cannot receive; the next store build must include this dependency set before later
OTAs from the same fingerprint can reach users.

### Outcome — 2026-08-18 supabase-js converged at 2.112.3 (GOO-471)

`@supabase/supabase-js` moves to `^2.112.3` together with the worker and edge functions in
`feeling-mindful-supabase` (#147). The lockfile changes only the six `@supabase/*`
sub-packages; typecheck, full coverage, and the dependency-bump gate pass. The clean iOS
fingerprint was measured before and after the bump and is unchanged at
`d4c769f7149a4d8132266cd040aa8f13238d70e3`, so the change is OTA-eligible. The backend
repo's `scripts/check-supabase-js-pins.mjs` guards its own homes; this app is the third
surface and is kept level by hand under the same ticket family.


### Outcome — 2026-08-19 Android is its own fingerprint (GOO-496)

Every fingerprint recorded above is the **iOS** one. Android has its own — the autolinking
sources differ (`expoAutolinkingConfig:android` vs `:ios`), so the two move independently
and an "unchanged, OTA-eligible" conclusion drawn from the iOS hash alone says nothing
about Android. Measured on `main` at `d50d57a748dc4b4c4ada2bed330746b96c24c36c` on
2026-08-19 (19f9a6e); the closed-testing AAB (vC12, 2026-08-16) was built at
`42d53770a90ddfc5a35e93983303586439f99003`, and `eas update:list --branch production`
shows the Android runtime moved three times since (`2165655e…` → `27f00e31…` →
`d50d57a7…`) while no Android binary was cut — every shipped Android install is off OTA
until GOO-488's build. From here, dependency outcomes record both hashes, CI exports both
bundles (`npx expo export --platform all`), and the dependency gate's OTA-severance
advice (`scripts/check-dependency-bump.mjs`) names both platforms (landed in #321).


### Outcome — 2026-08-20 large screens: temporary portrait opt-out (GOO-494)

Android 16 ignores orientation/resizability/aspect-ratio restrictions for apps targeting
SDK 36 on displays ≥ sw600dp, so `orientation: "portrait"` stops holding on tablets and
unfolded foldables — surfaces this app has had **zero** validation on (the record sheet,
tab bar, paywall and onboarding are phone-portrait designs). Of the three options —
validate large screens now, opt out temporarily, or accept resizable behaviour — the
release takes the documented temporary opt-out:
`plugins/withAndroidLargeScreenPortrait.js` sets the application-level
`android.window.PROPERTY_COMPAT_ALLOW_RESTRICTED_RESIZABILITY` property (verified in the
introspected manifest; pinned by `androidLargeScreenContract.test.ts`).

**This is a loan, not a fix.** Google removes the property at the next major API level,
and Play's large-screen quality guidelines already flag letterboxed/locked apps. The
removal condition is a deliberate tablet/foldable pass — landscape, split-screen, and
resizable-window layouts — before the targetSdk moves past 36. Until then the launcher
behaviour on large screens matches phones: portrait, pillarboxed where the OS insists.

### Outcome — 2026-08-20 react-native-purchases-ui removed (GOO-503)

`react-native-purchases-ui` was declared since the paywall work but never imported —
the paywall is hand-built (`src/components/PaywallView.tsx`, see
[007-iap-revenuecat](007-iap-revenuecat.md)), so every build autolinked RevenueCatUI's
native code (Jetpack Compose on Android, SwiftUI on iOS) for nothing. Removed; pinned
out by `src/__tests__/packageDependenciesContract.test.ts`. **This is a native
autolinking change — it moves BOTH platform fingerprints** and rides the next store
build (GOO-488). `react-native-purchases` (the SDK the app imports) stays.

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
- **Updated**: 2026-08-18 (GOO-471)
- **Status**: Accepted
- **Note**: Documented from existing implementation
