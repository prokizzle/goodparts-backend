# Feature: Journal Entry Capture

## What

A user writes a reflection in their own words and submits it as a journal entry.
The entry is saved privately to that user's journal and immediately begins being
analyzed in the background.

The moment an entry is accepted it exists as a real, visible item in the user's
journal — it does not wait for analysis to finish before appearing. While the
analysis runs, the entry shows where it currently is in that process, and the
display updates on its own as the entry moves forward, without the user having to
refresh or reopen anything.

Submission is deliberately gated rather than unlimited:

- An empty or whitespace-only reflection is rejected — there is nothing to
  analyze. New text submissions and retries of failed entries need at least five
  words. Replaying an already accepted entry still returns that entry.
- A user who has used up their free introductory entries and does not have an
  active subscription is refused with a distinct explanation, so the app can show
  them how to continue rather than a generic error.
- Every user, subscribed or not, has a daily ceiling on how many entries they can
  record. Hitting it produces its own distinct explanation ("try again tomorrow")
  rather than being confused with the subscription case. A rejected attempt does
  not consume any of the user's allowance.

An entry can also be recorded as an answer to a suggestion the app made. When a
user writes in response to one of those suggestions, the entry and the suggestion
are linked: the suggestion is marked answered and stops being offered, and the
analysis of that entry knows what the user was responding to.

## Why

Journaling only works if capture is frictionless. The moment a user finishes
writing, they need to feel the entry is *safe* — recorded, theirs, and not at risk
of being lost while something processes it. Anything that makes a user wonder
"did that save?" costs entries, and entries are the entire substance of the
product.

Showing live progress rather than a blank spinner sets an honest expectation:
the app is doing real work on the reflection, that work takes a moment, and the
user can leave and come back. It converts waiting from an anxiety into a signal
of value.

The gates exist for two different business reasons that must stay
distinguishable to the user. The trial limit is the conversion moment — it should
lead to an offer, not to a dead end. The daily cap is a cost ceiling that
protects the business from a single runaway account, and it should read as a
temporary boundary, not as a payment demand. Collapsing them into one error would
either scare paying users or leak away conversions.

Letting an entry answer a suggestion closes the loop between what the app asks
and what the user says, so the app's follow-ups feel like a conversation rather
than an unrelated stream of tips.

## Acceptance Criteria

- [x] A user can write a text reflection and submit it as a journal entry.
- [x] A submitted entry is private to its author and never visible to any other user.
- [x] A submitted entry appears in the user's journal immediately, before analysis
      has finished.
- [x] The entry's progress through analysis is visible and updates on its own,
      without the user refreshing or reopening the app.
- [x] Submitting an empty or whitespace-only reflection is rejected.
- [x] A user who has exhausted their free introductory entries without an active
      subscription is refused with a message distinct from the daily-limit message.
- [x] Every user is subject to a daily maximum number of entries, and exceeding it
      produces a "try again later" refusal distinct from the subscription refusal.
- [x] A refused submission does not consume any of the user's remaining allowance.
- [x] A user can record an entry as an answer to a suggestion the app offered them.
- [x] A suggestion answered by an entry is marked answered and is no longer
      offered to the user.

## Related

- [Project Intent](project-intent.md)
- [Decision: Database as Authority](../decisions/002-database-as-authority.md)
- [Decision: Queue Architecture](../decisions/003-queue-architecture.md)
- [Decision: Additive Migrations](../decisions/006-additive-migrations.md)
- [Pattern: Security-Definer RPC](../knowledge/patterns/security-definer-rpc.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
