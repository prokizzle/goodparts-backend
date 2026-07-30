# Anti-Pattern: Inferring That a Write Succeeded From a Client-Side Timeout

## Description

A client-side timeout is a statement about the client's patience, not about the server's
state. Treating it as evidence that a write did (or did not) commit is a guess. Letting
that guess resolve a promise whose success path **destroys data** turns a recoverable
problem into an unrecoverable one.

The specific shape to refuse: a request times out, the client goes looking for evidence
the write landed anyway, finds something that *looks like* the record it sent, and reports
success. Two things are wrong with it. The timeout proves nothing — a bare `Promise.race`
can neither cancel the in-flight request nor learn what the server did with it. And
similarity is not identity — matching on content finds records that resemble yours, not
records that *are* yours.

## When to Watch For It

- A `catch` block that inspects an error, decides the operation "probably worked", and
  resolves instead of rethrowing.
- Reconciliation by content equality — matching a submission to an existing row by text,
  title, or any user-supplied field rather than by a key the server enforces.
- A timeout wrapper implemented as `Promise.race` (or a `setTimeout` + `reject`) with no
  `AbortController`, whose rejection is then read as information about the server.
- Any success path that deletes the only local copy of user-generated data. Check what a
  false positive costs there before adding one more way to reach it.

## The Incident

`f53ae8c` fixed a real duplicate-entry bug (a process kill between the `submit_entry` RPC
committing and the queue cleanup running, which made the next drain submit the same take
again) by stamping `submittedEntryId` onto the durable job the moment the RPC returned.
That part was correct and is still in place.

Built on top of it, in the same commit, was a second mechanism for a second window:
`submit_entry` commits server-side but the client's 45-second timer fires first, so the
client never receives the id. `src/store/entrySubmitReconciliation.ts` handled that by
searching recently loaded entries for one whose **trimmed transcript** matched what it had
just sent:

```ts
// src/store/entrySubmitReconciliation.ts — removed in 306b840
export function findRecentlySubmittedEntryId(
  entries: ReadonlyArray<ReconcilableEntry>,
  transcript: string,
  nowMs: number,
): string | null {
  const trimmed = transcript.trim();
  if (!trimmed) return null;
  const cutoff = nowMs - SUBMIT_RECONCILE_WINDOW_MS;   // 3 minutes
  for (const entry of entries) {
    if (entry.transcript.trim() !== trimmed) continue;
    const createdMs = entry.createdAt?.getTime();
    if (createdMs === undefined || createdMs >= cutoff) return entry.id;
  }
  return null;
}
```

The store's `addEntry` called it on a submit timeout and, on a match, assigned the found
id and **resolved**.

### What a false match cost

Resolving `addEntry` resolves the caller's `saveEntry`, which resolves `notifyTranscribed`,
which puts the background drain in `src/services/recording.ts` on its **success** path:

```ts
// Success: drop from runtime queue + durable set, then delete the WAV.
queueState = complete(queueState, job.jobId);
await persistRemoveJob(job.jobId);
await deleteWav(job.wavUri);
```

Throwing instead takes the failure path, whose comment states the contract:

```ts
// Failure: drop from the runtime queue but RETAIN the WAV + persisted
// meta so Retry re-transcribes the same file and relaunch auto-retries.
```

So a wrong match did not produce a duplicate. It produced a **deletion**: the WAV gone,
the persisted job gone, the pending card resolved as if saved, no Sentry event because
nothing had thrown, and no Retry affordance because the queue no longer knew about the
take. The user's recording was destroyed on the strength of a text comparison.

Wrong matches are not exotic. Journal entries are spoken and short ones repeat —
"I'm tired again", a re-recording of a take the user was not happy with. And the
`createdAt === undefined` branch matched an entry of **any age**, so the three-minute
window did not bound it.

### Why the timeout could not be trusted in the first place

`withStoreTimeout` is a plain timer racing a promise:

```ts
// src/store/journalStore.ts
const SUBMIT_TIMEOUT_MS = 45_000;
function withStoreTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}
```

No `AbortController`. It cannot cancel the RPC, and it never learns the outcome. The
server may commit seconds after the client gave up. A timeout from this function is
compatible with *every* server state, which is precisely why no client-side inference
built on it can be sound.

Caught in self-review before the branch merged, so no build shipped with it. `306b840`
removed `entrySubmitReconciliation.ts` and its test file entirely and kept the
`submittedEntryId` stamp, leaving a comment at the site explaining why the `catch` block
does not reconcile.

## The Rule

**A timeout is not evidence. Rethrow, keep the local copy, and let a server-enforced
idempotency key decide whether the write already happened.**

Three parts, all of them present in the code today:

1. **The catch block rethrows.** No inference, no reconciliation:

   ```ts
   // src/store/journalStore.ts — addEntry, Supabase path
   } catch (e) {
     // Deliberately NOT reconciling a timeout against an existing entry here.
     // withStoreTimeout is a bare Promise.race with no AbortController, so it can
     // neither cancel the RPC nor learn whether the server committed — a timeout
     // proves nothing. Matching a timed-out submit to an entry by transcript text
     // would resolve this promise, which makes the drain take its SUCCESS path and
     // delete the WAV (services/recording.ts), where throwing retains it for Retry.
     // Trading a recoverable duplicate for an unrecoverable deletion is the wrong
     // direction, and it inverts the rule audioCleanupPolicy.ts sets for this exact
     // decision: destroy a take only on proof, never on inference.
     ...
     throw e;
   }
   ```

2. **Destruction requires proof.** `src/services/audioCleanupPolicy.ts` already set this
   rule for the audio path and states the asymmetry that justifies it —
   `shouldDiscardUploadedAudio` returns `true` only for failures that *prove* no entry
   row exists (an expected trial/quota gate rejection, one of the server's pre-insert
   rejections, or a local "no callback wired" rejection that never reached the network),
   and returns `false` for anything unrecognised: "a wrong `false` costs one stranded
   object in a private bucket; a wrong `true` costs the user their recording."

3. **The server decides identity.** The client sends a key it can re-derive exactly, and
   the database enforces uniqueness on it. `submit_entry` takes `p_client_key`, backed by
   a partial unique index on `(user_id, client_submit_key)` (migration
   `20260729000001`, applied to production 2026-07-29). The key is
   `storageObjectKey(job)`:

   ```ts
   // src/services/transcriptionQueue.ts
   export function storageObjectKey(job: Pick<TranscriptionJob, 'jobId' | 'createdAt'>): string {
     return `${job.jobId}-${job.createdAt}`;
   }
   ```

   Both fields are stamped once when the job is enqueued and persisted with it, so a Retry
   of the same take re-derives the identical value while a genuinely new take cannot
   collide. A repeat submit returns the entry the server already admitted instead of
   creating a second one. The audio path had the equivalent already via
   `audio_object_key`.

With the key in place, the timeout window resolves the right way round: the client retries
(safely, because the server deduplicates), rather than guessing (unsafely, because a wrong
guess deletes a recording).

## What Was Kept

The removal did not undo the fix `f53ae8c` was for. `submittedEntryId` is still stamped on
the durable job the moment the RPC returns, and the drain still checks it before doing
irreversible work again — through a covered predicate rather than an inline truthiness
check, because `recording.ts` is excluded from coverage:

```ts
// src/services/transcriptionQueue.ts
export function isAlreadySubmitted(job: Pick<TranscriptionJob, 'submittedEntryId'>): boolean {
  return typeof job.submittedEntryId === 'string' && job.submittedEntryId.length > 0;
}
```

The empty-string rejection is deliberate: `submittedEntryId` round-trips through
AsyncStorage with no field validation, so `''` is representable, and treating it as
"submitted" would skip the submit for a take that was never saved.

## Files Where the Correction Lives

- `src/store/journalStore.ts` — `addEntry`'s catch rethrows; the reconciliation import is
  gone and replaced by the comment above
- `src/services/audioCleanupPolicy.ts` — the proof-not-inference rule for the audio path
- `src/services/transcriptionQueue.ts` — `storageObjectKey()` (the idempotency key) and
  `isAlreadySubmitted()`
- `src/services/recording.ts` — the drain; success deletes the WAV, failure retains it
- **Deleted:** `src/store/entrySubmitReconciliation.ts` and
  `src/store/__tests__/entrySubmitReconciliation.test.ts`

## Related

- [009 — Client-supplied idempotency key on `submit_entry`](../../decisions/009-submit-idempotency.md)
- [Fail-Safe Destructive Gating](../patterns/fail-safe-destructive-gating.md)
- [Idempotent RPC](../patterns/idempotent-rpc.md)
- [Durable Transcription Queue](../patterns/durable-transcription-queue.md)
- [Bounded Post-Commit Await](../patterns/bounded-post-commit-await.md)
- [Resolve After Insert](../patterns/resolve-after-insert.md)
- [Covered Pure Helper](../patterns/covered-pure-helper.md)
- [Voice Journaling](../../intent/feature-voice-journaling.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
