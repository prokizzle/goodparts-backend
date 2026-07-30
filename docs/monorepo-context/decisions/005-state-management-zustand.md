# 005 — State Management: a single Zustand store

## Context

Nearly everything the app displays is derived from one server-owned dataset: entries,
the IFS parts detected in them, the people and places mentioned, generated insights,
server-suggested prompts, trial usage, and the live status of the analysis pipeline.
These are not independent domains — saving one entry changes the entry list, the parts
list, the mentions list, the insights list, the prompt list, and the trial counter, all
at once, because the backend pipeline rewrites all of them.

Three additional forces shaped the choice:

1. **Two backends behind one surface.** Every read and write has a Supabase branch and a
   legacy Firebase/Firestore branch (see
   [004-backend-supabase-over-firebase](004-backend-supabase-over-firebase.md)). Screens
   must not know which one is live.
2. **Writes originate outside React.** A background transcription worker, a push
   notification handler, and the root layout's Sentry wiring all need to read or mutate
   app state with no component in scope.
3. **Optimistic UI for in-flight recordings.** A take that is still transcribing shows as
   a card in the feed before any server row exists, and has to disappear in the same
   render in which the real entry appears — otherwise the user briefly sees their entry
   twice.

## Decision

**Zustand 5** (`zustand ^5.0.14`), one store: `src/store/journalStore.ts`
(`useJournalStore`). No provider, no slices-per-domain split, no second store.

Around it:

- **`reselect ^5.2.0`** for memoised derived state, in
  `src/store/journalStoreSelectors.ts` — `selectStreakDays`, `selectLastEntryLabel`,
  `selectDisplayEntries`, `selectTopInsight`, `selectGeneratedPrompts`,
  `selectPartitionedJobs`. Input selectors are identity functions over one array;
  everything expensive is computed in a `createSelector`.
- **Atom-level subscription at every call site.** Components select one field:
  `useJournalStore((s) => s.pendingTranscriptions)`, `useJournalStore((s) => s.loadMoreEntries)`.
  There are ~120 such call sites; none select the whole state object.
- **Pure reducers extracted out of the store.** The store's own methods are thin wrappers
  over covered helper modules: `src/store/pendingTranscriptions.ts` (`add` / `fail` /
  `markOffline` / `resolve`), `src/store/entriesPagination.ts` (`nextCursor` /
  `appendPage` / `computeHasMore`), `src/store/dateHelpers.ts`,
  `src/store/onboardingSeedGate.ts`. The store holds I/O and orchestration; the
  decisions live in testable functions.
- **Non-React access via the store object.** `useJournalStore.getState()` is called from
  `src/services/notifications.ts` (push-driven refresh), from settings screens for
  one-shot actions, and `useJournalStore.subscribe(...)` in `app/_layout.tsx` to push the
  authenticated uid into Sentry.

The store itself is excluded from coverage collection (`!src/store/journalStore.ts` in
`collectCoverageFrom`) because it is I/O — see
[011-testing-strategy](011-testing-strategy.md) and
[covered-pure-helper](../knowledge/patterns/covered-pure-helper.md).

## Rationale

- **A module singleton, not a React context.** Because `useJournalStore` is a plain
  object with `getState`, `setState`, and `subscribe`, the background transcription
  worker and the notification handler can drive state without a component tree. A
  Context-based store would have forced those paths through an event bus or a ref
  smuggled out of a provider.
- **Selector-level subscriptions kill the re-render problem that made Context a
  non-starter.** The feed screen re-renders when `entries` changes and not when
  `serverPrompts` does. With a single Context value, every consumer re-renders on every
  field change — unacceptable when a live pipeline pushes status updates for an entry
  several times a second.
- **One store because the data is one graph.** Splitting entries / parts / mentions /
  insights into separate stores would mean a save fans out into four coordinated writes,
  and the "reload everything on pipeline completion" behaviour becomes a cross-store
  transaction. Keeping them together makes `loadAll()` a single `set`, which is also what
  makes the optimistic-card handoff correct: `loadAll`'s `set({ entries })` and
  `resolvePendingTranscription`'s `set({ pendingTranscriptions })` land in the same
  macrotask with no awaited I/O between them, so React batches them into one render — the
  real entry present *and* the pending card gone, never a frame with both.
- **The backend branch is an implementation detail of the store.** Every method starts by
  checking `USE_SUPABASE` and then either calls an RPC in `src/supabase/journal.ts` or
  runs the Firestore path. No screen imports `supabase` or `firebase`.
- **`reselect` rather than in-component `useMemo`.** Streak calculation, entry mapping,
  and prompt generation are shared by several screens; memoising them at the selector
  keeps one cache instead of one per mounting component, and makes them plain functions
  that the test suite can cover directly.

The cost of the single store is that `journalStore.ts` is large (~1,200 lines), well past
the file-size guidance used elsewhere in this codebase. That is accepted deliberately: the
alternative is splitting a set of methods that all mutate the same state and all branch on
the same backend flag, which trades one long cohesive file for several files with a shared
hidden invariant.

## Alternatives Considered

- **Redux Toolkit.** Would give devtools, time-travel, and an enforced action log. Not
  taken: the app has no undo/redo requirement and no multi-writer conflict to inspect, so
  the action/reducer/thunk ceremony would be pure overhead on top of what is essentially
  "call an RPC, then reload". Zustand's `set` inside an async method expresses the same
  thing in one function.
- **React Context + `useReducer`.** Rejected on the two hard constraints above: no
  out-of-React access, and no per-field subscription (every context consumer re-renders on
  any change). Live pipeline progress makes the second one immediately visible.
- **TanStack Query (or SWR) for server state.** A genuine fit for the read path — the data
  *is* server state with cache-and-revalidate semantics. Rejected because the write path
  is not request/response: pipeline progress arrives over Supabase Realtime, and
  optimistic pending-transcription cards are client-owned rows with no server counterpart
  until the entry is admitted. Modelling that as query-cache mutation was more machinery
  than one store plus a pure reducer.
- **MobX.** Observable mutation conflicts with the immutable-update convention used
  throughout this codebase, and would put a second reactivity model next to React's.
- **Per-domain stores (entriesStore, partsStore, …).** Rejected: the pipeline rewrites all
  domains at once, so every write would need to fan out and stay consistent across stores.

## Outcomes

- Screens read state through one hook and never know which backend answered.
- Live pipeline updates repaint only the components that selected the changed field.
- The genuinely tricky logic — pending-card lifecycle, pagination cursors, seed gating —
  lives in pure modules at 100% coverage, while the untestable I/O shell is explicitly
  excluded rather than tested with heavy mocks.
- `journalStore.ts` is the one file that knowingly exceeds the project's size guidance,
  and it is the first place to look for any behaviour that spans entries and their
  derived data.

## Related

- [feature-voice-journaling](../intent/feature-voice-journaling.md)
- [feature-pipeline-visibility](../intent/feature-pipeline-visibility.md)
- [feature-ifs-parts](../intent/feature-ifs-parts.md)
- [feature-people-and-mentions](../intent/feature-people-and-mentions.md)
- [feature-insights](../intent/feature-insights.md)
- [001-tech-stack](001-tech-stack.md)
- [004-backend-supabase-over-firebase](004-backend-supabase-over-firebase.md) — the branch
  every store method carries
- [011-testing-strategy](011-testing-strategy.md) — why the store is coverage-excluded
- [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md)
- [durable-transcription-queue](../knowledge/patterns/durable-transcription-queue.md) —
  the out-of-React writer
- [resolve-after-insert](../knowledge/patterns/resolve-after-insert.md) — the batched
  pending-card handoff

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
