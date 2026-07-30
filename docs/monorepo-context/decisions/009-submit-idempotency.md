# 009 — Client-supplied idempotency key on `submit_entry`

## Context

Saving a journal entry is the one irreversible step in the recording flow. The
background transcription worker drains a durable queue, and on success calls the
store's `addEntry`, which issues the `submit_entry` RPC. If that call appears to
fail, the worker retains the WAV and the persisted job so the user can retry —
which is correct when the submit really did fail, and produces a duplicate entry
when it did not.

The client cannot tell those apart. `withStoreTimeout` in
`src/store/journalStore.ts` is a bare `Promise.race` against a 45 s timer
(`SUBMIT_TIMEOUT_MS = 45_000`) with no `AbortController`:

```ts
entryId = await withStoreTimeout(
  sb.submitEntry(trimmed, audioDuration, promptId, hooks?.clientKey),
  SUBMIT_TIMEOUT_MS,
  SUBMIT_TIMEOUT_MESSAGE,
);
```

It cannot cancel the in-flight RPC and it cannot learn whether the server
committed. The server may commit seconds after the client has given up. The same
is true of a dropped connection or a process kill mid-flight.

Two earlier attempts narrowed the window without closing it:

1. **`submittedEntryId` on the durable job** (`f53ae8c`). The moment the submit
   RPC returns, the entry id is stamped onto the persisted `TranscriptionJob`,
   before queue cleanup. On the next drain, `isAlreadySubmitted(job)` routes the
   job to finish handoff instead of transcribing and submitting again. This
   closes the *kill between commit and cleanup* window. It does nothing for the
   *server committed, client saw a timeout* window, because in that case there
   is no id to stamp.

2. **Transcript-text reconciliation** (added in `f53ae8c`, removed in
   `306b840`). On timeout, the client searched recently loaded entries for one
   with a matching trimmed transcript and, on a match, resolved as success. This
   was reverted: text equality is not identity, and a false match was worse than
   the duplicate it prevented. Resolving `addEntry` made the drain take its
   **success** path, which deletes the WAV — where throwing retains it for
   Retry. A false positive therefore converted a recoverable duplicate into an
   unrecoverable deletion, with the pending card resolved, no Sentry event, and
   no retry affordance. See
   [inferring-success-from-timeout](../knowledge/anti-patterns/inferring-success-from-timeout.md).

The remaining window can only be closed on the server, by giving it enough
information to recognise a repeat of a submission it has already admitted.

## Decision

`submit_entry` accepts an optional client-supplied idempotency key,
`p_client_key`, stored as `entries.client_submit_key` and enforced by a
**partial unique index on `(user_id, client_submit_key)`** (migration
`20260729000001_submit_entry_idempotent_key`, in the `feeling-mindful-supabase`
repo; applied to production 2026-07-29). A repeat submit with the same key
returns the entry the server already admitted instead of creating a second one.

**The key is `${jobId}-${createdAt}`**, produced by
`storageObjectKey(job)` in `src/services/transcriptionQueue.ts`:

```ts
export function storageObjectKey(job: Pick<TranscriptionJob, 'jobId' | 'createdAt'>): string {
  return `${job.jobId}-${job.createdAt}`;
}
```

The key is passed down from `recording.ts` — the only module that holds the job
— through `onTranscribed(text, durationSec, promptId, jobId, clientKey)`, rather
than being rebuilt downstream where the job is not in scope.

**Sending the key is optional at the call site, and that is deliberate.**
`src/supabase/journal.ts` omits the property entirely when there is no key
rather than sending `null`:

```ts
const { data, error } = await supabase.rpc('submit_entry', {
  p_transcript: trimmed,
  p_audio_duration: audioDuration ?? null,
  p_prompt_id: promptId ?? null,
  ...(clientKey ? { p_client_key: clientKey } : {}),
});
```

**Shipped state.** Both halves are live. The migration was applied to production on
2026-07-29; the client change landed on `main` in #184/#186. The order was forced, and
the constraint generalises: the server must accept the key before any client sends it,
because a database without the migration has no 4-arg overload and would fail every save.

The 3-arg and 4-arg RPCs are distinct Postgres signatures, and `p_client_key`
has **no default**, deliberately, so neither call shape is ambiguous to the
overload resolver. Omitting the property selects the 3-arg form — which is
exactly the pre-key behaviour, and the only form a database without the
migration would have.

**The audio path.** `submit_audio_entry` carries the equivalent through
`audio_object_key`, which the client derives from the *same*
`storageObjectKey(job)` — it is already the Storage object key the WAV was
uploaded under. A retry of the same job re-derives the same key, re-upserts the
same object, and re-presents the same identifier to the server.

## Rationale

### Why the client cannot resolve a timeout alone

A timeout is a statement about the client's patience, not about the server's
state. Without an `AbortController` the RPC is still running; even with one,
cancellation is a client-side abandonment, not a server-side rollback. Any
client-side reconciliation must therefore *guess*, from data it can observe,
whether a write it cannot see happened. The only observable candidates —
transcript text, timestamps, duration — are attributes, not identities, and two
takes of the same sentence are legitimately distinct entries.

Guessing wrong in the "yes it committed" direction destroys the recording, which
is the user's actual artefact. Guessing wrong in the "no it didn't" direction
creates a duplicate the user can delete. Those costs are not symmetric, which is
why the client's rule is to throw on a timeout and let the take be retried —
the same fail-safe rule
`src/services/audioCleanupPolicy.ts` applies to deleting uploaded audio
([fail-safe-destructive-gating](../knowledge/patterns/fail-safe-destructive-gating.md)).

A server-side key removes the guess. The retry is not "was it saved?" — it is
"save this, keyed", and the server answers from its own committed state.

### Why the key is `${jobId}-${createdAt}`

The key has to satisfy two properties at once: **unique per submission**, and
**identical across a retry of the same submission**.

`jobId` alone fails the first. It is `transcriptionSeq`, a per-app-session
monotonic counter seeded from whatever survives in the persisted queue at
startup. In the common case the queue is empty on launch, so the counter resets
to 0 and `nextJobId()` mints `"1"` again — a brand-new take can collide with an
unrelated earlier take's jobId if the worker has not drained it yet.

`createdAt` supplies the missing uniqueness without breaking the second
property. It is epoch-ms stamped **once**, by `recording.ts`'s synchronous stop
path — the impure boundary — and thereafter only carried:

> The reducers only carry it — never generate it — so the persisted job, the
> pending card, and the feed ordering all share one `createdAt` that is stable
> across a kill + rehydrate.

A retry re-enqueues the same persisted `TranscriptionJob`: same `jobId`, same
`createdAt`, so the same key. The queue reducers in `transcriptionQueue.ts` do
no wall-clock reads and no `Math.random`, precisely so this stays true and the
module can be unit-tested deterministically to 100 %.

### Why the index is composite on `(user_id, client_submit_key)`

The key is client-supplied, and it is derived from a small per-device counter
and a timestamp — it is short, guessable, and not globally unique by
construction. A unique index on `client_submit_key` alone would mean one
account's key could collide with another's: at best a spurious conflict, at
worst key squatting, where a client that submits a key first causes another
user's genuine submission to resolve to an entry that is not theirs.

Scoping the index by `user_id` makes the uniqueness the server enforces exactly
the uniqueness the client can actually guarantee — a per-device monotonic
counter plus a stop timestamp is unique within one user's own device, and claims
nothing beyond it.

The index is **partial** so that rows submitted without a key are not indexed at
all, rather than relying on NULL semantics to keep them from interfering. The
3-arg call shape stays exactly as it was.

## Alternatives Considered

**Nothing — accept the duplicate.** The status quo before this decision. A
duplicate entry is user-visible, is analysed by the pipeline twice (real backend
cost), and consumes a second trial entry against the quota gate.

**Client-side reconciliation by transcript text.** Implemented and reverted in
`306b840`. See the Context section: a false match deletes the recording. This is
now recorded as an anti-pattern.

**Reconciliation by an `AbortController` plus a follow-up read.** Rejected:
aborting the fetch does not roll back the server transaction, and a follow-up
read still has to match on attributes — the same identity problem, with more
moving parts.

**A UUID minted per submit attempt.** Rejected: it satisfies uniqueness but not
retry-stability. A retry that mints a fresh UUID is indistinguishable from a new
submission, which is the exact failure the key exists to prevent. Persisting the
UUID on the job would work — but the job already carries a pair of fields that
are unique per submission and stable across retries, and reusing them means one
derivation (`storageObjectKey`) serves both the Storage object key and the
idempotency key, with one place to test.

**A globally unique index on `client_submit_key`.** Rejected — see the
composite-scope rationale above.

## Outcomes

- The "server committed, client saw a timeout" window is closed for the
  transcript path: the retry sends the same key and the server returns the
  already-admitted entry id.
- `storageObjectKey` is a single pure, covered function serving two purposes
  (Storage object key and idempotency key), so the collision-safety argument is
  stated and tested once.
- The client's timeout behaviour is unchanged and remains deliberately
  pessimistic: throw, retain the WAV, offer Retry. The key makes that retry
  safe; it does not license the client to infer success.
- `src/services/audioCleanupPolicy.ts` documents the pre-key contract
  (`submit_audio_entry` was not idempotent on `audio_path`) and its rule is
  unaffected either way: a timeout still never proves the admit failed, so
  deleting uploaded audio on one is still wrong.

## Related

- [idempotent-rpc](../knowledge/patterns/idempotent-rpc.md)
- [inferring-success-from-timeout](../knowledge/anti-patterns/inferring-success-from-timeout.md)
- [durable-transcription-queue](../knowledge/patterns/durable-transcription-queue.md)
- [fail-safe-destructive-gating](../knowledge/patterns/fail-safe-destructive-gating.md)
- [bounded-post-commit-await](../knowledge/patterns/bounded-post-commit-await.md)
- [resolve-after-insert](../knowledge/patterns/resolve-after-insert.md)
- [004-backend-supabase-over-firebase](004-backend-supabase-over-firebase.md)
- [feature-voice-journaling](../intent/feature-voice-journaling.md)
- [feature-subscription-and-trial](../intent/feature-subscription-and-trial.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
