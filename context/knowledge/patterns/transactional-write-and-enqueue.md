# Pattern: Transactional Write and Enqueue

## Description
When a state change and a queue enqueue must not diverge, do both inside **one**
transaction — either a `security definer` database function or a single explicit SQL
transaction in the worker — and re-check the guard predicate inside the `UPDATE`
itself, so a concurrent sweep or a competing delivery cannot be overwritten between the
read that authorized the write and the write.

Two rules travel together here:

1. **One transaction.** A committed state change followed by a failed enqueue leaves a
   row that looks handled but has no work scheduled for it, and the error the caller
   returns is then meaningless — the retry sees the already-changed state and discards.
2. **Guard inside the UPDATE.** The predicate that decided the write is legal is
   repeated in the `where` clause, so the row is re-read under the write lock. If the
   `UPDATE` matches zero rows, nothing else in the transaction runs and the caller is
   told the write did not apply.

## When to Use
- A webhook or worker step both mutates a domain row **and** hands work to a queue
  (transcription completion writing a transcript and enqueueing enrichment).
- Two rows must go terminal together (an entry and its pipeline job row), so an
  observer never sees one `failed` while the other is still `running`.
- Any write whose legality was established by an earlier read over a **different**
  connection — a background reconciliation job can move the row in that window.
- Client-facing RPCs that create a record and schedule its processing
  (`submit_entry` inserts the entry, inserts the job, and calls `pgmq.send` in one
  function body).

## Pattern
```
sql.begin(tx => {
  rows = tx`update <table>
              set <new state>
            where id = $id
              and <the same guard the caller already checked>
            returning id`
  if rows.length === 0 -> return false        // someone else moved it; write nothing
  tx`<second write / pgmq.send(...)>`
  return true
})
```
The boolean return is the caller's contract: `false` means "no rows written, no message
sent" and is a normal, ack-able outcome — not an error.

## Example
Success path — write the transcript, flip status, clear the provider id, and enqueue
enrichment in one transaction, with the webhook's guard repeated in the `UPDATE`:

`worker/src/db.ts`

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
    // Re-check inside the transaction, not just in the caller. The webhook's
    // isAwaitingThisTranscription guard reads the row over a separate connection
    // moments earlier, so between that read and this write the entry can legitimately
    // move on — reconcile_stuck_transcriptions (20260724000004 / 20260724000007) flips
    // long-pending entries to 'failed'. An unconditional update would resurrect such an
    // entry to 'received' and enqueue enrichment for a transcript it is no longer
    // awaiting. Making the guard part of the UPDATE's own predicate closes that window:
    // the row is re-read under the write lock, so the check and the write are one step.
    if (rows.length === 0) return false;
    await tx`select pgmq.send(${queue}, ${JSON.stringify(payload)}::jsonb)`;
    return true;
  });
  return applied as boolean;
}
```

Terminal-failure counterpart — same transaction, same in-transaction guard, two rows
going terminal together:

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

Unconditional variant — one transaction, no guard, for a caller that has already
decided the work is over regardless of current state:

`worker/src/db.ts`

```typescript
export async function failEntryAndJob(
  entryId: string,
  entryError: string,
  jobError: string,
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      update public.entries
         set status = 'failed', analysis_error = ${entryError}
       where id = ${entryId}
    `;
    await tx`
      update public.pipeline_jobs
         set status = 'failed', error = ${jobError}, updated_at = now()
       where entry_id = ${entryId}
    `;
  });
}
```

Why the caller cannot split the two writes, stated at the call site:

`worker/src/index.ts`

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
```

## Files Using This Pattern
- `worker/src/db.ts` — `completeTranscription` (guarded update + `pgmq.send` in one
  transaction), `failTranscription` (guarded entry + job failure), `failEntryAndJob`
  (unconditional entry + job failure).
- `worker/src/index.ts` — the transcription completion webhook calls
  `completeTranscription` / `failTranscription` and acks with `200 "ignored"` when they
  return `false`.
- `worker/src/worker.ts` — the transcription drain loop's max-delivery-attempts branch
  calls `failEntryAndJob` with the comment "One transaction: the entry and its job row
  must go terminal together, or the job stays 'running' behind a 'failed' entry and
  remains claimable."
- `supabase/migrations/20260621000002_submit_entry.sql` — the `submit_entry` function
  inserts the entry, inserts the `pipeline_jobs` row (`on conflict (entry_id) do
  nothing`), and calls `pgmq.send('entry_pipeline', …)` in a single function body.
- `supabase/migrations/20260724000003_submit_audio_entry.sql` — the audio-first
  admission RPC does the same for the transcription queue.

## Related
- [Decision: Queue Architecture](../../decisions/003-queue-architecture.md)
- [Decision: Async Audio Transcription](../../decisions/004-async-audio-transcription.md)
- [Feature: Voice Journaling](../../intent/feature-voice-journaling.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
