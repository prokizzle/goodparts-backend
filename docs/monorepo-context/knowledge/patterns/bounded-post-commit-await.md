# Pattern: Bounded Post-Commit Await

## Description

Once an irreversible commit has succeeded, every subsequent `await` in the same
function is both **bounded** (wrapped in a timeout) and **swallowed** (`.catch(()
=> {})`). Nothing after the commit may reject, because the caller treats a
rejection as "the save failed" and retries — and a retry after a successful
commit is exactly what produces a duplicate.

The irreversible leg itself is bounded but **not** swallowed: a hung network must
not wedge the single-flight background worker, so the submit gets a generous
timeout and its rejection propagates.

## When to Use

- Any function whose contract is "this succeeded" but which does extra work after
  the point of no return: refreshing local state, notifying a hook, stamping a
  durable record, emitting analytics.
- Especially when the caller is a retrying worker. In this app the background
  transcription drain treats a rejection from `saveEntry(...)` as a retriable
  failure and retains the WAV, so a slow post-submit reload surfacing as a
  rejection would produce a second entry for one recording.

## Pattern

1. Perform the irreversible call under a generous timeout. Let it throw.
2. Capture whatever identifier the commit returned — it is the reconciliation key
   for everything downstream.
3. For each post-commit step: wrap in a shorter timeout, `await` it, and
   `.catch(() => {})`.
4. Write down what degradation each swallowed step causes, so the swallow is a
   decision rather than an oversight.

## Example

`src/store/journalStore.ts`, `addEntry`. The two timeouts and their asymmetry are
declared together:

```ts
// The entry save runs on the decoupled background-transcription worker, which has
// no timeout of its own (removing that avoids turning a slow post-submit reload
// into a false failure + duplicate). So bound the two legs HERE: the irreversible
// SUBMIT is bounded so a hung network can't wedge the single-flight worker; the
// post-submit REFRESH is bounded AND swallowed so a slow reload never fails an
// already-succeeded save. Generous on submit so a genuinely slow (not hung)
// network isn't turned into a spurious retry/duplicate.
const SUBMIT_TIMEOUT_MS = 45_000;
const RELOAD_TIMEOUT_MS = 30_000;
```

The irreversible leg throws; the post-commit hook and the reload do not:

```ts
entryId = await withStoreTimeout(
  sb.submitEntry(trimmed, audioDuration, promptId, hooks?.clientKey),
  SUBMIT_TIMEOUT_MS,
  SUBMIT_TIMEOUT_MESSAGE,
);

// ...

if (hooks?.onEntrySubmitted) {
  await withStoreTimeout(
    Promise.resolve(hooks.onEntrySubmitted(entryId)),
    SUBMIT_HOOK_TIMEOUT_MS,
    'Submit hook timed out',
  ).catch(() => {});
}
await withStoreTimeout(get().loadAll(), RELOAD_TIMEOUT_MS, 'Reload timed out').catch(() => {});
```

`SUBMIT_HOOK_TIMEOUT_MS` is `5_000` — deliberately much shorter than the submit's
45s, because the hook only stamps `submittedEntryId` onto the persisted job. The
comment records the degradation the swallow accepts:

> Failing to stamp submittedEntryId degrades to the pre-existing behaviour (a
> possible duplicate if the take is retried), which is strictly better than
> manufacturing one here.

`Promise.resolve(...)` around the hook matters: a hook that throws
*synchronously* would escape a bare `await hooks.onEntrySubmitted(entryId)`
before the timeout wrapper could catch it.

`withStoreTimeout` is a plain race with no `AbortController`. That is why the
catch around the submit deliberately does **not** try to reconcile a timeout
against an existing entry — see
[inferring success from timeout](../anti-patterns/inferring-success-from-timeout.md).

## Files Using This Pattern

- `src/store/journalStore.ts` — `addEntry` (text path, both Supabase and
  Firebase branches) and `submitAudioEntry` (audio path) share the same shape:
  bounded submit that throws, then bounded-and-swallowed hook, reload, and
  placeholder insert.
- `src/services/recording.ts` — `discardUploadedAudio` applies the same rule to a
  cleanup step: bounded, swallowed after a Sentry report, with the original error
  rethrown immediately after.

## Related

- [Inferring success from timeout](../anti-patterns/inferring-success-from-timeout.md)
- [Resolve after insert](resolve-after-insert.md)
- [Durable transcription queue](durable-transcription-queue.md)
- [Idempotent RPC](idempotent-rpc.md)
- [009 — Submit idempotency](../../decisions/009-submit-idempotency.md)
- [004 — Supabase over Firebase](../../decisions/004-backend-supabase-over-firebase.md)
- [Voice journaling](../../intent/feature-voice-journaling.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
