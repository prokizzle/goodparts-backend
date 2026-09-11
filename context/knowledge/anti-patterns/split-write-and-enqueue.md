# Anti-Pattern: Split Write and Enqueue

## Description

Committing a state update and then enqueueing the follow-on work as two separate statements,
on the assumption that returning a 500 when the enqueue fails will cause the caller to retry
and put things right.

It does not, whenever the retry is gated by a guard predicate that reads **the same columns
the update just changed**. The first statement's commit invalidates the guard, so the retry
no longer recognises the work as outstanding.

## Why It Is Wrong

Concretely, in the AssemblyAI completion webhook:

1. The webhook only applies a delivery while `entry.status === "transcribing"` **and**
   `entry.transcript_provider_id === payload.transcriptId` — the `isAwaitingThisTranscription`
   guard.
2. The success write sets `status = 'received'` and `transcript_provider_id = null`. Those
   are exactly the two columns the guard reads.
3. Split into two statements: the update commits, the `pgmq.send` then fails, and the handler
   returns 500.
4. AssemblyAI retries the 5xx. The retried delivery re-evaluates the guard against the row it
   just changed: status is `'received'`, provider id is `null`. `isAwaitingThisTranscription`
   is false, so the retry **acks with 200 and discards the remote transcript** — the standard
   stale-delivery path.

The 500 bought nothing. The entry is stranded in `'received'` holding a transcript that no
message will ever carry into enrichment, and no further callback is coming. The user sees an
entry that transcribed successfully and then simply never got analysed.

The same argument applies to the failure branch (entry + `pipeline_jobs` row) and to the
worker's poison guard: split terminal writes can leave an entry `'failed'` with its job row
stuck `'running'`, which stays claimable and breaks the reconcile sweep.

## Pattern

**Wrong** — two round trips, an inference that the 500 is a retry:

```typescript
// ANTI-PATTERN — the update invalidates the guard that gates the retry
await updateEntry(entryId, {
  transcript: text,
  status: "received",
  transcript_provider_id: null,
});
await sql`select pgmq.send(${queue}, ${JSON.stringify(payload)}::jsonb)`; // if this throws, the 500 is meaningless
```

**Right** — one `sql.begin` transaction containing both the update and the `pgmq.send`, so
they commit together or not at all. Additionally, re-state the guard predicate **inside the
UPDATE's own `where` clause** and return a boolean: the caller's earlier read happened over a
different connection, and the entry can legitimately move on in that window (the reconcile
sweep flips long-pending entries to `'failed'`). Making the check part of the write means it
is evaluated under the row's write lock — check and write become one step.

## Example

The handler-side statement of the rule, verbatim from `worker/src/index.ts`:

```typescript
    // The entry update and the entry_pipeline enqueue are ONE transaction, not two
    // statements. Doing them separately is not retry-safe: the isAwaitingThisTranscription
    // guard above keys off exactly the columns this update changes, so a committed update
    // followed by a failed enqueue would leave the 500 we return meaningless — the retried
    // webhook would ack and discard, stranding the entry in 'received' with a transcript
    // that never reaches enrichment. See completeTranscription in db.ts.
    //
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

The correct single-transaction form it calls, from `worker/src/db.ts` (the in-transaction
re-check comment is elided here; [the sibling pattern](../patterns/transactional-write-and-enqueue.md)
quotes it in full):

```typescript
export async function completeTranscription(
  entryId: string,
  expectedProviderId: string,
  transcript: string,
  queue: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const applied = await sql.begin(async (tx) => {
    const rows = await tx`
      update public.entries
         set transcript = ${transcript}, status = 'received', transcript_provider_id = null
       where id = ${entryId}
         and status = 'transcribing'
         and transcript_provider_id = ${expectedProviderId}
      returning id
    `;
    if (rows.length === 0) return false;
    await tx`select pgmq.send(${queue}, ${JSON.stringify(payload)}::jsonb)`;
    return true;
  });
  return applied as boolean;
}
```

Its doc comment spells out the invariant:

`worker/src/db.ts`

```typescript
/**
 * Atomically hand a completed transcription off to the enrichment pipeline: write the
 * transcript, flip the entry to 'received', clear transcript_provider_id, AND enqueue
 * entry_pipeline — all in ONE transaction.
 *
 * These two writes MUST NOT be separate statements. The transcription webhook only
 * applies a delivery while the entry is still 'transcribing' with a matching
 * transcript_provider_id (see handleTranscriptionWebhook's isAwaitingThisTranscription
 * guard). That guard reads exactly the state this update mutates, so if the update
 * committed and the enqueue then failed, the 500 we return would buy nothing: the
 * retried webhook would see an entry no longer awaiting this transcription, ack, and
 * discard — stranding the entry in 'received' holding a transcript that never reaches
 * enrichment. Committing both or neither is what keeps the retry path meaningful.
 */
```

The failure branch follows the identical shape — guarded update, early `return false`, second
write inside the same transaction:

`worker/src/db.ts`

```typescript
export async function failTranscription(
  entryId: string,
  expectedProviderId: string,
  entryError: string,
  jobError: string,
): Promise<boolean> {
  const applied = await sql.begin(async (tx) => {
    const rows = await tx`
      update public.entries
         set status = 'failed', analysis_error = ${entryError}
       where id = ${entryId}
         and status = 'transcribing'
         and transcript_provider_id = ${expectedProviderId}
      returning id
    `;
    if (rows.length === 0) return false;
    await tx`
      update public.pipeline_jobs
         set status = 'failed', error = ${jobError}, updated_at = now()
       where entry_id = ${entryId}
    `;
    return true;
  });
  return applied as boolean;
}
```

## Files Using This Pattern

- `worker/src/index.ts` — `handleTranscriptionWebhook` calls `completeTranscription` / `failTranscription` rather than issuing an update and an enqueue separately; the inline comment records why.
- `worker/src/db.ts` — `completeTranscription` (guarded update + `pgmq.send` in one `sql.begin`), `failTranscription` (guarded entry + job update in one transaction), and `failEntryAndJob` (unconditional entry + job update in one transaction, for the worker's poison guard).
- `worker/src/worker.ts` — `drainTranscription` uses `failEntryAndJob` with the comment "One transaction: the entry and its job row must go terminal together, or the job stays 'running' behind a 'failed' entry and remains claimable."
- `supabase/migrations/20260724000003_submit_audio_entry.sql` and its successors — the admit path performs its entry insert, job row, and `pgmq` enqueue inside a single `SECURITY DEFINER` RPC call, which is the same commit-together property on the client-facing side.

## Related

- [Decision: Async Audio Transcription](../../decisions/004-async-audio-transcription.md)
- [Pattern: Transactional Write and Enqueue](../patterns/transactional-write-and-enqueue.md)

## Status

- **Created**: 2026-07-28
- **Status**: Active
