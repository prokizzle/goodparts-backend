# Pattern: Fail-Safe Destructive Gating

## Description

A destructive action (deleting a file, an uploaded object, a persisted job) is
allowed only when the failure that triggered the cleanup **proves** the thing
being cleaned up is unreferenced. The gate is written as an allowlist of
provably-safe conditions, so anything unrecognised — a timeout, a dropped
connection, a new server error string — falls through to "keep the data".

The decision is extracted into a pure predicate in its own module, so the branch
that decides whether a user loses a recording is unit-testable in isolation from
the native-touching code that calls it.

## When to Use

- After an irreversible remote commit fails, and the client must decide whether
  to clean up a resource it created in a prior step.
- Whenever the two error directions have asymmetric cost. Here a wrong `false`
  leaks one object into a private bucket; a wrong `true` destroys a recording the
  user cannot re-make. When the costs are asymmetric, the default must be the
  cheap mistake.
- Whenever the caller is a module excluded from coverage collection
  (`src/services/recording.ts` is), which makes an inline `if` the one branch in
  the feature that nothing can test. See
  [covered pure helper](covered-pure-helper.md).

Do **not** use a timeout, an abort, or a generic `catch` as evidence of failure.
A client-side timeout in this codebase is a bare promise race with no
`AbortController`: it neither cancels the in-flight RPC nor learns whether the
server committed. See
[inferring success from timeout](../anti-patterns/inferring-success-from-timeout.md).

## Pattern

1. Enumerate the failures that **prove** the remote side did nothing — typically
   the rejections raised before the server's first insert, plus local rejections
   that never reached the network.
2. Return `true` only for those. Return `false` for everything else, explicitly,
   with the asymmetry written down.
3. Export the exact rejection strings from the module that owns the policy, so
   the thrower and the matcher cannot drift.
4. Make the call site rethrow the **original** error immediately after the
   cleanup attempt, so a cleanup problem cannot mask the real failure.

## Example

`src/services/audioCleanupPolicy.ts` — the whole module exists to hold this one
predicate:

```ts
/**
 * Exceptions `submit_audio_entry` raises BEFORE its `insert into public.entries`
 * (auth check, empty path, IDOR path-ownership check). Each one proves no entry
 * row exists — the function's transaction rolls back anything it touched first,
 * so there is nothing left pointing at the uploaded object.
 */
const PRE_INSERT_SERVER_REJECTIONS = new Set([
  'not_authenticated',
  'empty_storage_path',
  'storage_path_not_owned',
]);

export function shouldDiscardUploadedAudio(e: unknown): boolean {
  if (isExpectedGateRejection(e)) return true;
  const message = errorMessage(e);
  return (
    message === TRANSCRIPTION_HANDLER_UNCONFIGURED ||
    PRE_INSERT_SERVER_REJECTIONS.has(message)
  );
}
```

Its doc comment states the asymmetry as the reason for the default:

> Deliberately fail-safe: an unrecognized error returns `false` and the object is
> kept. A wrong `false` costs one stranded object in a private bucket; a wrong
> `true` costs the user their recording.

The call site in `src/services/recording.ts`, inside the drain loop's catch
around the audio admit:

```ts
if (shouldDiscardUploadedAudio(e)) {
  await discardUploadedAudio(path);
}
throw e;
```

`discardUploadedAudio` is itself bounded and swallows every failure after a
Sentry report, and the original admit error is rethrown untouched — so a failed
cleanup never replaces the real reason the job failed, and the job still lands in
the normal failure path with its local WAV retained for Retry.

The gate is honoured on the server side too. The idempotency migration for
`submit_audio_entry` in the `feeling-mindful-supabase` repo deliberately raises a
**new, unrecognised** message (`audio_entry_conflict_unresolved`) on its
unreachable conflict-unresolved branch, rather than reusing one of the three
pre-insert strings — because reusing one would delete audio that a committed
entry still points at.

## Files Using This Pattern

- `src/services/audioCleanupPolicy.ts` — the predicate, plus the exported
  `TRANSCRIPTION_HANDLER_UNCONFIGURED` string it matches on.
- `src/services/__tests__/audioCleanupPolicy.test.ts` — the coverage the
  extraction buys.
- `src/services/recording.ts` — the drain loop's audio-admit catch; also
  `discardUploadedAudio`, whose doc restates the gating requirement.
- `src/supabase/journal.ts` — `deleteEntryAudio`'s doc makes gating on the
  predicate a caller obligation.
- `src/data/trial.ts` — `isExpectedGateRejection`, the trial/quota half of the
  proof set.

## Related

- [Inferring success from timeout](../anti-patterns/inferring-success-from-timeout.md)
- [Covered pure helper](covered-pure-helper.md)
- [Durable transcription queue](durable-transcription-queue.md)
- [Idempotent RPC](idempotent-rpc.md)
- [003 — Cloud transcription](../../decisions/003-cloud-transcription.md)
- [009 — Submit idempotency](../../decisions/009-submit-idempotency.md)
- [Voice journaling](../../intent/feature-voice-journaling.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
