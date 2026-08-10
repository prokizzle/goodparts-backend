# 006 — Navigation: expo-router file-based routing

## Context

The app has four primary tabs (Journal, Mentions, Parts, Insights), a hidden Settings
section with nine sub-screens, four detail-screen families reached by id (entry, part,
mention, activity job), a first-run onboarding flow, and a splash route that decides
where a launch lands. Notifications and deep links need to open specific entries.

A recording can be started from any tab and must stay visible and stoppable while the
user navigates — so the recording surface has to live *above* the tab navigator rather
than inside any one screen (see [013-recording-surface](013-recording-surface.md)).

## Decision

**expo-router `~57.0.11`**, file-based. `package.json` sets `"main": "expo-router/entry"`,
and `expo-router` is registered as a config plugin in `app.json` with
`"scheme": "goodparts"` for deep links.

Route tree as it exists in `app/`:

```
app/
├── _layout.tsx            # root Stack; Sentry init + Sentry.wrap, ErrorBoundary,
│                          # GestureHandlerRootView, ThemeProvider, RevenueCatProvider,
│                          # SafeAreaProvider, AppLockGate
├── index.tsx              # splash; redirects to /journal or /onboarding
├── onboarding.tsx
├── (tabs)/
│   ├── _layout.tsx        # Tabs with a custom tabBar; wrapped in RecordingProvider
│   ├── journal.tsx  mentions.tsx  parts.tsx  insights.tsx
│   └── settings.tsx       # options={{ href: null }} — routable, not in the tab bar
├── activity/_layout.tsx   index.tsx   [id].tsx
├── entry/_layout.tsx      [id].tsx
├── part/_layout.tsx       [id].tsx
├── mention/_layout.tsx    [id].tsx
└── settings/
    app-lock.tsx  display.tsx  export.tsx  parts.tsx  part/[id].tsx
    privacy.tsx   reminders.tsx  sign-in.tsx  theme.tsx  transcription.tsx
```

Three structural details are load-bearing:

- **`(tabs)` is a route group** — the parentheses keep it out of the URL, so the journal
  tab is `/journal`, not `/tabs/journal`.
- **Settings sub-screens are flat nested route names, not a `settings/` group with its own
  `_layout`.** There is deliberately no `app/settings/_layout.tsx` and no
  `app/settings/index.tsx`: either would claim `/settings`, which already belongs to
  `(tabs)/settings`. Instead each sub-screen is declared individually on the root Stack
  (`<Stack.Screen name="settings/reminders" … />` and so on).
- **The settings tab is hidden with `options={{ href: null }}`** rather than removed from
  the tabs group — it is still a tab route (so it keeps tab-level state), it just has no
  tab-bar button. Reachable from the Journal header.

Screen presentation is set per route on the root Stack: detail families use
`animation: 'slide_from_right'`, and `settings/sign-in` uses `presentation: 'modal'`.
`headerShown: false` everywhere — every screen draws its own header.

The tab bar itself is custom, not the default: `(tabs)/_layout.tsx` passes
`tabBar={(props) => <NativeTabBar {...props} />}`. `NativeTabBar` has platform-specific
implementations (`NativeTabBar.ios.tsx` renders `@expo/ui/swift-ui` `TabView` with SF
Symbols; `NativeTabBar.android.tsx` and a shared fallback in `NativeTabBar.tsx`). Route
metadata lives in `src/components/navigation/tabConfig.ts` (`TAB_ROUTE_NAMES`,
`TAB_CONFIG`, `isGoodPartsTabRoute`), and the navigation behaviour is factored into pure
helpers in `tabBarUtils.ts` (`visibleTabRoutes`, `selectedTabName`, `navigateToTab`).

`RecordingProvider` wraps the `Tabs` element inside `(tabs)/_layout.tsx`, so the recording
sheet is mounted once above all four tabs and survives tab switches.

## Rationale

- **The file tree is the route table.** With 28 route files across five families, an
  imperative navigator config would be a second thing to keep in sync with the directory
  layout. Here `app/part/[id].tsx` *is* `/part/:id`, and adding a settings sub-screen is
  one file.
- **Deep links and notifications come for free.** `scheme: "goodparts"` plus the file tree
  gives every screen a URL, so a push notification that should open an entry needs a path,
  not a navigator-state payload.
- **It is React Navigation underneath.** `useNavigationContainerRef()` in `app/_layout.tsx`
  is handed to Sentry's `navigationIntegration`, so route transitions become breadcrumbs
  and transactions without any custom instrumentation
  ([010-error-monitoring-sentry](010-error-monitoring-sentry.md)). Anything React
  Navigation can do — custom `tabBar`, per-screen `presentation`, stack animations — is
  still available.
- **Nested `_layout.tsx` per detail family** gives each of entry / part / mention /
  activity its own Stack, so pushing from a detail screen to a sibling detail screen keeps
  a sensible back stack instead of unwinding to a tab.
- **A custom tab bar was required, not preferred.** The design calls for SF Symbols and a
  native iOS tab appearance on iOS with a themed Android equivalent, and the tab bar has
  to sit under the docked recording sheet. Supplying `tabBar` keeps expo-router owning
  routing while the presentation is ours.
- **Provider ordering in the root layout is deliberate.** `ErrorBoundary` is outermost so a
  render error anywhere below is caught; `GestureHandlerRootView` sits inside it (with
  `flex: 1`, or descendants collapse) and above every gesture consumer. That ordering is
  only safe because the error fallback renders plain React Native components and uses no
  gesture-handler component — if that ever changes, the gesture root must move outside the
  boundary.

## Alternatives Considered

- **React Navigation configured by hand.** The same library, without the file-tree
  convention. Rejected: it means maintaining an explicit navigator tree alongside the
  screen files, hand-writing a linking configuration for deep links, and losing the
  guarantee that a screen file and its route cannot drift apart. Nothing was gained,
  because expo-router does not hide React Navigation's escape hatches.
- **A single Stack with no tabs**, switching sections in-screen. Rejected: four peer
  sections with independent scroll and filter state are what tabs exist for, and losing
  per-tab state on every switch would be felt immediately on the Journal feed.
- **Putting settings sub-screens under a `settings/` group with its own `_layout`.**
  Tried and rejected: it collides with `(tabs)/settings` over the `/settings` path. The
  flat nested route names are the workaround, and the reason is commented in
  `app/_layout.tsx` so it does not get "cleaned up" later.
- **The default `Tabs` tab bar.** Rejected on design grounds (SF Symbols, warm palette,
  dark mode) and on layout grounds (the recording sheet docks directly above it, so the
  bar's height is a shared metric — `tabBarMetrics.ts`).

## Outcomes

- Every screen has a URL; deep links and notification taps route by path.
- Route transitions are automatically instrumented in Sentry.
- The `/settings` collision is a permanent structural constraint: **never add
  `app/settings/_layout.tsx` or `app/settings/index.tsx`.**
- Tab-bar logic is pure and covered (`tabBarUtils.ts`, `tabConfig.ts`) while the
  platform-specific `.tsx` renderers stay thin — the same split used everywhere else in
  the codebase.
- The recording sheet's "visible from every tab" behaviour is a consequence of where
  `RecordingProvider` sits in the route tree, not of anything inside the tab screens.

## Related

- [feature-pipeline-visibility](../intent/feature-pipeline-visibility.md)
- [feature-onboarding](../intent/feature-onboarding.md)
- [feature-privacy-controls](../intent/feature-privacy-controls.md)
- [feature-reminders](../intent/feature-reminders.md)
- [001-tech-stack](001-tech-stack.md)
- [010-error-monitoring-sentry](010-error-monitoring-sentry.md) — navigation
  instrumentation hangs off the router's container ref
- [012-design-system](012-design-system.md) — the tab bar consumes theme colors via
  `useTheme`
- [013-recording-surface](013-recording-surface.md) — why the recording provider wraps the
  tab navigator
- [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
