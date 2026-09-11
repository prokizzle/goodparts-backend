# Feature: Usage and Cost Observability

## What

An internal, operator-facing capability — not something any user of the app sees or can
reach. It exists for the people who run the product.

Every AI model call the product makes while processing a journal entry is recorded: which
stage of processing it served, which model was asked for, which upstream provider actually
answered, how many tokens went in and came out, what the call actually cost, how long it
took, and when it happened. Where the call can be tied to a specific entry and user, that
is recorded too; where it cannot, the call is still recorded rather than dropped.

From that record, operators can answer questions like "what did the analysis stage cost
last week", "which stage is the most expensive", and "did swapping the model for this
stage actually make it cheaper" — totalled by stage and by model over any time window.

Recording is deliberately subordinate to the user's work: it is a side observation, never
a step the user's entry depends on. If recording fails for any reason, the entry still
finishes.

## Why

The product's unit economics are AI cost per journal entry, and that is the number the
trial length, the daily cap, and the subscription price all rest on. Without a measured
record, every one of those decisions is a guess, and a model change that quietly triples
the cost of one stage would go unnoticed until the bill arrived.

Model choice in particular is a recurring decision, not a one-off. New models appear
constantly, each claiming to be cheaper or better. Recording real per-call cost and
latency in production means a swap can be judged on what it actually did to spend and
speed, rather than on vendor claims or a general impression — the same reason offline
quality comparisons exist, applied to the money side.

Recording is best-effort by design because the priority ordering is not close: a user
waiting on their journal entry must never be made to fail by a bookkeeping problem. Cost
data is valuable; the user's entry is the product.

The data is operator-only because per-call usage would reveal how the product works
internally and, in aggregate, something about how heavily an individual uses it. It has no
value to a user and some risk, so nobody using the app can read it.

## Acceptance Criteria

- [x] Every model call made while processing entries is recorded with the stage it served,
      the model requested, the provider that answered, token counts, actual cost, and
      latency.
- [x] Each record carries the time it happened, so cost can be examined over an arbitrary
      window.
- [x] Operators can total calls, tokens, and spend grouped by stage and by model for a
      chosen period, and rank the result by spend.
- [x] A model change can be judged against measured production cost rather than an
      estimate.
- [x] A call that cannot be attributed to a stage, entry, or user is still recorded, with
      the unknown parts left blank, rather than being discarded.
- [x] A call for which the provider reports no cost or token figures is still recorded.
- [x] If recording a call fails, the user's entry is processed and completed anyway — the
      failure is noted for operators and goes no further.
- [x] No user of the app can read this data, including the user whose own entry produced
      the call.
- [x] When a user deletes their account, the usage records attributed to them are removed
      with it.

## Related

- [Project Intent](project-intent.md)
- [Decision: LLM Provider Routing](../decisions/005-llm-provider-routing.md)
- [Decision: LLM Cost Observability](../decisions/009-llm-cost-observability.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
