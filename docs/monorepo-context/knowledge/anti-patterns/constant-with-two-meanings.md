# Anti-Pattern: A Constant That Encodes a Product Decision AND Serves as a Logic Threshold

## Description

One exported constant used for two things at once: as the value some behaviour is
*configured* to (a product decision, changeable), and as the threshold some predicate
*compares against* (a structural fact, not changeable with it). This works exactly as
long as the two meanings happen to want the same number. When the product decision
changes — which is the only reason a product constant exists — the comparison silently
becomes a different comparison, and nothing fails.

The failure is invisible at the call site. The line reading `index > INITIAL_INDEX` does
not look wrong; it looks like it is referring to the thing it means. The bug is that it
is referring to a thing whose value is someone else's to change.

## When to Watch For It

- A constant's name describes a *choice* — `INITIAL_`, `DEFAULT_`, `PREFERRED_` — and it
  appears on the right-hand side of a `>`, `<`, `>=`, `===`, or in a `slice`/index
  expression.
- A single value is imported by both a configuration site (what the component is set to)
  and a derivation site (what some state is computed from).
- Two constants currently hold the same number, and the reason given for not splitting
  them is that they are the same number.
- An index constant lives in a different file from the array it indexes, so nothing
  checks it is in range.

## The Anti-Pattern

`RECORDING_SHEET_INITIAL_INDEX` named the snap index the recording sheet opens at. The
sheet first shipped opening **docked**, so the constant was `0`. The component derived
its `expanded` state from the sheet's snap index by comparing against it:

```tsx
// src/components/recording/RecordingSheet.tsx — the shape that broke
const [expanded, setExpanded] = useState(false);
...
onChange={(index) => setExpanded(index > RECORDING_SHEET_INITIAL_INDEX)}
```

That reads as "expanded means past the docked position". It is only that while
`RECORDING_SHEET_INITIAL_INDEX === 0`. The constant was carrying two meanings that
coincided at zero:

- **where the sheet opens** — a product decision
- **which index counts as collapsed** — a fact about the two-entry `snapPoints` array

## The Incident

Seen on device, opening docked was wrong: the docked bar shows only a timer, so the live
transcript — the thing worth watching while you speak — sat behind a swipe nothing
prompted anyone to discover. PR #177 (`8229d5a`) changed the opening position to
expanded: `RECORDING_SHEET_INITIAL_INDEX = 1`.

The first commit of that PR seeded `useState` from the constant, which fixed the initial
render. It left the `onChange` comparison alone, where the same edit had quietly rewritten
it into `index > 1` — **false at both snap points**, because the sheet only ever reports
`0` or `1`.

The sheet has exactly two consumers of `expanded`: whether the expanded content is
mounted at all, and whether the status row's screen-reader label appends
"Swipe up for controls." So the consequence was:

- opening the sheet looked correct (the seed was right)
- collapsing to `0` and re-expanding to `1` produced a sheet physically at the 420pt
  detent with **no content mounted** — an empty expanded sheet
- VoiceOver kept telling a user who had already swiped up to swipe up

Checking the opening state alone still looked right, which is why the round trip is the
test that matters.

Caught in review by Sentry Seer and Copilot, fixed in `5dfaf6d` before #177 merged, so no
build shipped with it. What it cost was a review cycle and the demonstration that the
latent hazard — `index > INITIAL_INDEX` — had been sitting on `main` since `bdc0ba4`,
correct only by coincidence.

This was the second of three defects in the same component from one root: a value whose
meaning depended on context living somewhere else. First the tab bar height, duplicated
per-variant until `TAB_BAR_OCCUPIED_HEIGHT` centralised it; then `INITIAL_INDEX` as a
threshold; then (in `aa6ac0d`) index constants pointing into a `snapPoints` array declared
in a different file, where `enableDynamicSizing` defaulting to `true` could append a third
detent and re-sort the list out from under them.

## The Rule

**Split the constants, and route every derivation through one predicate.**

A product decision gets its own constant. The structural fact gets its own constant. No
comparison references the product one.

```ts
// src/components/recording/recordingSheetState.ts

/** Snap index a freshly-shown sheet opens at: EXPANDED. (product decision) */
export const RECORDING_SHEET_INITIAL_INDEX = 1;

/** Snap index of the collapsed (docked) sheet — index 0 of `snapPoints`. (fact) */
export const RECORDING_SHEET_COLLAPSED_INDEX = 0;

export function isRecordingSheetExpanded(index: number): boolean {
  return index > RECORDING_SHEET_COLLAPSED_INDEX;
}
```

Both derivations of `expanded` — the initial seed and every subsequent `onChange` — go
through the one predicate, so they cannot disagree:

```tsx
const [expanded, setExpanded] = useState(isRecordingSheetExpanded(RECORDING_SHEET_INITIAL_INDEX));
...
onChange={(index) => setExpanded(isRecordingSheetExpanded(index))}
```

The predicate is written as `>` rather than `=== 1` deliberately: a future third snap
point is expanded by default, and the library's `-1` (closed) reads as collapsed, which is
the safe side.

## The Related Lesson: Assert Relationships, Not Values

The test that existed before the change was:

```ts
describe('RECORDING_SHEET_INITIAL_INDEX', () => {
  it('opens docked, not expanded — recording must not yank the screen open', () => {
    expect(RECORDING_SHEET_INITIAL_INDEX).toBe(0);
  });
});
```

That test restates the constant. Editing the constant to `1` requires editing the test to
`1`, after which it passes — while the logic consuming the constant is broken. A test that
pins a value can only ever tell you the value is the value.

The replacement asserts what must stay true *between* things:

```ts
// each index constant resolves to the height it names
expect(RECORDING_SHEET_SNAP_POINTS[RECORDING_SHEET_COLLAPSED_INDEX]).toBe(
  RECORDING_SHEET_COLLAPSED_HEIGHT,
);
expect(RECORDING_SHEET_SNAP_POINTS[RECORDING_SHEET_INITIAL_INDEX]).toBe(
  RECORDING_SHEET_EXPANDED_HEIGHT,
);

// the count the index semantics rest on
expect(RECORDING_SHEET_SNAP_POINTS).toHaveLength(2);

// the predicate across a collapse then re-expand — the opening state alone looked fine
expect(isRecordingSheetExpanded(RECORDING_SHEET_INITIAL_INDEX)).toBe(true);
expect(isRecordingSheetExpanded(RECORDING_SHEET_COLLAPSED_INDEX)).toBe(false);
expect(isRecordingSheetExpanded(RECORDING_SHEET_INITIAL_INDEX)).toBe(true);
```

Adding or removing a snap point now fails here instead of silently re-pointing
`INITIAL_INDEX` at a different detent. `aa6ac0d` verified this red by adding a third
detent: `RECORDING_SHEET_INITIAL_INDEX` then resolved to the wrong height and two
assertions failed.

The same reasoning moved the load-bearing `BottomSheet` props out of JSX literals into
`recordingSheetLayoutProps()`. Each had a comment above it explaining why it must not
change, and a comment cannot fail CI — deleting `enableDynamicSizing={false}` left the
whole suite green.

## Files Where the Correction Lives

- `src/components/recording/recordingSheetState.ts` — the split constants,
  `isRecordingSheetExpanded()`, `RECORDING_SHEET_SNAP_POINTS`, and
  `recordingSheetLayoutProps()`
- `src/components/recording/RecordingSheet.tsx` — both derivations route through the
  predicate; layout props are spread from the helper
- `src/components/recording/__tests__/recordingSheetState.test.ts` — the relationship
  assertions and the collapse/re-expand round trip
- `src/components/navigation/tabBarMetrics.ts` — the earlier instance of the same root:
  one source of truth for a value two components had each hardcoded

## Related

- [013 — Recording Surface: a Docked Bottom Sheet](../../decisions/013-recording-surface.md)
- [Covered Pure Helper](../patterns/covered-pure-helper.md)
- [Config Contract Test](../patterns/config-contract-test.md)
- [Theme via useTheme](../patterns/theme-via-usetheme.md)
- [Voice Journaling](../../intent/feature-voice-journaling.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
