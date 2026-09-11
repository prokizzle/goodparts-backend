# Pattern: Idempotent Queue Consumer

## Description
Queue messages in this system can be delivered more than once. A consumer therefore never assumes
"I am seeing this message for the first time". Every consumer follows the same three-step shape:

1. **Claim** the job — a conditional `UPDATE` on `pipeline_jobs` that returns a row only when the
   job is not already terminal. No row returned means the work is finished; skip.
2. **Detect already-done work** from the *state of the row*, not from a delivery counter — and
   return a success status so the message gets archived rather than retried.
3. **Only then act**, ordering the writes so that whatever happens first makes a retry cheaper and
   safer, never more destructive.

Alongside this, a consumer must distinguish a *retryable* failure from a *poison by construction*
message. A payload whose `entry_id` is not a UUID can never succeed — the query would raise
Postgres `22P02` and the message would be left unarchived and redelivered forever — so it is
archived immediately instead.

## When to Use
- Writing or changing any drain loop over a PGMQ queue in the worker.
- Any handler that can be invoked twice for the same entry (queue redelivery, provider webhook
  retry, a Cloud Run instance recycling between a database write and the archive call).
- Any place that accepts an externally supplied identifier before using it in a query against a
  `uuid` column.

## Pattern
- Claim first: `claimJob(entryId)` sets `status = 'running'`, bumps `attempt`, and returns the row
  only `where status not in ('done', 'failed')`. A `null` return is "already done → skip".
- Derive "already done" from durable columns the previous attempt wrote. In the transcription
  path, a cleared `audio_path` **plus** a set `transcript_provider_id` is the signature of a
  successful earlier submission; treating the null `audio_path` alone as "audio missing" would
  fail a healthy in-flight entry.
- Return `"done"` for an already-done redelivery so the caller archives the message *without*
  re-doing the external work and *without* touching entry or job status.
- Persist the durable marker **before** the irreversible step (write `transcript_provider_id` and
  clear `audio_path` before deleting the stored audio object), so a crash in between leaves a
  retry with less to do, not an unrecoverable state.
- Validate an externally supplied id with `isUuid` at the top of the loop body and archive the
  message if it fails — there is no row to mark, and it can never become valid.
- Leave the message unarchived only for genuinely unexpected errors, so visibility-timeout expiry
  redelivers it.

## Example

`worker/src/db.ts` — the claim itself is the idempotency primitive:

```typescript
export async function claimJob(entryId: string): Promise<{ attempt: number } | null> {
  const rows = await sql<{ attempt: number }[]>`
    update public.pipeline_jobs
    set status = 'running', attempt = attempt + 1, updated_at = now()
    where entry_id = ${entryId} and status not in ('done', 'failed')
    returning attempt
  `;
  return rows[0] ?? null;
}
```

`worker/src/pipeline.ts` — the plain "already done" skip in `processEntry`:

```typescript
export async function processEntry(
  entryId: string,
  userId: string,
  stages: Stage[] = ENTRY_STAGES,
): Promise<ProcessResult> {
  const claim = await claimJob(entryId);
  if (!claim) return { status: "skipped" }; // already done

  const entry = await getEntry(entryId);
  if (!entry) return { status: "skipped" }; // entry deleted
```

`worker/src/pipeline.ts` — the sharper transcription case, where the reasoning *is* the pattern:

```typescript
  const info = await getEntryAudio(entryId);
  if (!info?.audioPath) {
    // audio_path is cleared as the LAST step of a successful submission
    // (below, right before the object is deleted) — so a null audio_path does
    // NOT always mean "never submitted". If transcript_provider_id is set, an
    // earlier attempt already submitted this audio to AssemblyAI, and we are
    // seeing a REDELIVERY: archiveMessage failed, or the Cloud Run instance
    // recycled between that update landing and the archive call. claimJob
    // re-admits it (it excludes only the terminal 'done'/'failed', and this job
    // is 'running' — it was claimed, not failed), and without this check we would
    // wrongly fail a healthy in-flight entry — then the AssemblyAI webhook,
    // which only accepts entries still in 'transcribing'
    // (handleTranscriptionWebhook), would discard the real transcript it
    // already produced, with the audio already deleted: permanent loss.
    // Treat this as already-done so pgmq archives the message, WITHOUT
    // re-submitting to AssemblyAI and WITHOUT touching the entry or job
    // status — the entry is left exactly as the earlier successful attempt
    // left it, still awaiting its webhook.
    if (info?.transcriptProviderId) {
      return { status: "done" };
    }
```

`worker/src/pipeline.ts` — write-ordering so a retry is recoverable:

```typescript
  // Persist the provider id (dedicated column) so the completion webhook and the
  // reconciliation sweep can correlate the callback back to this entry, and clear
  // audio_path BEFORE the irreversible delete below. If the delete ran first and
  // this update then threw, pgmq would redeliver the message, claimJob would
  // re-admit it, and getEntryAudio would still return the original (never-cleared)
  // audioPath — so downloadAudio would re-run against an already-deleted object and
  // fail permanently, even though AssemblyAI may already hold/complete the
  // transcript. Persisting first makes the submission durable before we touch the
  // object, so a retry after this point only has to (re-)delete, not re-download.
  await updateEntry(entryId, { audio_path: null, transcript_provider_id: transcriptId });
  await deleteAudio(info.audioPath); // residency ends here — AssemblyAI now holds it
```

`worker/src/worker.ts` — the malformed-payload guard that stops an infinite redelivery loop:

```typescript
// isUuid guards the drain loops below: pgmq payloads are not schema-validated and
// readJobs defaults a missing entry_id to "" (db.ts), so a malformed id would raise
// 22P02, leave the message unarchived, and redeliver forever. Shared with the webhook
// handler in index.ts, which has the same hazard against AssemblyAI's 5xx retries.
```

```typescript
      // Poison by construction: a payload without a usable entry_id can never succeed,
      // and every query below would raise 22P02 and leave the message for redelivery.
      // Archive it instead of retrying forever. Nothing to fail — with no valid id
      // there is no row to mark.
      if (!isUuid(m.entryId)) {
        console.warn("worker: archiving malformed message (no valid entry_id)", m.msgId);
        await archiveMessage(config.queues.transcription, m.msgId);
        continue;
      }
```

`worker/src/util.ts` — why the guard exists at all, stated once for both call sites:

```typescript
/**
 * Whether a string is a canonical UUID, used to reject ids that could never name a row
 * BEFORE they reach a query.
 *
 * `entries.id` and `pipeline_jobs.entry_id` are `uuid`, so Postgres raises 22P02
 * (invalid_text_representation) on any non-UUID input. Both places that accept an
 * externally-supplied entry id treat a thrown query as retryable, which turns a
 * permanently malformed id into an infinite retry loop:
 *   - the drain loops (worker.ts) leave the pgmq message unarchived for redelivery;
 *   - the AssemblyAI webhook (index.ts) answers 500, and AssemblyAI retries 5xx.
 * Neither input can ever become valid, so both must fail fast instead.
 */
```

## Files Using This Pattern
- `worker/src/db.ts` — `claimJob` is the conditional claim; `completeTranscription` re-checks its
  guard inside the `UPDATE` predicate so the check and the write are one step.
- `worker/src/pipeline.ts` — `processEntry` skips on a failed claim; `processTranscription` adds
  the `transcript_provider_id` redelivery branch and the persist-before-delete ordering.
- `worker/src/worker.ts` — `drainTranscription` and `drainEntryPipeline` apply the `isUuid` poison
  guard and archive on success; `drainPostEnrichment` and `drainSeedPrompts` always archive
  because those queues are best-effort by contract.
- `worker/src/util.ts` — `isUuid`, shared by the drain loops and the AssemblyAI webhook handler.
- `worker/src/index.ts` — `handleTranscriptionWebhook` applies the same `isUuid` rejection to the
  externally supplied `entry_id` before any query.

## Related
- [Decision: Queue Architecture](../../decisions/003-queue-architecture.md)
- [Decision: Async Audio Transcription](../../decisions/004-async-audio-transcription.md)
- [Feature: Voice Journaling](../../intent/feature-voice-journaling.md)
- [Anti-Pattern: Count-Based Poison Detection](../anti-patterns/count-based-poison-detection.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
