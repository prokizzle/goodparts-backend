# Feature: Subscription and Trial

## What

GoodParts is free to try for a fixed number of entries and paid after that.

**Free trial.** A new user can record and analyse their first five journal entries
without paying. The count is of entries actually submitted for analysis, not of
recordings started, and it does not reset.

**The gate.** Once the five free entries are used, tapping record does not start a
take — the upgrade screen appears instead. The check runs *before* the microphone
opens, so a blocked user never records audio that will be refused. If the app's local
count is stale and the entry is refused at submit time, the upgrade screen appears at
that point instead. The gate is checked ahead of any other recording prompt, so a
blocked user always sees the upgrade screen rather than some other dialog.

**Plans.** Three purchase options are offered: monthly, annual, and a one-time
lifetime purchase. Prices are shown in the user's local currency as supplied by the
store. The purchase button reads "Subscribe" for the recurring plans and "Get
Lifetime" for the one-time purchase, so a non-renewing purchase is never described as
a subscription.

**What a subscriber gets.** The upgrade screen states the offer as unlimited voice
entries, advanced IFS analysis, the full parts map, historical insights, and priority
support. The only limit the app itself enforces is the free-entry count: once
subscribed, recording and analysis are no longer gated. A separate per-day submission
limit exists on the server as an abuse control; the app treats reaching it as an
expected outcome to be shown to the user, not as an error to report.

**Restore.** A user who already bought on another device, or who reinstalled, can
restore their purchase from either the upgrade screen or Settings. Restore reports
honestly: if no active purchase is found it says so rather than implying success.

**Status and management.** Settings shows the current plan, the renewal date (or
"Lifetime" for the one-time purchase), and an "Active" badge while the entitlement is
live. A free user sees "Upgrade to unlock everything" and a Free badge on their
profile card; a subscriber sees a Plus badge. Tapping the subscription row opens the
store's own subscription management for a subscriber and the upgrade screen for
everyone else.

**Required disclosures.** The upgrade screen states that payment is charged to the
user's store account and that a subscription renews automatically unless cancelled at
least 24 hours before the period ends. It links to the privacy policy and the terms of
use.

**Degraded states.** If plans cannot be loaded, the upgrade screen says so and offers
a retry rather than showing an empty screen or a dead button. If purchasing is
unavailable entirely, it says purchases aren't available right now. A purchase the
user cancels themselves is not reported as a failure.

## Why

Analysis of an entry costs money on every submission, so an unlimited free tier is not
viable. Five entries is enough for a new user to see the app do its actual job —
transcribe a spoken entry, name the parts in it, and produce an insight — before being
asked to pay. Gating on entries rather than on time means the trial is spent on use,
not on the calendar; a user who journals once a month still gets the full trial.

Gating before the microphone opens rather than after submission avoids the worst
outcome: a user speaks a real, personal entry and is then told it cannot be kept.

Subscription revenue is the only revenue. The app carries no ads and sells no data,
which is stated to the user directly in the privacy screen — that promise is only
credible if the paid tier works.

## Acceptance Criteria

- A user with fewer than five submitted entries and no subscription can record and
  submit an entry without seeing the upgrade screen.
- A user with five or more submitted entries and no subscription sees the upgrade
  screen when they tap record, and no recording starts.
- A subscriber is never blocked by the entry count, whatever that count is.
- If the entry count check passes locally but the submission is refused for having no
  trial left, the upgrade screen is shown.
- The upgrade screen offers monthly, annual, and lifetime purchase options with local
  prices.
- The lifetime option's button never reads "Subscribe".
- Restoring with no active purchase reports that none was found; restoring with an
  active purchase unlocks the app and closes the upgrade screen.
- Settings shows the active plan and its renewal date, or "Lifetime" where there is no
  expiry.
- A free user's profile card reads "Free"; a subscriber's reads "Plus".
- A subscriber tapping the subscription row reaches store subscription management; if
  that cannot be opened, they are told where to manage it instead.
- Renewal and billing terms and links to the privacy policy and terms of use are
  present on the upgrade screen.
- When plans fail to load, the user gets an explanation and a retry control.
- Cancelling a purchase mid-flow produces no error message.

## Related

- [007 — IAP via RevenueCat](../decisions/007-iap-revenuecat.md) — how purchases,
  entitlements, and restore are implemented.
- [Voice journaling](feature-voice-journaling.md) — the surface the trial gate sits in
  front of.
- [Insights](feature-insights.md) — part of what the paid tier is sold on.
- [IFS parts](feature-ifs-parts.md) — the parts map named in the offer.
- [Onboarding](feature-onboarding.md) — where a new user's first free entries begin.

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
