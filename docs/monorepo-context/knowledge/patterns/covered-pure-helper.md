# Pattern: Covered Pure Helper

## Description

Every branch decision a component makes lives in a `.ts` module next to it. The `.tsx`
file reads the answer and renders it. The component keeps no conditional logic of its own
beyond mounting what the helper says to mount.

This is a direct consequence of how coverage is configured. `collectCoverageFrom` in
`package.json` is `src/**/*.ts` — `.tsx` is not collected at all — with a 100% global
threshold, and `@testing-library/react-native` was deliberately removed so there is no
render-test path. A decision written inline in JSX is therefore a decision nothing can
test and nothing will notice breaking. Moving it one file over makes it a covered unit.

The same reasoning applies to impure modules that are explicitly excluded from coverage
(`src/services/recording.ts`, `src/store/journalStore.ts`, `src/hooks/useRecordingFlow.ts`,
`src/supabase/journal.ts`): a branch written inline in any of those is untestable for the
same reason, so it is extracted into a covered `.ts` helper too.

See [011-testing-strategy](../../decisions/011-testing-strategy.md) for why the suite is
shaped this way.

## When to Use

- Any `if`, ternary, or comparison inside a `.tsx` file that changes what the user sees.
- Any literal prop value that is load-bearing rather than cosmetic — a snap index, a
  layout flag whose library default is wrong, a threshold. A comment saying "do not change
  this" cannot fail CI; an assertion can.
- Any branch inside a coverage-excluded module, especially one guarding an irreversible
  action (submitting an entry, deleting a file).
- Any constant duplicated across two files that must agree.

Not needed for pure presentation: style objects, static copy strings with no variants, and
layout that has only one possible outcome.

## Pattern

1. Create `<componentName>State.ts` (or a domain-named `.ts`) beside the component.
2. Export the predicates, constants and prop bundles the component needs. Keep them pure:
   no I/O, no `Date.now()`, no `Math.random()`, return new values rather than mutating.
3. Give each export a doc comment stating the failure it prevents, not just what it does.
4. Write the test file under `__tests__/`. It is now reachable.
5. The `.tsx` imports and calls. It contains no second copy of the rule.

Two structural details that matter in practice:

- **One predicate, every caller.** If two places derive the same boolean, they must call
  the same function, or they can disagree. In `RecordingSheet.tsx` the initial `expanded`
  seed and the `onChange` handler both call `isRecordingSheetExpanded`.
- **Separate constants for separate meanings.** A constant that answers two questions will
  eventually be changed to answer one of them and silently break the other. See
  [constant-with-two-meanings](../anti-patterns/constant-with-two-meanings.md).

## Example

From `src/components/recording/recordingSheetState.ts`:

```ts
/**
 * Pure visibility/labelling rules for the global recording sheet.
 *
 * Split out of RecordingSheet.tsx because .tsx carries no coverage (jest
 * `collectCoverageFrom` is `src/**\/*.ts` only) while .ts is held to 100% — the
 * codebase's standing convention of pushing every branch decision into a covered
 * pure helper and leaving the component as thin glue.
 */

export const RECORDING_SHEET_COLLAPSED_INDEX = 0;

/**
 * Whether a snap index means the sheet is expanded.
 *
 * The single predicate behind both derivations of the component's `expanded` state — the
 * initial seed and every subsequent onChange — so the two cannot disagree.
 */
export function isRecordingSheetExpanded(index: number): boolean {
  return index > RECORDING_SHEET_COLLAPSED_INDEX;
}
```

The load-bearing prop bundle from the same file — these were literals in the JSX, each
with a comment explaining why it must not change, which meant deleting any of them left
the suite green:

```ts
export function recordingSheetLayoutProps(
  tabBarOccupiedHeight: number,
): RecordingSheetLayoutProps {
  return {
    index: RECORDING_SHEET_INITIAL_INDEX,
    snapPoints: [...RECORDING_SHEET_SNAP_POINTS],

    // @gorhom/bottom-sheet v5 defaults this to TRUE, and with it on useAnimatedDetents
    // measures the content, appends a content-derived detent to snapPoints and re-sorts —
    // so the list gains a third entry whose position depends on how tall the content
    // rendered, and `index` stops selecting the detent it names.
    enableDynamicSizing: false,

    // A live take must never be swipe-dismissible: losing the sheet strands the recording
    // with no stop control anywhere on screen, which is the exact bug this component fixes.
    enablePanDownToClose: false,

    detached: true,
    bottomInset: tabBarOccupiedHeight,
  };
}
```

And the corresponding glue in `src/components/recording/RecordingSheet.tsx` — the whole
component's conditional surface is two calls and a mount check:

```tsx
const [expanded, setExpanded] = useState(isRecordingSheetExpanded(RECORDING_SHEET_INITIAL_INDEX));
const layoutProps = useMemo(() => recordingSheetLayoutProps(TAB_BAR_OCCUPIED_HEIGHT), []);

return (
  <BottomSheet
    {...layoutProps}
    onChange={(index) => setExpanded(isRecordingSheetExpanded(index))}
    ...
```

A second example of the same shape applied to a coverage-excluded module rather than a
component — `isAlreadySubmitted` in `src/services/transcriptionQueue.ts`, extracted out of
`recording.ts` because it is the branch that decides whether an entry gets submitted twice:

```ts
export function isAlreadySubmitted(job: Pick<TranscriptionJob, 'submittedEntryId'>): boolean {
  return typeof job.submittedEntryId === 'string' && job.submittedEntryId.length > 0;
}
```

## Files Using This Pattern

- `src/components/recording/recordingSheetState.ts` ← `src/components/recording/RecordingSheet.tsx`
- `src/components/recording/recordModelStatus.ts` ← `src/components/recording/RecordModal.tsx`
- `src/components/navigation/tabBarUtils.ts`, `tabConfig.ts`, `tabBarMetrics.ts` ←
  `NativeTabBar.ios.tsx` / `NativeTabBar.android.tsx`
- `src/services/recordingFlowMessages.ts`, `src/services/recordingUtils.ts` ←
  `src/hooks/useRecordingFlow.ts` (coverage-excluded)
- `src/services/transcriptionQueue.ts`, `src/store/pendingTranscriptions.ts` ←
  `src/services/recording.ts` and `src/store/journalStore.ts` (both coverage-excluded)
- `src/services/audioCleanupPolicy.ts`, `src/services/transcriptionOfflineState.ts`,
  `src/services/transcription/asyncTranscriptionState.ts`
- `src/store/journalStoreSelectors.ts`, `src/store/entriesPagination.ts`,
  `src/store/dateHelpers.ts`, `src/hooks/whisperPrepUtils.ts`

## Related

- [011-testing-strategy](../../decisions/011-testing-strategy.md) — why `.tsx` carries no
  coverage and render tests were abandoned
- [013-recording-surface](../../decisions/013-recording-surface.md) — the component this
  pattern's main example belongs to
- [config-contract-test](config-contract-test.md) — the same idea applied to configuration
  values rather than component logic
- [constant-with-two-meanings](../anti-patterns/constant-with-two-meanings.md) — the
  failure mode when one extracted constant answers two questions
- [durable-transcription-queue](durable-transcription-queue.md) — the largest instance of
  this split: a pure reducer against a coverage-excluded impure edge

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
