# Decision: Ack-vs-Retry Discipline on Inbound Webhooks

## Context

The worker exposes two inbound webhook endpoints in `worker/src/index.ts`: RevenueCat
subscription events and AssemblyAI transcription completions. Both senders retry on 5xx.
That makes the response status code a control signal, not decoration — it decides whether
the sender comes back.

Getting it wrong fails in both directions:

- Acking a transient database error drops a paid subscription update permanently.
- Returning 5xx for a request that can never succeed — a malformed URL, an `entry_id` that
  is not a UUID, a test event — invites the sender to retry it forever, burning the endpoint
  on a delivery with no possible outcome.

Both handlers therefore classify every failure as permanent or transient before choosing a
status.

## Decision

**Answer 2xx for anything permanently unprocessable so the sender stops. Answer 5xx only for
transient failures worth retrying.**

The rule is stated at the top of the RevenueCat handler:

```ts
/**
 * RevenueCat subscription webhook: verify the shared secret, map the event to a
 * subscription_status, and persist it (so submit_entry's gate lets payers past
 * the trial). Acks (2xx) anything not worth retrying; 5xx only on transient DB
 * errors so RevenueCat retries those.
 */
```

Concrete classifications currently in the code:

**RevenueCat — invalid UUID is permanent, foreign-key violation is transient.**

```ts
      const code = (err as { code?: string }).code;
      // Invalid uuid → permanent (can't be a real user); skip it, keep going.
      if (code === "22P02") {
        console.warn(`revenuecat webhook: skip ${u.appUserId} (${code})`);
        continue;
      }
      // Everything else — incl. FK (23503: the auth user may not exist YET, a
      // create/purchase race) — 5xx so RevenueCat retries rather than dropping a
      // paid subscription update.
      console.error("revenuecat webhook: db error", code, (err as { message?: string }).message);
      return safeRespond(res, 500);
```

The distinction is temporal. Postgres `22P02` (invalid text representation) means the
`app_user_id` is not a UUID at all, and Supabase uids are UUIDs — no amount of waiting turns
it into a real user, so the update is skipped and the loop continues to the remaining
updates. Postgres `23503` (foreign key violation) means the uid is well-formed but no such
`auth.users` row exists *yet*, which is exactly what a purchase-before-login race looks like;
a retry a moment later succeeds, so it gets a 500.

**RevenueCat — unknown and TEST events are acked as ignored.**

```ts
  const updates = mapEventToUpdates(event, Date.now());
  if (updates.length === 0) {
    // TEST / unknown type / anonymous-only event → nothing to apply. Ack so
    // RevenueCat doesn't retry.
    return safeRespond(res, 200, "ignored");
  }
```

`mapEventToUpdates` in `worker/src/revenuecat.ts` returns no updates for these cases by
design — `default:` in `statusForType` carries `// TEST and any future/unknown type → no
status change.`, and the function doc adds "Unknown/TEST types and un-resolvable
(anonymous-only) events yield none." A malformed body is a 400 for the same reason: it is
the caller's error and cannot be fixed by resending.

**AssemblyAI — a malformed request target is 400, not 500.**

```ts
  // A malformed request-target makes the URL constructor throw. Unhandled, that
  // rejection surfaces as a 500 through the caller's .catch, and AssemblyAI retries a
  // 5xx — so a permanently invalid URL would be retried forever. It is a client error,
  // not a server one: answer 400 so the delivery is dropped.
  let entryId: string | null;
  try {
    entryId = new URL(req.url ?? "", "http://localhost").searchParams.get("entry_id");
  } catch {
    return safeRespond(res, 400, "invalid url");
  }
```

**AssemblyAI — a non-UUID `entry_id` is 400, checked before any work.**

```ts
  // entries.id is a uuid, so a malformed entry_id makes the getEntry below raise
  // Postgres 22P02. That lands in the catch, which answers 500 — and AssemblyAI retries
  // 5xx, so a permanently invalid id would be redelivered forever. It can never become
  // valid, so reject it here as the client error it is. Checked BEFORE reading the body
  // for the same reason the auth check is: no work for a request that cannot succeed.
  if (!isUuid(entryId)) return safeRespond(res, 400, "invalid entry_id");
```

The remaining AssemblyAI branches all resolve to 2xx for the same reason: the entry vanished
(`200, "entry not found"`), the delivery is a duplicate or stale (`200, "ignored"`), the
status is non-terminal (`200, "pending"`), the terminal failure was recorded (`200,
"ignored"`), or the guarded write found the entry had already moved on (`200, "ignored"`).
Only the outer `catch` — an unexpected database or provider error — returns 500.

## Rationale

The controlling asymmetry is written into the code comments above: a 5xx is a request to try
again, and a request that can never succeed must never be given one. `worker/src/index.ts`
names the specific hazard twice for AssemblyAI — "a permanently invalid URL would be retried
forever" and "a permanently invalid id would be redelivered forever."

In the other direction, a paid subscription update is not recoverable by any other mechanism.
The RevenueCat comment makes the priority explicit: 5xx "so RevenueCat retries rather than
dropping a paid subscription update." Where transcription has a scheduled reconciliation
sweep as a second chance (see
[Decision: pg_cron Reconciliation Sweep](013-scheduled-reconciliation.md)), subscription
state has only the webhook — so the default for anything ambiguous there is retry.

The `22P02` / `23503` split also explains why RevenueCat's permanent case uses `continue`
rather than returning: a single event can map to several updates (a `TRANSFER` revokes each
donor uid and activates the recipient), and one unusable uid in that set must not discard the
usable ones. The response reports how many applied: `return safeRespond(res, 200,
JSON.stringify({ applied }))`.

Checking the cheap permanent rejections before reading the body is deliberate — "no work for
a request that cannot succeed" — and matches the auth check, which comes first in both
handlers via `authorizeWebhook` (fail-closed on an empty configured secret, constant-time
comparison).

## Alternatives Considered

- **Letting the malformed-URL and non-UUID cases fall through to the generic catch.** This
  is what the code did before the guards were added; both comments describe that prior
  behavior and why it was wrong: the throw "surfaces as a 500 through the caller's `.catch`,
  and AssemblyAI retries a 5xx."
- **Treating a foreign-key violation as permanent, like the invalid UUID.** Rejected in the
  comment — `23503` can mean "the auth user may not exist YET, a create/purchase race."
- **Returning 5xx for a non-terminal AssemblyAI status so it comes back later.** Rejected;
  that branch acks and mutates nothing, deferring to the reconciliation sweep. See
  [Anti-Pattern: Non-Terminal Status Treated as Failure](../knowledge/anti-patterns/non-terminal-status-treated-as-failure.md).

Beyond those, alternatives not documented in the existing codebase.

## Outcomes
Outcomes to be documented as the project evolves.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Voice Journaling](../intent/feature-voice-journaling.md)
- [Feature: Subscription and Trial](../intent/feature-subscription-and-trial.md)
- [Decision: Async Audio Transcription](004-async-audio-transcription.md)
- [Decision: pg_cron Reconciliation Sweep for Lost Callbacks](013-scheduled-reconciliation.md)
- [Pattern: Webhook Idempotency Guard](../knowledge/patterns/webhook-idempotency-guard.md)
- [Anti-Pattern: Non-Terminal Status Treated as Failure](../knowledge/anti-patterns/non-terminal-status-treated-as-failure.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
