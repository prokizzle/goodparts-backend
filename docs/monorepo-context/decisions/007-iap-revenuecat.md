# 007 — In-App Purchases via RevenueCat

## Context

GoodParts is free for the first five submitted entries and paid after that (see
[feature-subscription-and-trial](../intent/feature-subscription-and-trial.md)). That
puts three requirements on the purchase layer:

1. **Two stores, one codebase.** The same purchase flow has to work against StoreKit on
   iOS and Google Play Billing on Android, from one React Native surface.
2. **Entitlement has to be readable server-side.** The trial gate is enforced in the
   `submit_entry` RPC, not only in the app, so the backend needs to know whether a user
   is a subscriber. That means purchase events must arrive at the backend keyed by the
   same user id the rest of the data is keyed by.
3. **Restore has to be real.** Users reinstall and change devices; an entitlement that
   only exists in local state is not an entitlement.

Building that directly on StoreKit and Play Billing means writing and operating receipt
validation, subscription state machines (renewal, grace period, billing retry, refund,
upgrade/downgrade proration), and two sets of server-to-server notification handlers —
for a one-developer product whose actual subject is IFS journaling.

## Decision

Use **RevenueCat** (`react-native-purchases ^10.2.0`) as the purchase and entitlement
layer on both platforms. The integration lives in `src/revenuecat/`:

| File | Role |
|---|---|
| `config.ts` | `ENTITLEMENT_ID`, `PRODUCT_IDS`, `configureRevenueCat()`, `identifyRevenueCatUser()` |
| `resolveApiKey.ts` | Pure API-key resolution (platform + dev fallback) |
| `errors.ts` | Pure classification of the SDK's thrown values |
| `loadPaywallProducts.ts` | Non-throwing catalog fetch + retry schedule |
| `provider.tsx` | React context: bootstrap, identify, purchase, restore, retry |

**One entitlement, three plans.** `ENTITLEMENT_ID` is the literal string
`'GoodParts Pro'`. Everything in the app that asks "is this user paid?" resolves to
`customerInfo.entitlements.active['GoodParts Pro']?.isActive` — exposed once as `isPro`
on the provider context. Monthly and annual product identifiers are pinned in
`PRODUCT_IDS` (`com.feelingmindful.goodparts.annual`, `…monthly`) because they are
fetched directly via `Purchases.getProducts`; the lifetime plan is sold through the
RevenueCat offering and is recognised by the label/CTA helpers in
`src/components/paywallCopy.ts` (`packageTypeLabel`, `ctaLabel`) rather than by a
hard-coded identifier.

**Key resolution is a pure function, called late.** `resolveRevenueCatApiKey` takes
`{ isDev, iosKey, androidKey, platform }` and returns a key or throws with the exact
missing env var name (`EXPO_PUBLIC_REVENUECAT_APPLE_API_KEY` /
`EXPO_PUBLIC_REVENUECAT_GOOGLE_API_KEY`). In `__DEV__` with no env keys it returns a
RevenueCat **test-store key**, so a dev client built without secrets still boots and can
exercise the paywall. `configureRevenueCat()` calls it *inside* the function body rather
than at module import, because the production throw has to land inside the provider's
`try/catch` — resolving at import time would fail during module evaluation and white-screen
the app before any error boundary exists.

**Identity is aliased to our uid.** `identifyRevenueCatUser(uid)` calls
`Purchases.logIn(uid)` so RevenueCat's `app_user_id` equals the app's user id, which is
the join key the backend uses when writing subscription status from RevenueCat webhooks.
The provider de-duplicates this: a `logIn` already in flight for the same uid is awaited
rather than re-issued, and `ensureIdentified()` runs before every purchase so a user who
buys before the identify effect settles still gets the purchase attributed to their uid.

**Thrown values are classified, not blanket-reported.** RevenueCat rejects with plain
objects, not `Error` instances, so `errors.ts` reads a message off any shape and exposes
three predicates:

- `isPurchaseUserCancelled` — user backed out; not a failure, not reported.
- `isBillingNotAllowedError` — Play Billing unavailable (non-GMS Android device); a
  permanent platform limitation, breadcrumb only.
- `isRevenueCatConfigurationError` — the SDK's ConfigurationError, which is the *expected*
  state of a `__DEV__` build on the test key with no test-store products. Suppressed only
  when `__DEV__`; the same error in production still reaches Sentry.

**Catalog loading cannot fail the bootstrap.** `loadPaywallProducts()` fetches offerings
and direct products in separate `try` blocks and never throws — the paywall can render
from either source. The provider retries an empty/failed load on
`PRODUCT_RETRY_DELAYS_MS = [5s, 30s, 120s]` behind a monotonic generation token (so a
"Try Again" tap invalidates any in-flight cycle and stale timer), and captures **one**
Sentry warning at exhaustion rather than one per attempt. A failed catalog load never
sets the provider-level `error`, because `configure` succeeding means purchase, identify
and restore all still work.

The paywall screen itself is hand-built (`src/components/PaywallView.tsx`) against the
provider's context. `react-native-purchases-ui` was declared in `package.json` without a
single import; GOO-503 removed it (2026-08-20) — adopting RevenueCatUI's prebuilt paywall
in place of `PaywallView` remains an open product choice, and a re-add must land together
with the import that uses it (`packageDependenciesContract.test.ts` pins the absence).

## Rationale

- **The subscription state machine is the expensive part, and it is not our product.**
  Renewal, grace period, billing retry, refund, and cross-platform restore are where
  IAP bugs actually live. RevenueCat owns that state and exposes it as one boolean
  (`isPro`) plus a `CustomerInfo` snapshot.
- **`app_user_id` aliasing gives the backend the entitlement for free.** Because
  `logIn(uid)` runs before any purchase, RevenueCat's webhook payload carries our user id,
  and the server-side trial/subscription check needs no receipt handling of its own.
  This is what makes the client-side gate in `src/data/trial.ts` a *pre-check* rather than
  the enforcement point.
- **A dev fallback key keeps the paywall reachable without secrets.** Onboarding a build
  environment (or running a dev client from a fresh checkout) does not require production
  RevenueCat keys. The trade is that a production build with missing keys must fail
  loudly, which is why the non-`__DEV__` branch throws with the env var name instead of
  degrading silently.
- **Classifying errors is what keeps Sentry usable.** User cancellations and non-GMS
  devices are high-volume and carry no signal. Suppressing them by predicate — rather than
  by turning off reporting for the module — keeps genuine production misconfiguration
  (bad key, missing live products) visible. See
  [010-error-monitoring-sentry](010-error-monitoring-sentry.md).
- **Products propagate slowly.** Newly created App Store Connect products are not fetchable
  for hours after creation, and the SDK throws configuration errors until they are. Treating
  an empty catalog as retryable rather than fatal is what stops a transient store state from
  disabling purchases until the next app launch.
- **A hand-built paywall.** Rationale for not adopting RevenueCat's own paywall UI is not
  documented in the codebase; inferred from implementation, the screen carries app-specific
  copy, theming via `useTheme`, and the required disclosure links, which the custom view
  expresses directly.

## Alternatives Considered

- **Raw StoreKit 2 + Google Play Billing.** No third-party dependency and no per-revenue
  fee. Rejected: it requires implementing and operating receipt validation, two sets of
  server-to-server notifications, and two subscription state machines, then keeping them
  correct through store policy changes — a large permanent cost for a solo developer, and
  all of it off the product's critical path.
- **`expo-in-app-purchases` / a thin RN billing wrapper.** Wraps the store APIs but stops
  at the transaction; entitlement state, cross-platform restore, and webhooks would still
  have to be built. Rejected for the same reason as raw StoreKit.
- **A competing subscription platform (Adapty, Qonversion).** Comparable feature surface.
  Rationale for choosing RevenueCat over them specifically is not documented in the
  codebase; inferred from implementation, `react-native-purchases` is the most widely used
  option in the Expo/React Native ecosystem and ships a maintained Expo config plugin path.
- **Server-side entitlement only (validate receipts in the Cloud Run worker).** Would remove
  the client SDK but not the store integrations, and would leave the app unable to answer
  "is this user paid?" while offline or before the first sync.

## Outcomes

- `isPro` is the single entitlement read in the app; `RecordingProvider` combines it with
  the backend's `subscriptionStatus` (`active` / `inGracePeriod`) so a user is unblocked by
  either source.
- A missing production key is a loud, named failure at provider bootstrap rather than a
  silent no-purchases build.
- The pure parts — `resolveApiKey.ts`, `errors.ts`, `loadPaywallProducts.ts` — are covered
  by tests in `src/revenuecat/__tests__/`; `provider.tsx` is not, since `.tsx` is outside
  the coverage scope, and `config.ts` is explicitly excluded because it touches the SDK at
  call time. This is the [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md)
  split, applied to purchases. See [011-testing-strategy](011-testing-strategy.md).
- Sentry events from this module are tagged `module: 'revenuecat'` with a `phase`
  (`bootstrap` / `identify` / `purchase` / `restore` / `refresh`), so purchase failures are
  separable from bootstrap failures without reading stack traces.
- The RevenueCat dashboard (entitlement, offerings, products) is configuration that lives
  outside this repository. `ENTITLEMENT_ID` and `PRODUCT_IDS` are the only points where the
  two must agree, and a mismatch surfaces as an empty paywall rather than a crash.

## Related

- [feature-subscription-and-trial](../intent/feature-subscription-and-trial.md) — the
  user-facing behaviour this decision implements
- [001-tech-stack](001-tech-stack.md) — `react-native-purchases` is one of the native
  modules the dev-client workflow has to carry
- [004-backend-supabase-over-firebase](004-backend-supabase-over-firebase.md) — where the
  webhook-written subscription status lands
- [010-error-monitoring-sentry](010-error-monitoring-sentry.md) — the reporting policy the
  error predicates implement
- [011-testing-strategy](011-testing-strategy.md) — why the provider is untested and the
  helpers are not
- [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
