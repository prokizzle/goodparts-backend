# 010 — Sentry for error monitoring, with privacy-first defaults

## Context

The app records, transcribes, and analyses journal entries about the user's
inner life. It runs on devices we cannot attach a debugger to, over a native
module (`whisper.rn`), a backend RPC surface, and an OTA update channel — three
places where a failure can be silent and unreproducible locally.

That argues for remote error reporting. It argues just as strongly against the
defaults most error reporters ship with: screenshots on crash, unmasked session
replay, console breadcrumbs, and full request URLs would each send the user's
private writing, or credentials, to a third party. The content this app handles
is the content that must never leave it.

## Decision

`@sentry/react-native` (~7.11.0). Initialised at module scope in
`app/_layout.tsx`; the root component is exported as `Sentry.wrap(RootLayout)`.
All app-level policy lives in `src/services/sentry.ts` as exported functions the
`Sentry.init` call composes.

**Disabled without a DSN.** `enabled: !!sentryDsn`, and `enableNative`,
`enableNativeCrashHandling`, `enableNativeFramesTracking` are all gated on the
same value. Running the dev client against local Metro does not load the
EAS-only `EXPO_PUBLIC_SENTRY_DSN`, and in that state the native SDK cannot
connect — `captureException` throws *"cannot connect to sentry native sdk"* and
takes the calling app flow down with it. Gating makes Sentry a no-op instead.

**No screenshots, fully masked replay.** `attachScreenshot: false` at init, and
the replay integration is constructed with both masks on:

```ts
Sentry.mobileReplayIntegration({
  maskAllText: true,
  maskAllImages: true,
}),
```

The two are enforced in different places on purpose — screenshots at init,
replay masking in `buildSentryIntegrations` — so neither can be re-enabled by
editing one line.

**Breadcrumbs are replaced, not configured.** `buildSentryIntegrations` filters
the default `Breadcrumbs` integration out of the defaults array and installs its
own with `console: __DEV__`. `beforeBreadcrumb` then runs `filterAppBreadcrumb`,
which drops any `console` breadcrumb outside `__DEV__` and rewrites URLs on
`xhr` / `http` breadcrumbs through `sanitizeBreadcrumbUrl`. That function
replaces the value of any query parameter in `SENSITIVE_QUERY_KEYS` —
`token`, `access_token`, `refresh_token`, `api_key`, `apikey`, `key`,
`password`, `secret`, `email`, `auth`, `authorization` — with `[filtered]`, and
returns the URL unchanged if it does not parse.

**Identity is the anonymous uid and nothing else.** `Sentry.setUser({ id: uid })`,
driven from a `useJournalStore.subscribe` in the root layout plus an immediate
read for the already-authenticated case. No email, no name, no IP-derived
fields.

**`beforeSend` drops two classes of event, both dev-only.** Events raised under
Jest on iOS in `__DEV__`, and stale-dev-build "native module missing" crashes
matched by `isDevOnlyNativeModuleError` — `cannot find native module`,
`turbomoduleregistry.getenforcing`, `verify that a module by this name is
registered`. Those come from a dev build whose JS is ahead of its native binary,
which a self-consistent production build cannot produce. The `__DEV__` guard is
load-bearing: a **production** OTA that ships JS requiring a native module
absent from the installed binary is a real incident and must still report. That
is precisely the failure described in
[008-ota-runtime-version](008-ota-runtime-version.md).

**Navigation.** `Sentry.reactNavigationIntegration` with
`useFullPathsForNavigationRoutes: true` and `enableTimeToInitialDisplay`
disabled under Expo Go. The container ref is registered from the root layout in
an effect keyed on the navigation ref and root navigation state.

**Expected failures are not errors.** The store's submit paths check
`isExpectedGateRejection(e)` before capturing: a trial/quota rejection from
`submit_entry` is handled by the paywall and is not a bug. Genuine failures are
captured with structured tags (`module`, `phase`, `operation`, `flow`, `code`).
Supabase/PostgREST errors are bare objects (`{message, code, details, hint}`)
which Sentry would otherwise render as a useless *"keys: message"* event, so the
store lifts those fields into `extra` explicitly.

**Sampling.** `tracesSampleRate: 1.0`, `profilesSampleRate: 1.0`,
`enableAutoSessionTracking: true`, `sessionTrackingIntervalMillis: 30000`,
`maxBreadcrumbs: 100`.

## Rationale

- The privacy defaults are not a configuration preference; they are the
  condition under which remote monitoring is acceptable for this product at all.
  Everything that could carry entry text — screenshots, replay, console
  breadcrumbs, URL query strings — is off or masked, and each is documented in
  place with the reason.
- Policy lives in `src/services/sentry.ts` rather than inline in the `init`
  object because `.tsx` files are not in `collectCoverageFrom` and `.ts` files
  carry a 100 % threshold. `sanitizeBreadcrumbUrl`, `filterAppBreadcrumb`,
  `buildSentryIntegrations`, and `isDevOnlyNativeModuleError` are pure over
  their inputs, so every branch that decides whether something is sent to a
  third party is a tested branch. See
  [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md).
- Full trace and profile sampling is affordable at this volume and is what makes
  the pipeline and recording flows debuggable at all. It is a volume decision to
  revisit, not a correctness one.
- Filtering expected gate rejections keeps the issue stream meaningful — a paywall
  hit is a product event, and drowning real save failures in them would defeat
  the purpose.

## Alternatives Considered

**No remote monitoring.** Rejected: the failure modes that matter here —
native-module crashes at bundle init, RPC failures behind a timeout, whisper
model download failures — are unreproducible on a developer machine and invisible
without reporting.

**Sentry with default integrations.** Rejected outright. Defaults include
screenshot attachment and unmasked replay, which for this app means shipping the
user's journal to a third party.

**Console-only logging plus store review crash reports.** Rejected: store crash
reports are aggregated, delayed, and carry no app context (which entry, which
pipeline stage, which backend path), and console output does not exist on a
user's device.

**Configuring breadcrumbs via `init` options instead of replacing the
integration.** Rejected: `buildSentryIntegrations` receives the resolved default
array, so filtering `Breadcrumbs` out and re-adding a configured instance is the
form that can be asserted in a test — the option form cannot.

## Outcomes

- Production reports crashes, unhandled rejections, and explicitly captured
  store/pipeline failures with route context and an anonymous user id, and
  carries no journal content.
- The dev-only `beforeSend` filters keep stale-dev-build noise out of the issue
  stream (GOODPARTS-IOS-P / -T) without hiding the production version of the same
  crash class.
- Sentry breadcrumbs are also used deliberately as flow markers via
  `addAppBreadcrumb` — auth bootstrap, journal load, save — so an error event
  arrives with the sequence that produced it.

## Related

- [001-tech-stack](001-tech-stack.md)
- [008-ota-runtime-version](008-ota-runtime-version.md)
- [011-testing-strategy](011-testing-strategy.md)
- [004-backend-supabase-over-firebase](004-backend-supabase-over-firebase.md)
- [feature-privacy-controls](../intent/feature-privacy-controls.md)
- [feature-pipeline-visibility](../intent/feature-pipeline-visibility.md)
- [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md)
- [config-contract-test](../knowledge/patterns/config-contract-test.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
