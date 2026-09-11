# Pattern: Webhook Idempotency Guard

## Description
An inbound webhook handler evaluates a **single** "is this delivery still relevant?" predicate
*before* it branches on the delivery's outcome. Every status-writing branch — success and failure
alike — sits behind that one guard, so a duplicate delivery or a late delivery for a transcription
the entry has already moved past can never stomp state. When the guard fails, the handler
acknowledges with a 2xx (so the provider stops retrying) and performs only the idempotent cleanup.

The structural point is placement: the guard is deliberately *ahead of* the completed/error split
rather than duplicated inside each branch, so the two paths cannot drift into subtly different
idempotency rules over time.

Authentication is the other half of the same shape: the shared secret is checked at the very top of
the handler, in constant time, and fails closed when the configured secret is empty — so a
misconfigured deployment rejects everything rather than accepting everything.

## When to Use
- Any handler for a provider callback that may be delivered more than once (AssemblyAI transcript
  completion, RevenueCat subscription events).
- Any handler whose branches each write status: put the relevance check once, above the branch.
- Any endpoint whose only authentication is a shared secret echoed back by the provider.

## Pattern
1. **Authorize first.** Compare the presented header against the configured secret in constant
   time. Missing header or empty configured secret → reject.
2. **Reject inputs that can never succeed** (unparseable URL, missing or non-UUID `entry_id`) with
   a 4xx, so the provider drops the delivery instead of retrying a permanently invalid request.
3. **Read the current row**, then evaluate one boolean: is this entity still awaiting *this
   specific* external operation? Here that means `status === "transcribing"` **and**
   `transcript_provider_id === payload.transcriptId`.
4. **If the guard fails**, ack 2xx and run only the safe, repeatable cleanup (discard the remote
   transcript). Write nothing; enqueue nothing.
5. **Only past the guard**, branch on the delivery's status — and re-assert the same condition
   inside the write's own `UPDATE` predicate, because the guard read and the write happen on
   different connections and the reconciliation sweep can move the row in between.

## Example

`worker/src/index.ts` — the guard, with the reasoning that justifies its position:

```typescript
    // AssemblyAI may deliver the same webhook more than once (or, rarely, a stale
    // delivery for a transcription this entry has since moved past — e.g. a
    // superseded transcript_provider_id). Only a genuine, still-pending delivery
    // should be applied: the entry must still be waiting on THIS transcription.
    // Otherwise a duplicate/late delivery would stomp entries.status on an entry
    // that has already moved on — a completed redelivery would push an enriched
    // entry back to 'received' and re-enqueue entry_pipeline (a message claimJob
    // then silently drops because pipeline_jobs.status is already 'done',
    // permanently stranding the entry's displayed status), and an error redelivery
    // would flip a healthy 'received'/'enriched' entry to 'failed', destroying a
    // transcript the user already has. Both branches therefore sit BEHIND this one
    // guard — it is deliberately evaluated before the completed/non-completed split
    // so the two paths can never drift into subtly different idempotency rules. Ack
    // (2xx) so AssemblyAI stops retrying, and still discard the remote transcript —
    // that cleanup is idempotent and safe to repeat.
    const isAwaitingThisTranscription =
      entry.status === "transcribing" && entry.transcript_provider_id === payload.transcriptId;
    if (!isAwaitingThisTranscription) {
      await deleteTranscript(payload.transcriptId);
      return safeRespond(res, 200, "ignored");
    }
```

Why the guard sits ahead of the split: the two failure modes it prevents are *asymmetric*. A
duplicate `completed` delivery would resurrect an already-enriched entry to `received` and
re-enqueue enrichment for a job `claimJob` will silently drop, stranding the entry's displayed
status. A duplicate `error` delivery would flip a healthy entry to `failed` and destroy a
transcript the user already has. Duplicating the check inside each branch would make those two
protections independently editable — one could be relaxed without the other. Hoisting it makes
them one rule with one place to change.

`worker/src/index.ts` — the same condition is re-asserted inside the write, not merely trusted:

```typescript
    // It re-checks the isAwaitingThisTranscription condition inside its own UPDATE
    // predicate and returns false if the entry moved on between our read and the write
    // (the reconcile sweep can flip a long-pending entry to 'failed' in that window).
    // Nothing is written or enqueued in that case — ack like any other stale delivery.
    const applied = await completeTranscription(
      entryId,
      payload.transcriptId,
      text,
      config.queues.entryPipeline,
      { entry_id: entryId, user_id: entry.user_id },
    );
```

`worker/src/revenuecat.ts` — the shared-secret check both webhooks use, fail-closed and
constant-time:

```typescript
/**
 * Constant-time check of the configured Authorization header value. Hashing both
 * sides to a fixed length means even the secret's length never leaks via timing.
 * An empty configured secret fails closed (rejects everything).
 */
export function authorizeWebhook(header: string | undefined, secret: string): boolean {
  if (!secret || !header) return false;
  const h = crypto.createHash("sha256").update(header).digest();
  const s = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(h, s);
}
```

`worker/src/index.ts` — RevenueCat's handler applies it as its first statement, before reading the
body:

```typescript
async function handleRevenueCatWebhook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {}); // a write to a dead socket must not crash the process
  if (!authorizeWebhook(req.headers.authorization, config.revenueCatWebhookSecret)) {
    return safeRespond(res, 401);
  }
```

`worker/src/index.ts` — the transcription handler checks the same way, against the header constant
imported from the submitting module so the two sides cannot drift:

```typescript
  const header = req.headers[WEBHOOK_AUTH_HEADER];
  if (!authorizeWebhook(Array.isArray(header) ? header[0] : header, config.transcriptionWebhookSecret)) {
    return safeRespond(res, 401);
  }
```

## Files Using This Pattern
- `worker/src/index.ts` — `handleTranscriptionWebhook` holds the `isAwaitingThisTranscription`
  guard ahead of the completed/error split; `handleRevenueCatWebhook` and `handleBackfill` each
  authorize with `authorizeWebhook` as their first statement.
- `worker/src/revenuecat.ts` — `authorizeWebhook`, the constant-time, fail-closed shared-secret
  comparison shared by all three endpoints.
- `worker/src/db.ts` — `completeTranscription` and `failTranscription` both re-assert the guard
  (`status = 'transcribing'` and the matching `transcript_provider_id`) inside their own `UPDATE`
  predicates and return `false` when it no longer holds; `completeTranscription` pairs the entry
  write with the `pgmq.send` in one transaction, `failTranscription` pairs the entry write with the
  `pipeline_jobs` failure write.
- `worker/src/assemblyai.ts` — exports `WEBHOOK_AUTH_HEADER`, the single constant registered at
  submission time and read back at delivery time.

## Related
- [Decision: Async Audio Transcription](../../decisions/004-async-audio-transcription.md)
- [Decision: Webhook Retry Semantics](../../decisions/012-webhook-retry-semantics.md)
- [Feature: Voice Journaling](../../intent/feature-voice-journaling.md)
- [Feature: Subscription and Trial](../../intent/feature-subscription-and-trial.md)
- [Anti-Pattern: Non-Terminal Status Treated as Failure](../anti-patterns/non-terminal-status-treated-as-failure.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
