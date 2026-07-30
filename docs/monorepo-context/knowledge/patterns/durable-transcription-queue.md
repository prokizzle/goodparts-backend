# Pattern: Durable Transcription Queue

## Description

Transcription runs off the recording lifecycle. When the user stops a take, the recorder
writes a jobId-scoped WAV to disk, appends a job record to AsyncStorage, and returns —
the mic is free and the record button is idle within one frame. A background single-flight
worker drains the queue later, transcribes each job serially, submits the entry, and only
then deletes the WAV.

The queue is split in two halves along the coverage line:

- **`src/services/transcriptionQueue.ts`** — a pure state machine. FIFO ordering,
  single-flight gating, startup rehydration, orphan detection. No I/O, no `Date.now()`,
  no `Math.random()`, every export returns new state rather than mutating its input. Held
  to 100% coverage.
- **`src/services/recording.ts`** — the impure edge. Writes and deletes WAVs, reads and
  writes AsyncStorage, calls the transcriber, fires the store callbacks. Excluded from
  `collectCoverageFrom`.

Because the durable record is on disk and the runtime state is derived from it, a kill,
a crash, or a relaunch loses nothing: the take is still a file plus a persisted job, and
startup rebuilds the queue from both.

## When to Use

- Work that must survive the process that started it — the user stopped recording and
  walked away, and the app was killed before the transcript existed.
- Work that must be serialised. Whisper has one context; two entries must never transcribe
  at once.
- Any long operation whose input is a file the app itself produced, where deleting the
  file too early costs the user real data.

## Pattern

**Split the state machine from the effects.** Every decision — is something already
running, which job is next, does this job survive rehydration, which WAVs are orphans —
is a pure function. Every effect is a call at the edge that feeds the pure function its
input and applies its output.

**One id scopes everything.** `jobId` is the WAV filename suffix, the `activeId`, the
optimistic pending-card key, and the persistence record key. Nothing has to be correlated.

**Stamp wall-clock once, at the boundary.** `createdAt` is read exactly once on the
synchronous stop path and carried on the job. The reducers never generate it. That is what
makes the persisted job, the pending card, the feed ordering, and the idempotency key all
agree across a kill and rehydrate.

**Distinguish the terminal transitions by what the caller keeps.** `complete`, `fail` and
`defer` are three exported functions, two of which are structurally identical. They are
kept separate because the caller's obligation differs: `complete` means delete the WAV and
drop persistence, `fail` means retain both for Retry, `defer` means keep the job in the
queue and wait for reconnect.

**Serialise persistence writes.** The stop path and the background drain both
read-modify-write the same persisted array and AsyncStorage does not guarantee completion
order, so writes are chained.

**Sweep on startup.** Persisted jobs whose WAV is gone are purged; WAVs on disk with no
persisted job are deleted. Neither side is allowed to leak.

## Example

The pure half — `src/services/transcriptionQueue.ts`. Single-flight gate and the three
terminal transitions:

```ts
/**
 * Single-flight gate. Returns the job the worker should transcribe next, or
 * null when it must not start one:
 *  - `activeId` already set  → something is running → { state, job: null }.
 *  - queue empty             → nothing to do        → { state, job: null }.
 * Otherwise pick the head, mark it active (it stays at queue[0] while running),
 * and return it.
 */
export function startNext(state: QueueState): {
  state: QueueState;
  job: TranscriptionJob | null;
} {
  if (state.activeId !== null) return { state, job: null };
  if (state.queue.length === 0) return { state, job: null };
  const head = state.queue[0];
  return { state: { ...state, activeId: head.jobId }, job: head };
}
```

```ts
/**
 * Offline deferral. Clear a matching `activeId` (so the single-flight worker can
 * stop cleanly) but KEEP the job in the queue — unlike {@link fail}, the job stays
 * at the head of the runtime queue so a re-drain on reconnect picks it up again.
 */
export function defer(state: QueueState, jobId: string): QueueState {
  return {
    queue: state.queue,
    activeId: state.activeId === jobId ? null : state.activeId,
  };
}
```

Rehydration and the orphan sweep, both pure partitions over inputs the caller gathers:

```ts
export function hydrate(
  persisted: TranscriptionJob[],
  existingWavJobIds: string[]
): { state: QueueState; dropped: TranscriptionJob[] } {
  const present = new Set(existingWavJobIds);
  const survivors: TranscriptionJob[] = [];
  const dropped: TranscriptionJob[] = [];
  for (const job of persisted) {
    if (present.has(job.jobId)) survivors.push(job);
    else dropped.push(job);
  }
  return { state: { queue: survivors, activeId: null }, dropped };
}

export function orphanWavJobIds(
  allWavJobIds: string[],
  persistedJobIds: string[]
): string[] {
  const persisted = new Set(persistedJobIds);
  return allWavJobIds.filter((jobId) => !persisted.has(jobId));
}
```

The impure half — `src/services/recording.ts`. The stop path, which is the only place a
wall clock is read:

```ts
const jobId = nextJobId();
const wavUri = wavPathForJob(jobId);
// The ONLY wall-clock read on the stop path — stamped once and carried onto the
// job + pending card so persisted job, card, and feed order share one value.
const createdAt = Date.now();

await FileSystem.makeDirectoryAsync(whisperCacheDir(), { intermediates: true });
await FileSystem.writeAsStringAsync(wavUri, wavBase64, {
  encoding: FileSystem.EncodingType.Base64,
});

const job: TranscriptionJob = { jobId, wavUri, durationSec, promptId, createdAt };
queueState = enqueue(queueState, job);
await persistAddJob(job);
notifyPending(jobId, durationSec, promptId, createdAt);
void drainTranscriptions();
```

The drain loop, calling the pure gate and re-reading `queueState` each iteration so jobs
enqueued mid-flight are picked up:

```ts
async function drainTranscriptions(): Promise<void> {
  if (transcribeInFlight) return;
  transcribeInFlight = true;
  try {
    for (;;) {
      const next = startNext(queueState);
      queueState = next.state;
      const job = next.job;
      if (!job) break;

      if (isAlreadySubmitted(job)) {
        // ... finish the handoff instead of transcribing and submitting again
        continue;
      }
      // ...
```

And the serialised persistence write, guarding the shared durable set:

```ts
// Serialize durable-set writes: persistAddJob (stop path) and persistRemoveJob
// (background drain) both read-modify-write the shared persistedJobs snapshot,
// and AsyncStorage.setItem completion order isn't guaranteed — concurrent writes
// would lose-update and silently drop queued jobs (breaking kill-safety).
let persistChain: Promise<void> = Promise.resolve();
function serializePersist(op: () => Promise<void>): Promise<void> {
  const run = persistChain.then(op, op); // run regardless of a prior rejection
  persistChain = run.catch(() => {});
  return run;
}
```

## Files Using This Pattern

- `src/services/transcriptionQueue.ts` — the pure state machine
  (`enqueue`, `startNext`, `complete`, `fail`, `defer`, `hydrate`, `orphanWavJobIds`,
  `storageObjectKey`, `isAlreadySubmitted`)
- `src/services/recording.ts` — the impure edge: stop path, `drainTranscriptions`,
  `runStartupSweep`, `retryTranscription`, `discardTranscription`, AsyncStorage persistence
- `src/store/pendingTranscriptions.ts` — the matching pure reducer for the optimistic feed
  card, keyed by the same `jobId` and carrying the same `createdAt`
- `src/hooks/useRecordingFlow.ts` — wires the worker's callbacks into the store
- `src/services/transcription/asyncTranscriptionState.ts` — the long-take routing decision
  the drain consults

## Related

- [covered-pure-helper](covered-pure-helper.md) — the general form of the split this queue
  is the largest instance of
- [resolve-after-insert](resolve-after-insert.md) — how a drained job hands off to the feed
  without the take ever disappearing
- [idempotent-rpc](idempotent-rpc.md) — the submit side, keyed off `storageObjectKey(job)`
- [fail-safe-destructive-gating](fail-safe-destructive-gating.md) — the rule governing when
  the drain is allowed to delete the WAV or the uploaded audio
- [002-on-device-transcription](../../decisions/002-on-device-transcription.md)
- [003-cloud-transcription](../../decisions/003-cloud-transcription.md)
- [009-submit-idempotency](../../decisions/009-submit-idempotency.md)
- [feature-voice-journaling](../../intent/feature-voice-journaling.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
