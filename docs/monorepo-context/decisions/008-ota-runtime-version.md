# 008 — runtimeVersion policy `fingerprint`, not `appVersion`

## Context

The app ships OTA updates through `expo-updates`
(`expo.updates.url` in `app.json`), and `.eas/workflows/publish-production-update.yml`
publishes to the `production` channel on **every push to `main`**. An OTA update
carries JavaScript only. Whether a given update is allowed to reach a given
installed binary is decided entirely by `runtimeVersion`: the update server hands
a build an update only when the runtime versions match.

`app.json` previously set:

```json
"runtimeVersion": { "policy": "appVersion" }
```

`appVersion` derives the runtime version from `expo.version` — a string a human
has to remember to bump.

**The incident.** PR #173 adopted `react-native-reanimated`,
`react-native-gesture-handler`, and `@gorhom/bottom-sheet` for the recording
sheet. That added native modules but changed no JS-visible version, so
`expo.version` stayed `1.0.0` and the publish-on-main workflow shipped the new
JS bundle under runtime version `1.0.0`. Builds 72–76 were also runtime version
`1.0.0` and had none of those pods.

The failure was immediate and total for those installs. `app/_layout.tsx`
imports `GestureHandlerRootView` at module scope, and gesture-handler calls
`TurboModuleRegistry.getEnforcing` at module scope. So the crash happened during
bundle initialisation, before any React tree existed — before `ErrorBoundary`
could mount and before Sentry's JS handler was useful. The app could not be
opened at all.

Recovery was `eas update:roll-back-to-embedded --branch production
--runtime-version 1.0.0`, which points those installs back at the JS embedded in
their own binary.

## Decision

`app.json` sets:

```json
"runtimeVersion": { "policy": "fingerprint" }
```

The fingerprint is computed from the project's **native inputs** — dependencies,
config plugins, SDK version, native config. A commit that changes the native
layer therefore changes the runtime version automatically, with no human step.
The update it publishes finds no eligible installed build, and picking it up
requires a new store build. A commit that touches only JS keeps the same
fingerprint and ships as an OTA, which is the case the channel exists for.

Shipped in `6797b5e` — *fix(updates): derive runtimeVersion from native inputs to
stop OTA reaching incompatible builds (#179)*.

The workflow file carries the reasoning in a header comment, including an
explicit prohibition:

> Do NOT move back to appVersion (or any policy whose value a commit can leave
> unchanged while the native layer changes) without also gating this job on
> native-input changes.

**Client-side update policy** (`src/services/otaUpdates.ts`) is separate and
unchanged by this decision: check and download in the background, never call
`Updates.reloadAsync` mid-session, apply on the next cold start. A reload mid-session
could interrupt a live recording or lose an in-progress entry. Checks are
throttled to one per 15 minutes (`UPDATE_CHECK_INTERVAL_MS`), with a guard that
treats a backwards clock jump as "interval elapsed" so a NTP correction cannot
lock out updates indefinitely. Failures are swallowed — the app keeps running
the bundle it has.

## Rationale

The property that matters is: *the runtime version must change whenever the
native layer changes, without anyone remembering to change it.* `appVersion`
does not have that property — it decouples the version from the thing the
version is supposed to describe, and the gap only becomes visible when a build
crashes at bundle init in users' hands. `fingerprint` derives the value from the
native inputs themselves, so the correlation is structural rather than
procedural.

Publishing on every push to `main` is only safe under a policy with that
property. The two settings are a pair; either can be changed only with reference
to the other.

## Alternatives Considered

**Keep `appVersion` and bump `expo.version` on native changes.** Rejected: this
is exactly the discipline that failed. It is a manual step whose omission
produces an unrecoverable-in-app crash, with no compile-time or CI signal.

**Keep `appVersion` and gate the publish job on native-input changes.**
Considered and named in the workflow comment as the only condition under which
returning to `appVersion` would be acceptable. Rejected as the primary fix
because it re-implements, in CI, the native-input detection `fingerprint`
already does — with the same failure mode if the detection is incomplete.

**Manual `runtimeVersion` strings.** Rejected for the same reason as
`appVersion`: correctness depends on a person remembering.

**Stop publishing OTA updates from `main` automatically.** Rejected: the
automatic channel is the reason JS fixes reach users the same day. The fix
belonged in the version policy, not in removing the capability.

## Outcomes

- Verified in production. The affected installs were recovered with
  `eas update:roll-back-to-embedded`, and the `fingerprint` policy has been the
  production setting since `6797b5e` (#179).
- Commits that change the native layer now publish under a runtime version no
  existing binary matches. Those installs receive no update rather than a fatal
  one; a store build is required, which is the correct outcome.
- The prohibition against reverting to `appVersion` lives in the workflow file
  itself, next to the job it constrains, rather than only in review history.
- A production OTA that ships JS requiring a native module absent from the
  installed binary is still a real, reportable crash — `src/services/sentry.ts`
  drops "cannot find native module" / TurboModule-not-registered signatures in
  `__DEV__` **only**, precisely so this class of failure stays visible in
  production. See [010-error-monitoring-sentry](010-error-monitoring-sentry.md).
- GOO-404 confirmed that fingerprints must be generated from a clean dependency
  tree. Local Android builds can leave artifacts inside native packages under
  `node_modules`; running `npm ci` before `eas build` restored the same hashes EAS
  calculated after its own clean install. The resulting production builds are
  iOS 91 (`b3d82a6a-e121-4271-9d65-178c08acafaf`, runtime
  `d875978e18fecfc4f3dbc858e085f217245173c1`) and Android versionCode 11
  (`0029568a-9e9b-4e6b-8df3-6b53ffafe654`, runtime
  `42d53770a90ddfc5a35e93983303586439f99003`). App Store Connect build
  `f483b088-d4ec-429b-826c-ba530bc48e4e` reached internal and external
  `IN_BETA_TESTING` with beta review approved on 2026-08-10.
- GOO-464's SDK 57 patch refresh moved the clean iOS fingerprint from
  `d875978e18fecfc4f3dbc858e085f217245173c1` to
  `b36d266939d284b3d59764138ea6a7e3eb2d285f`. The patch set is intentionally held for the
  next native store build; the production OTA workflow cannot deliver it to existing
  binaries.
- 2026-08-19 (GOO-488): the `internal` build profile now sets `channel: "production"`.
  It pinned `channel: "internal"` — a channel with zero updates ever published (the only
  publisher, `.eas/workflows/publish-production-update.yml`, targets `production`) — so the
  vC12 closed-testing AAB shipped permanently unreachable by OTA. Internal-track builds are
  production release candidates and now ride the production channel; a binary's channel is
  fixed at prebuild, so vC12 itself stays stranded and is retired by the vC14 candidate.
  Deliberately `channel: "production"` rather than deleting the key: a build with no channel
  receives no updates at all. Pinned by `easSubmitContract.test.ts`.
- 2026-08-19 (GOO-496): the Android runtime is tracked separately from here on — the
  autolinking sources differ per platform, so the two hashes move independently. Android on
  `main` measured `d50d57a748dc4b4c4ada2bed330746b96c24c36c`; the closed-testing AAB
  (vC12) runs `42d53770a90ddfc5a35e93983303586439f99003`, and the production branch's
  Android runtime has moved three times since it was built, so no shipped Android binary is
  an OTA target until the GOO-488 candidate ships. Measure both:
  `npx @expo/fingerprint fingerprint:generate --platform ios` and
  `npx @expo/fingerprint fingerprint:generate --platform android`.

## Related

- [001-tech-stack](001-tech-stack.md)
- [010-error-monitoring-sentry](010-error-monitoring-sentry.md)
- [013-recording-surface](013-recording-surface.md) — the feature whose native
  dependencies triggered the incident
- [004-backend-supabase-over-firebase](004-backend-supabase-over-firebase.md) —
  `EXPO_PUBLIC_USE_SUPABASE` is inlined at build time, so OTA cannot switch backends
- [constant-with-two-meanings](../knowledge/anti-patterns/constant-with-two-meanings.md)
- [config-contract-test](../knowledge/patterns/config-contract-test.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
