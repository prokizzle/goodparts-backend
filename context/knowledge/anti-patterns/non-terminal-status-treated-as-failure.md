# Anti-Pattern: Non-Terminal Status Treated as Failure

## Description

Reducing a multi-valued provider status to a boolean — "is it `completed`? if not, it
failed" — and running the terminal-failure path on everything that falls through.

AssemblyAI's status vocabulary has four values, spelled out as the `TranscriptStatus` type in
`supabase/functions/transcribe/handler.ts`:

```typescript
export type TranscriptStatus = 'queued' | 'processing' | 'completed' | 'error';
```

Only `'error'` is terminal. `'queued'` and `'processing'` are *progress*, not outcomes. A
`!== 'completed'` test collapses all three into one branch and treats in-flight work as a
failure.

## Why It Is Wrong

The webhook's failure path is destructive, so misclassifying a progress delivery destroys a
transcript that was still being produced:

1. A `'queued'` or `'processing'` callback arrives for an entry legitimately sitting in
   `'transcribing'` — it passes the `isAwaitingThisTranscription` guard, because it *is* the
   entry's current transcription.
2. A `!== 'completed'` check sends it down the failure branch: the entry flips to `'failed'`,
   its `pipeline_jobs` row is failed alongside it, and `deleteTranscript` removes the
   in-progress transcript from the provider.
3. The audio was already deleted from Storage when the worker submitted it, so that
   transcript was the recording's only transcription. It is gone while still mid-flight.
4. The genuine `'completed'` callback then arrives, finds the entry no longer in
   `'transcribing'`, and is acked and discarded.

The same reasoning extends forward: any status AssemblyAI adds in future would land in the
failure branch by default. An open vocabulary must be handled by explicitly enumerating the
terminal values, not by negating the success value.

## Pattern

**Wrong** — one negation, three meanings collapsed:

```typescript
// ANTI-PATTERN — 'queued' and 'processing' are not failures
if (payload.status !== "completed") {
  await failTranscription(/* ... */);
  await deleteTranscript(payload.transcriptId);
  return safeRespond(res, 200, "ignored");
}
```

**Right** — two checks in order. First, filter out everything that is not terminal and ack
without mutating anything. Only then does `!== "completed"` unambiguously mean `'error'`, and
only then is the failure path safe to run.

Acking (2xx) a non-terminal delivery is deliberate: it stops AssemblyAI retrying *that*
delivery, which carries no information the worker needs. Recovery for a terminal callback
that never arrives at all is a separate mechanism — the scheduled reconcile sweep.

## Example

The corrected branch, verbatim from `worker/src/index.ts` (`handleTranscriptionWebhook`):

```typescript
    if (payload.status !== "completed" && payload.status !== "error") {
      // NON-TERMINAL delivery. AssemblyAI's status vocabulary is
      // 'queued' | 'processing' | 'completed' | 'error' (TranscriptStatus,
      // supabase/functions/transcribe/handler.ts). Only 'error' is a terminal failure.
      // Treating everything-not-'completed' as terminal — as this branch used to — would
      // let a 'queued'/'processing' delivery (or any status AssemblyAI adds later) mark
      // the entry 'failed' and DELETE a transcript that is still being produced,
      // destroying the recording's only transcription while it is mid-flight.
      //
      // Ack 2xx so AssemblyAI stops retrying THIS delivery, but mutate nothing and
      // delete nothing: the entry is still legitimately awaiting its terminal callback,
      // and if that callback never arrives the reconcile sweep
      // (20260724000004 / 20260724000007) is what recovers it.
      return safeRespond(res, 200, "pending");
    }
```

Immediately after it, the surviving `!== "completed"` test now means exactly `'error'`, and
the destructive path is reached only for that:

`worker/src/index.ts`

```typescript
    if (payload.status !== "completed") {
      // Mirror processEntry's/processTranscription's own terminal-failure path
      // (pipeline.ts): fail the pipeline_jobs row alongside the entry so
      // pipeline_jobs.status reflects terminal state too — otherwise the row
      // processTranscription claimed as 'running' stays 'running' forever,
      // breaking job observability and the reconcile sweep.
```

The recovery mechanism the comment points at is a scheduled sweep, not a webhook retry.
`supabase/migrations/20260724000004_transcription_reconcile.sql`:

```sql
-- An entry admitted via submit_audio_entry sits in 'transcribing' until
-- handleTranscriptionWebhook (worker/src/index.ts) either clears
-- transcript_provider_id and moves it to 'received' (success), or moves it straight
-- to 'failed' (AssemblyAI reported a non-completed status). If that webhook never
-- arrives at all — dropped by AssemblyAI, a wedged/misconfigured secret, a worker
-- outage, DNS, whatever — the entry (and its card in the client) would hang in
-- 'transcribing' forever, since nothing else ever revisits it. This scheduled sweep
```

The sweep itself was refined by the same additive-chain discipline, so it does not fail
entries that were never submitted: `supabase/migrations/20260724000007_reconcile_require_provider_submitted.sql`

```sql
-- Fix: reconcile_stuck_transcriptions (20260724000004) fails EVERY entry sitting in
-- 'transcribing' past the timeout, regardless of whether the worker has actually
-- submitted it to AssemblyAI yet.
```

## Files Using This Pattern

- `worker/src/index.ts` — `handleTranscriptionWebhook` holds the corrected two-step branch: non-terminal statuses ack with `200 "pending"` and mutate nothing; only `'error'` reaches `failTranscription` + `deleteTranscript`.
- `supabase/functions/transcribe/handler.ts` — defines the `TranscriptStatus` vocabulary the worker's check is written against, and `parseTranscriptText`, which likewise passes `'queued'`/`'processing'` through rather than folding them into an error.
- `supabase/migrations/20260724000004_transcription_reconcile.sql` — the scheduled sweep that recovers an entry whose terminal callback truly never arrives.
- `supabase/migrations/20260724000007_reconcile_require_provider_submitted.sql` — narrows that sweep to entries the worker actually submitted.
- `worker/src/db.ts` — `failTranscription`, the guarded single-transaction terminal write the `'error'` branch calls.

## Related

- [Decision: Async Audio Transcription](../../decisions/004-async-audio-transcription.md)
- [Pattern: Webhook Idempotency Guard](../patterns/webhook-idempotency-guard.md)

## Status

- **Created**: 2026-07-28
- **Status**: Active
