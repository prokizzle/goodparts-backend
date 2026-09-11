# Anti-Pattern: Count-Based Poison Detection

## Description

Treating a queue message's delivery count (`readCt`) as sufficient proof that the message is
poison, and failing the underlying entry on that basis alone.

On the **transcription** queue this is wrong. A message there can be redelivered *after the
work it describes has already succeeded* — the audio was submitted to AssemblyAI, but the
archive that would have removed the message never landed (the archive call threw, or the
worker instance recycled between the submit and the archive). Each such redelivery bumps
`readCt`. A count check cannot distinguish that healthy, already-submitted entry from one
that genuinely never got off the ground.

## Why It Is Wrong

The failure is not a stalled entry — it is silent, permanent destruction of the user's
recording:

1. `readCt` crosses `config.maxAttempts` on an entry whose audio was already submitted.
2. A count-only guard marks the entry `failed`, which moves it out of `'transcribing'`.
3. The audio is already gone. `processTranscription` (`worker/src/pipeline.ts`) deletes the
   Storage object as soon as AssemblyAI holds it — "residency ends here". There is no local
   copy left to re-transcribe from.
4. AssemblyAI's completion webhook then arrives with the real transcript. The webhook's
   `isAwaitingThisTranscription` guard in `worker/src/index.ts` only applies a delivery when
   `entry.status === "transcribing"`. The entry is now `failed`, so the delivery is acked
   and the remote transcript is discarded.

Net result: the audio has been deleted, the transcript has been thrown away, and the entry
shows a failure the user cannot recover from by retrying, because there is nothing left to
retry against. The count was never evidence of poison — it was evidence of a bookkeeping
retry.

## Pattern

**Wrong** — count alone decides that the work failed:

```typescript
// ANTI-PATTERN — do not do this on the transcription queue
if (m.readCt > config.maxAttempts) {
  await failEntryAndJob(
    m.entryId,
    "Transcription failed repeatedly. Please try again.",
    "max delivery attempts exceeded",
  );
  await archiveMessage(config.queues.transcription, m.msgId);
  continue;
}
```

**Right** — the count decides only that redelivery must stop; a *state* read decides whether
the entry actually failed. Archive unconditionally (that is what breaks the loop), but fail
the entry only when the row shows the work was never submitted.

The state signal is the pair of columns `processTranscription` writes in a single update:
`audio_path` cleared **and** `transcript_provider_id` set means an earlier attempt already
handed the audio to the provider.

## Example

The correct guard, verbatim from `worker/src/worker.ts` (`drainTranscription`):

```typescript
      if (m.readCt > config.maxAttempts) {
        // Repeated redelivery does NOT imply a poison message. A take that was
        // submitted to AssemblyAI successfully still gets redelivered whenever the
        // archive didn't land (archiveMessage threw, or the instance recycled between
        // the submit and the archive), and each redelivery bumps readCt. Failing on
        // count alone would mark a HEALTHY entry failed — one whose transcript
        // AssemblyAI may already hold, and whose audio is already deleted, so the
        // webhook (which only accepts entries still in 'transcribing') would then
        // discard the real transcript: permanent loss of the recording.
        //
        // Same signal processTranscription uses for this exact case
        // (pipeline.ts's transcriptProviderId branch): audio_path cleared AND a
        // provider id set means an earlier attempt already submitted. Archive either
        // way — that is what stops the redelivery loop — but only fail the entry when
        // it was genuinely never submitted.
        const info = await getEntryAudio(m.entryId);
        const alreadySubmitted = !info?.audioPath && !!info?.transcriptProviderId;
        if (!alreadySubmitted) {
          // One transaction: the entry and its job row must go terminal together, or
          // the job stays 'running' behind a 'failed' entry and remains claimable.
          await failEntryAndJob(
            m.entryId,
            "Transcription failed repeatedly. Please try again.",
            "max delivery attempts exceeded",
          );
        }
        await archiveMessage(config.queues.transcription, m.msgId);
        continue;
      }
```

The read that backs the check, from `worker/src/db.ts`:

```typescript
export async function getEntryAudio(
  entryId: string,
): Promise<{ audioPath: string | null; transcriptProviderId: string | null } | null> {
  const rows = await sql<{ audio_path: string | null; transcript_provider_id: string | null }[]>`
    select audio_path, transcript_provider_id from public.entries where id = ${entryId}
  `;
  return rows[0]
    ? { audioPath: rows[0].audio_path, transcriptProviderId: rows[0].transcript_provider_id }
    : null;
}
```

### Where the plain count check IS correct

`drainEntryPipeline` in the same file uses exactly the shape that is wrong above — and it is
right there:

`worker/src/worker.ts`

```typescript
      if (m.readCt > config.maxAttempts) {
        await updateEntry(m.entryId, {
          status: "failed",
          analysis_error: "Pipeline failed repeatedly. Please try again.",
        });
        await failJob(m.entryId, "max delivery attempts exceeded");
        await archiveMessage(config.queues.entryPipeline, m.msgId);
        console.warn("worker: poison message archived", m.entryId);
        continue;
      }
```

The two differ because of what a redelivery *means* on each queue:

- **entry_pipeline** work is self-contained inside the worker. `processEntry` runs the LLM
  stages against a transcript that is already in the row and stays there. A redelivery means
  the pipeline did not finish; nothing irreversible has happened outside the process, and no
  third party is about to call back with a result. Repeated redelivery really does mean the
  work keeps failing, and the entry is recoverable — the transcript survives, so the user can
  retry.
- **transcription** work crosses a boundary the worker does not control. It hands audio to an
  external provider, **deletes the only local copy**, and then waits for an inbound webhook.
  A redelivery is ambiguous by construction: it can mean "never submitted" or "submitted,
  archive lost." Only the entry row can tell the two apart, and getting it wrong is not a
  retry — it is data loss.

## Files Using This Pattern

- `worker/src/worker.ts` — `drainTranscription` implements the corrected guard (`alreadySubmitted`); `drainEntryPipeline` (and the post-enrichment/seed loops) use the plain count check where it is sound.
- `worker/src/db.ts` — `getEntryAudio` supplies the state signal; `failEntryAndJob` is the single-transaction terminal write used only when the entry was genuinely never submitted.
- `worker/src/pipeline.ts` — `processTranscription` writes the `audio_path` / `transcript_provider_id` pair the guard reads, and deletes the Storage object once AssemblyAI holds the audio.
- `worker/src/index.ts` — `handleTranscriptionWebhook`'s `isAwaitingThisTranscription` guard is what discards the real transcript if the entry has been wrongly failed.

## Related

- [Decision: Queue Architecture](../../decisions/003-queue-architecture.md)
- [Decision: Async Audio Transcription](../../decisions/004-async-audio-transcription.md)
- [Pattern: Idempotent Queue Consumer](../patterns/idempotent-queue-consumer.md)

## Status

- **Created**: 2026-07-28
- **Status**: Active
