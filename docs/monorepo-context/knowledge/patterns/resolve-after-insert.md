# Pattern: Resolve After Insert

## Description

When an optimistic placeholder is being replaced by the real record, insert the real record
into local state **first**, then drop the placeholder — and do both in the same macrotask,
with no awaited I/O between the two writes.

In GoodParts the placeholder is a pending transcription card in the journal feed. It
appears the moment capture stops and stands in for a take that is still being transcribed
in the background. When the background worker finishes, the entry is committed and the
card is removed. The order of those two store writes is what the user experiences:

- Resolve first, then insert: the take vanishes from the feed for the duration of the
  submit round-trip. On a relaunch-after-kill, where the store starts empty, it vanishes
  entirely until something else reloads it.
- Insert first, then resolve, with an await in between: both are on screen at once —
  the same recording shown twice.
- Insert first, then resolve, in the same macrotask: React batches the two updates into a
  single render. The card is replaced by the entry with no gap and no duplicate.

The pending card and the real entry live in disjoint id spaces (`jobId` versus the entry
id), so the feed merge cannot deduplicate them. "One card per recording across the
transition" is guaranteed by this ordering, not by the merge.

## When to Use

- Any optimistic placeholder handing off to a real persisted record.
- Especially when the insert path involves a network round-trip, because that is when the
  gap is long enough to see.
- Especially when the store may be cold — a relaunch, a fresh session — because then the
  gap is not a flicker, it is a disappearance.

## Pattern

1. `await` the action that inserts the real record into local state. This must be the full
   insert, not just the network call: in this codebase `saveEntry` performs the
   `submit_entry` RPC *and* the subsequent `loadAll`, so by the time it resolves the entry
   is in `entries`.
2. Immediately call the resolve/remove action for the placeholder. No `await`, no promise
   chain, no timer between the two.
3. Apply the identical shape to every path that can retire the same placeholder. A path
   that gets the order wrong reintroduces the bug for its own case only, which is the
   hardest kind to notice.

The third point is why there are three of these in one file rather than one helper: the
paths differ in *what* the insert is (submit a transcript, admit an uploaded audio entry,
or reload an entry committed on a previous run) but not in the ordering rule.

## Example

From `src/hooks/useRecordingFlow.ts`, all three handoff paths. Note that each comment
states the ordering rule explicitly, because the correctness is entirely in the sequence
and nothing in the types enforces it:

```ts
onTranscribed: async (text, durationSec, promptId, jobId, clientKey) => {
  // Resolve-after-insert: saveEntry inserts the real entry (submit_entry +
  // loadAll) and only THEN do we drop the pending card — same macrotask, no
  // awaited I/O between the two store writes — so React 18 batches "entry
  // present + card gone" into a single render (no double-show, no gap).
  await wiring.current.saveEntry(text, durationSec, promptId, jobId, clientKey);
  wiring.current.resolvePendingTranscription(jobId);
},
```

```ts
// Same resolve-after-insert ordering as onTranscribed: the entry was already
// committed on a previous run, so load it into `entries` FIRST and only then
// drop the pending card. On the dominant path — relaunch after a kill — the
// store starts empty, so resolving first would blank the take out of the feed.
onAlreadySubmitted: async (jobId) => {
  await wiring.current.reloadEntries();
  wiring.current.resolvePendingTranscription(jobId);
},
```

```ts
onAudioUploaded: async (storagePath, durationSec, promptId, jobId) => {
  // Same resolve-after-insert shape as onTranscribed: admit the
  // audio-first entry (submit_audio_entry + loadAll) first, THEN drop the
  // pending card — the entry is already in local `entries` by the time it
  // replaces the pending one.
  await wiring.current.submitAudioEntry(storagePath, durationSec, promptId, jobId);
  wiring.current.resolvePendingTranscription(jobId);
},
```

The other half of the contract, from `src/store/pendingTranscriptions.ts` — `resolve` is
a plain removal that returns the same array reference when nothing matches, so a duplicate
or late resolve is a no-op rather than a re-render:

```ts
/**
 * Remove the card matching `jobId`; if absent, return `list` unchanged. This is
 * BOTH the success handoff (entry saved) and the Discard drop.
 */
export function resolve(
  list: PendingTranscription[],
  jobId: string,
): PendingTranscription[] {
  // Same-reference when nothing matches (filter() always allocates), so a no-op
  // resolve/discard doesn't churn subscribers.
  if (!list.some((card) => card.jobId === jobId)) return list;
  return list.filter((card) => card.jobId !== jobId);
}
```

And the merge that relies on the ordering rather than trying to enforce the invariant
itself, from the same file:

```ts
/**
 * No cross-array (pending↔entry) dedup is attempted: pending (`jobId`) and
 * entry (`entryId`) are disjoint id spaces. "One card per recording across the
 * transition" is guaranteed by the temporal resolve-after-insert handoff, not
 * by this merge.
 */
export function mergeForFeed<E>(
  pending: PendingTranscription[],
  entries: E[],
): FeedItem<E>[] {
```

## Files Using This Pattern

- `src/hooks/useRecordingFlow.ts` — `onTranscribed`, `onAlreadySubmitted`, `onAudioUploaded`
- `src/store/pendingTranscriptions.ts` — `resolve`, `mergeForFeed` (the pure half)
- `src/store/journalStore.ts` — `saveEntry` / `submitAudioEntry` / `reloadEntries` perform
  the insert-then-load that makes step 1 a real insert rather than just a network call

## Related

- [durable-transcription-queue](durable-transcription-queue.md) — where the pending card
  comes from and which drain outcome triggers each handoff path
- [covered-pure-helper](covered-pure-helper.md) — why the placeholder reducer is a separate
  pure module from the coverage-excluded hook that sequences it
- [idempotent-rpc](idempotent-rpc.md) — what makes `onAlreadySubmitted` a reachable path
- [005-state-management-zustand](../../decisions/005-state-management-zustand.md)
- [009-submit-idempotency](../../decisions/009-submit-idempotency.md)
- [feature-voice-journaling](../../intent/feature-voice-journaling.md)
- [feature-pipeline-visibility](../../intent/feature-pipeline-visibility.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
