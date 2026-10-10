# Feature: Subscription and Trial

## What

Every new user gets a free trial of the product's AI analysis, measured as a fixed
number of journal entries that were actually analysed successfully. Entries that fail
to be analysed do not consume trial allowance. An entry that is still being analysed is
held against the allowance when another is submitted, so sending several before any
finishes cannot get past it. Once the trial allowance is used up, a
user must hold an active paid subscription for further entries to be accepted for
analysis; without one they are turned away with a distinct, recognisable outcome so
the app can present its paywall rather than a generic error.

Paid status follows what the user actually did in the platform app store. Purchases,
renewals, plan changes, un-cancellations, pauses, cancellations, refunds, billing
failures, and expiries are all reflected automatically without the user doing anything
in the app. A user in a billing grace period keeps access. An ordinary cancellation
keeps access until the paid term runs out; a refund revokes it immediately. Paid access
also lapses on its own once the stored term ends, so a user who cancelled does not stay
entitled forever just because a lapse notification never arrived.

Alongside the trial and subscription gate, a daily cap on entries applies to everyone,
paid or not, as a ceiling on runaway usage.

Subscription state and trial usage are entirely server-owned. A user can read their own
status but cannot set it, and cannot alter how much of their trial they have consumed.

One operational exception (GOO-1019): while the `paywall` kill switch is off, every account gets
past the trial, whether or not it has used its allowance. The server skips the check and the app
skips its paywall, so entries keep saving while the paywall or the store is broken. The daily
cap still applies.

## Why

The product's core value — turning a journal entry into analysis, parts, forecasts and
prompts — costs real money per entry. The trial exists so a new user can experience that
value before being asked to pay, and the paid gate exists so continued use funds itself.
Measuring the trial in *successful* analyses rather than attempts means a user is never
charged trial allowance for a failure that was not their fault, which keeps the first
experience of the product fair.

Reflecting store purchases automatically is what makes paying feel instant: someone who
buys a subscription expects the app to work immediately, and someone whose card fails
expects a grace window rather than a locked door. Equally, entitlement has to end when
payment ends, or the business quietly gives the product away.

The two integrity guarantees exist because both failure modes are expensive. If a user
could grant themselves paid status or reset their own trial counter, the paywall would be
decorative. If a payment event could be silently dropped, a paying customer would lose
access they had already bought — the single worst support outcome for a subscription
product — so an event that cannot be applied yet is retried rather than discarded.

## Acceptance Criteria

- [x] A brand-new user can have entries analysed without paying, up to a fixed free-trial
      allowance.
- [x] Only an entry that completes analysis successfully counts against the trial
      allowance; an entry that fails does not consume it.
- [x] Entries still being analysed are held against the allowance when a new entry is
      submitted, so several entries sent back to back cannot all pass it; an entry that
      fails stops being held.
- [x] Once the trial allowance is exhausted, a user without paid access is refused with a
      distinct outcome the app can tell apart from other failures, so it can show the
      paywall.
- [x] A user with active paid access is not subject to the trial allowance.
- [x] A user whose payment is failing but who is inside the billing grace period keeps
      access.
- [x] Paid access lapses by itself once the stored subscription term has passed, even if
      no expiry notification is ever received; a subscription with no end date does not
      lapse.
- [x] A refund revokes access immediately, while an ordinary cancellation leaves access
      intact until the already-paid term ends.
- [x] A purchase made before the user signed in still lands on the right account once the
      store identity and the app account are linked.
- [x] When an entitlement is transferred between accounts, the account it came from loses
      access and the account it went to gains it.
- [x] A user cannot set their own subscription status, expiry date, or trial usage; those
      are server-managed and read-only to the user.
- [x] A payment notification that arrives out of order cannot overwrite newer subscription
      state, and a duplicate delivery does not change the outcome.
- [x] A payment notification that cannot be applied yet — for example one that arrives
      before the account itself exists — is retried rather than dropped.
- [x] A payment notification for an identity that can never correspond to a real account
      is skipped without blocking the rest of the same delivery.
- [x] Every user, paid or trial, is subject to a daily entry cap, and an attempt that is
      refused does not consume any of that day's allowance.

## Related

- [Project Intent](project-intent.md)
- [Decision: Database as Authority](../decisions/002-database-as-authority.md)
- [Decision: Fail-Closed Configuration](../decisions/007-fail-closed-configuration.md)
- [Decision: Webhook Retry Semantics](../decisions/012-webhook-retry-semantics.md)
- [Decision: Server-Side Kill Switches](../decisions/034-server-side-kill-switches.md)
- [Pattern: Webhook Idempotency Guard](../knowledge/patterns/webhook-idempotency-guard.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
