# 013 — Recording Surface: a Docked Bottom Sheet

## Context

The recorder is module-level state in `src/services/recording.ts` — one mic stream, one
timer, one audio session, owned by the service rather than by any screen. In-app
navigation does not change `AppState`, so moving between tabs does not stop a take.

Before this decision the recording UI lived entirely in the journal screen's record
hero. Tabbing away from the journal left the mic live with **no indicator anywhere and
no stop control anywhere**, while the 30-minute duration cap kept counting toward an
auto-stop the user could not see coming. That is a bad outcome for
[voice journaling](../intent/feature-voice-journaling.md) and worse for
[privacy](../intent/feature-privacy-controls.md): an invisible live microphone.

## Decision

Move the live-take UI out of the journal hero into a global recording surface:
`src/components/recording/RecordingSheet.tsx`, a `@gorhom/bottom-sheet` v5 sheet docked
above the tab bar, mounted from `RecordingProvider` (which sits above the tab
navigator). The journal hero collapses and yields while a take runs.

**Mounting.** `shouldShowRecordingSheet({ recording, insightModalOpen })` — recording and
the insight `RecordModal` closed. `RecordModal` renders its own copy of
`RecordHeroRecording`, so showing both would put two live timers and two stop buttons on
screen for one recording.

**Two snap points, and the count is load-bearing.**
`RECORDING_SHEET_SNAP_POINTS = [96, 420]` — collapsed is the live dot, timer, and stop
button; expanded adds the prompt echo, the foreground-only warning, and a larger stop
orb. Expanded is deliberately not full-screen; covering the app would defeat the point.

It also mounts `RecordHeroRecording`'s transcript box, but that box renders only when
`partialTranscript` is non-empty, and `partialTranscript` is never populated during a take
(see [002](002-on-device-transcription.md) — transcription is whole-file, after stop). In
practice nothing appears there today.

**Layout invariants are a covered helper, not literals in JSX.**
`recordingSheetLayoutProps(TAB_BAR_OCCUPIED_HEIGHT)` in `recordingSheetState.ts` returns
every prop whose value is an invariant rather than styling:

- `enableDynamicSizing: false` — v5 defaults it to `true`, in which case the library
  measures content, appends a content-derived detent, and re-sorts, so `index` stops
  naming the detent it names.
- `enablePanDownToClose: false` — a swipe-dismissible sheet strands a live take with no
  stop control, the exact bug this component fixes.
- `detached: true` + `bottomInset` — the library's mechanism for floating above the tab
  bar; `detached` is what makes `bottomInset` lift the sheet rather than only scale
  percentage detents. Anything that spans the tab bar also covers its touch area, which
  would stop the tabs responding while a take runs.

`TAB_BAR_OCCUPIED_HEIGHT` (`src/components/navigation/tabBarMetrics.ts`) is the single
source of truth for how much vertical space the platform's tab bar actually occupies,
including the base variant's floating margin.

**Opening position and collapsed index are separate constants.**
`RECORDING_SHEET_INITIAL_INDEX = 1` (opens expanded) and
`RECORDING_SHEET_COLLAPSED_INDEX = 0`, with one predicate `isRecordingSheetExpanded()`
behind both the initial state seed and every `onChange`.

**Foreground-only, stated in the UI.** `RECORDING_SHEET_FOREGROUND_NOTE` —
"Keep GoodParts open — recording stops if you leave the app." — is rendered in the
expanded sheet.

**Accessibility is part of the decision, not a polish pass.** The collapsed bar is
deliberately *not* an `accessible` container: grouping it would make the bar one focus
target and take Stop out of the accessibility tree, stranding screen-reader users with
no reachable way to end a take. The dot and label are hidden, the timer carries the
announcement via `recordingSheetAccessibilityLabel()`, and the expanded content mounts
only when expanded so a second off-screen Stop button never enters the tree.

## Rationale

- **Docked, not modal.** The sheet exists so a take stays visible and stoppable from
  every tab. A modal that covers the app would make the take visible but stop the user
  browsing; a hero that only exists on one screen makes it stoppable only there.
- **Opens expanded, reversing the original choice.** It first shipped opening docked, on
  the reasoning that a recording which yanks the screen open is worse than one that waits
  to be asked. That was reversed so the prompt echo, the foreground-only warning, and a
  full-size stop target are visible without a gesture nobody had reason to discover.
  Collapsing is still one swipe away and the sheet still never covers the tab bar.

  **The reversal was argued on a false premise and the record should say so.** The stated
  reason at the time was that the docked bar hides "the live transcript — the thing worth
  watching while you speak". There is no live transcript: transcription runs on the whole
  WAV after stop. The change may still be right on the remaining grounds above, but it was
  never validated on a device, so treat it as unsettled rather than decided.
- **Reuse `RecordHeroRecording` for expanded content.** One visual language for "a take
  is running" rather than a second implementation that drifts from the first.
- **Say the foreground-only truth out loud.** Recording is foreground-only *by
  construction*: `app.json` sets `enableBackgroundPlayback: false` and
  `enableBackgroundRecording: false` on the `expo-audio` plugin so it stops emitting
  `FOREGROUND_SERVICE*` permissions and the `AudioControlsService` that trip Google
  Play's undeclared-foreground-service warning, and
  `shouldStopRecordingOnAppState()` stops the take on `background` **and** `inactive`. A
  persistent, app-wide recording surface implies durability the architecture does not
  have — the more prominent it is, the more surprising the OS-driven stop becomes — so
  the sheet states it rather than letting the user infer otherwise.
- **Invariants as assertions.** Each of the layout props was once a literal guarded only
  by a comment. A comment cannot fail CI: removing any of them left the whole suite
  green, which is how `enableDynamicSizing` got back to its library default. Moving them
  into a `.ts` helper puts them under the repo's 100% coverage rule — see
  [covered pure helper](../knowledge/patterns/covered-pure-helper.md) and
  [config contract test](../knowledge/patterns/config-contract-test.md).

## Alternatives Considered

- **Keep the recording UI in the journal hero.** The status quo, and the bug: invisible
  and unstoppable from any other tab.
- **Full-screen recording modal.** Guarantees visibility and a stop control, but
  eliminates the "keep browsing while a take runs" property the sheet is built for.
- **A hand-rolled absolutely-positioned banner.** Avoids the `@gorhom/bottom-sheet` +
  `react-native-reanimated` + `react-native-gesture-handler` dependency set, but means
  re-implementing detents, gesture handling, and the collapsed/expanded transition.
  Adopting the library instead is what forced the OTA runtime-version fix in
  [008](008-ota-runtime-version.md) — those are native modules, and publishing JS that
  required them under an unchanged runtime version crashed builds that lacked the pods.
- **Letting the sheet be swipe-dismissible.** Rejected outright: dismissing it removes
  the only stop control on screen.

## Outcomes

- A live take is visible and stoppable from every tab, and the duration cap no longer
  runs down behind an invisible microphone.
- Three separate layout mistakes were shipped and fixed while getting this right: a
  wrong tab-bar height, a misread `bottomInset`, and `enableDynamicSizing` reverting to
  its library default. All three are now encoded in `recordingSheetLayoutProps` with
  tests.
- Using one constant for both the opening position and the collapsed threshold produced
  a real bug — moving the opening position to `1` silently rewrote the expanded check
  into `index > 1`, false at both snap points, so re-expanding after a collapse gave an
  expanded sheet with no content in it. Documented as
  [constant with two meanings](../knowledge/anti-patterns/constant-with-two-meanings.md).
- `promptText` is wired as a prop but not currently passed: the selected prompt lives in
  the journal screen, not in `RecordingProvider`. The prop exists so that stays a
  one-line change. See [guided prompts](../intent/feature-guided-prompts.md).

## Related

- [feature-voice-journaling](../intent/feature-voice-journaling.md)
- [feature-privacy-controls](../intent/feature-privacy-controls.md)
- [feature-guided-prompts](../intent/feature-guided-prompts.md)
- [002 — On-device transcription](002-on-device-transcription.md)
- [008 — OTA runtime version](008-ota-runtime-version.md)
- [014 — Transcribing peek](014-transcribing-peek.md) — the same promotion applied to the
  half of the journey that follows a take
- [012 — Design system](012-design-system.md)
- [Covered pure helper](../knowledge/patterns/covered-pure-helper.md)
- [Config contract test](../knowledge/patterns/config-contract-test.md)
- [Theme via useTheme](../knowledge/patterns/theme-via-usetheme.md)
- [Constant with two meanings](../knowledge/anti-patterns/constant-with-two-meanings.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
