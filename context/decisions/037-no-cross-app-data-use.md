# 037 — One shared sign-in, no cross-app data use, consent before any feature that combines it

**Status: Accepted 2026-10-30** (GOO-850, Nick). Amends [021](021-phone-otp-login-shared-identity.md)
Q2 ("Cross-app linking needs explicit, separate consent at link time"). Applies to every app on
this backend: GoodParts, BecomingOne, Shanks Awareness and Simple Rituals.

## Context

021 kept one `auth.users` row per person across the apps (D1). Its adopted position Q2 treated
linking a second app to an existing identity as a use that is not "necessary", so it needed
explicit consent at link time, separate from other consent, including for existing users. GOO-850
was the build: a server-checked consent step the first time a uid signs in to a second app, in a
shared component in all four apps.

On 2026-10-08 Nick dropped the link-time step, taking the recommendation in the bead's comments.
The apps share a sign-in but use no data across apps, so there was nothing for link-time consent to
cover. Three things had to be true first, and are now:

- Sentry gets no raw Supabase uid from any app (GOO-1016).
- PostHog's analytics id is issued per app, not per account (GOO-1017).
- No vendor can join one person across the apps through an identifier we send (GOO-1018). Its two
  findings are SIM-249 (RevenueCat, latent) and GOO-1044 (one Google web client; disclosed on the
  subprocessors page).

Today no shipped release shares an account with GoodParts. Simple Rituals is the planned second
app: its release bundles still sign in with Firebase (`apps/simplerituals/src/backend/flags.ts`
keeps Supabase to development builds), and it joins the shared account in a later release.
BecomingOne and Shanks Awareness have no sign-in: each uses its own anonymous account and keeps
practice data on the phone.

## Decision

- **Keep the shared sign-in.** One account per person, as 021 D1 and 022 have it.
- **No cross-app data use.** Each app reads and writes only its own data. No backend job, admin
  tool or support path reads one app's data to serve another.
- **No link-time consent.** Signing in to a second app with the same account asks nothing extra.
- **A future cross-app feature asks first.** A feature that uses data saved in one app inside
  another ships with all of these, in the same change:
  - its own consent kind in `consent_disclosures` and `consents`, recorded per (uid, app) with the
    wording version and timestamp (GOO-836's ledger, `20261002000001_consent_ledger.sql`);
  - a server-side check of that consent before the first cross-app read, never only a client gate;
  - a decline that leaves the apps working apart, recorded like a grant;
  - policy copy naming the feature and the apps, replacing the promise below.
- **The policies say so** (copy Nick approved 2026-10-30): the GoodParts privacy policy and
  consumer health policy (goodparts-web) say a shared account does not combine data, each app
  uses only its own, and we ask in the app before any feature does. goodparts-web's PRODUCT.md no
  longer forbids the claim. Simple Rituals' privacy policy (feeling-mindful-website) gets the same
  sentence with the release that moves Simple Rituals to the shared account; it still signs in
  with Firebase (held per Nick 2026-10-30, goodparts-2sl).

## Consequences

- The policy copy describes practice. The server does not yet stop it: 022's per-app policies
  still admit a token with no `app` claim until GOO-857 enforces them. Nick accepted shipping the
  copy before then (2026-10-30). The copy must not claim a technical barrier until GOO-857 ships.
- Nothing is built for consent now: no UI, migration or consent kind. YAGNI until a cross-app
  feature exists.
- Anyone proposing a cross-app feature starts here. It is a policy change as well as a code change.

## Related

- [021 — Phone OTP login and one shared identity](021-phone-otp-login-shared-identity.md)
- [022 — App-scoped sessions](022-app-scoped-sessions.md)
