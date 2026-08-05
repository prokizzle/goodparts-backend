# 014 — Transcribing Lives in the Top Bar, Not the Feed

## Context

A take is captured, transcription starts, and the user moves on. Until this decision the
only sign of that work was `src/components/journal/PendingEntryCard.tsx` — a card in the
journal feed, rendered through `journalFeedItems.ts` / `JournalFeedRow.tsx`. That card is
visible only on the journal tab, only once scrolled to, and fixed in the page.

The reported experience was that the take could not be found after recording, and only
became visible again minutes later when the pipeline peek appeared in the top bar. Two
surfaces described adjacent halves of one journey — on-device transcription, then the
server pipeline — and the user lost the first one.

This is the shape [013](013-recording-surface.md) already fixed once: the live-take UI
lived in the journal hero, so tabbing away left a running mic with no indicator anywhere.
The remedy there was to promote the surface above the tab navigator and to refuse to show
two indicators for one job.

## Decision

Fold transcribing into the app top bar's peek region and retire the feed card.

**One occupant, ranked.** `resolvePeekSurface()` in
`src/components/navigation/peekSurfaceState.ts` returns exactly one of `none`, a pending
take, or the pipeline job strip. Recording outranks both — the docked recording sheet from
[013](013-recording-surface.md) owns the full-width role while a take is live. A pending
take then outranks the job strip, because it is the newer half of the same journey and the
only half that can need the user; the jobs stay reachable through the activity button's
drawer, which is deliberately gated on the jobs rather than on the region.

**A failed take outranks a running one.** Within the pending takes, `leadPendingTake()`
promotes a failure over a newer running take regardless of age. The running one resolves
itself; the failed one is stuck until the user acts, and a single-occupant surface that
showed the self-healing one would hide the only actionable state behind work that needs no
attention.

**Status, not progress.** There is no percentage to show — transcription is whole-file
after stop with no live preview (see [002](002-on-device-transcription.md)) — so the panel
reports status and animates an indeterminate sweep. `indeterminate` is true ONLY while
transcription is genuinely running: an offline or failed take is not moving and must not
appear to be.

**The controls came across, and that is the load-bearing part.** Retry and Discard were
the retired card's only reason to be tappable, and they are the only path back from a
failed take: Retry re-enqueues the WAV already on disk rather than asking the user to speak
again, and Discard deletes that audio and its durable queue record. Retiring the card
without them would make a failed transcription unrecoverable and orphan the recording.
`PendingTakePeek` is taller than the one-line job strip specifically so it can hold a
status line, a reason, and two buttons at `HitTarget` size.

**The panel is not an `accessible` container.** Grouping it would make it one focus target
and take Retry and Discard out of the accessibility tree — the same trap
[013](013-recording-surface.md) documents for the collapsed recording bar's Stop button.

**Counting on-device work.** `activityCounts()` folds pending takes into the pipeline
counts behind the activity control, so the processing ring spins during the seconds when
transcription is the only thing running, and a failed take badges the control now that it
has no card of its own.

**The empty feed had to be taught about it.** With no pending row, a user's FIRST take
leaves the feed genuinely empty. `journalEmptyPrompt()` covers that: inviting them to
"speak when you're ready" reads as if the recording was lost and prompts a duplicate, and
blaming a filter is untrue when there is nothing to filter yet. It takes the active and
failed counts **separately** and ranks the failure first — the same ranking
`leadPendingTake` applies to the panel, so the two surfaces cannot disagree. One total
would describe a failed take as "on its way", telling the user to wait for something that
will never arrive while the panel it points at asks them to choose. Both pending messages
render untappable, so a screen reader is not offered an action that does not exist.

**A retry with nothing left to retry clears the take.** A pending take exists only because
a durable job record existed when it was replayed at launch, so a miss at retry time means
the record was removed since and the audio is gone. `retryTranscription` reports the orphan
to Sentry and returns `false`; the caller clears the take. Leaving it would pin a button
that does nothing to every tab — the cost of promoting this surface into app chrome is that
a stuck state is no longer something the user can scroll past.

**Decisions in `.ts`, animation in `.tsx`.** `collectCoverageFrom` holds `src/**/*.ts` at
100% and excludes `.tsx` entirely, so what to show, when to show it, which controls are
offered, and how the counts combine all live in `peekSurfaceState.ts`. The slide-down
(reanimated `SlideInUp`/`SlideOutUp`, keyed by occupant so a swap plays a real exit rather
than swapping text in place) and the shimmer live in the components. See
[covered pure helper](../knowledge/patterns/covered-pure-helper.md).

## Rationale

- **The bar is where the user already looks for background work.** The pipeline peek had
  already trained that. Adding a second, differently-shaped indicator on one tab for the
  earlier half of the same job is the exact duplication [013](013-recording-surface.md)
  ruled out.
- **Motion is the point, not decoration.** The complaint was that the card could not be
  found. A surface that slides out of the bar is seen arriving; one fixed in a scrolled
  list is not.
- **An indeterminate sweep is the honest visual.** A fill implies a fraction. The only
  fraction available would be time-elapsed against a guess, which stalls near the end and
  lies about what is known.

## Alternatives Considered

- **Keep the card and add the peek.** Two indicators for one take, which is the rule
  [013](013-recording-surface.md) set. Also leaves the controls on a surface the user
  cannot find.
- **Keep a slim placeholder row in the feed.** Holds the take's position and avoids a
  briefly empty feed, but re-creates the second indicator and leaves Retry/Discard homeless
  or duplicated.
- **Move only the transcribing state; leave failures on a card.** Tempting, because a
  one-line strip cannot hold buttons. Rejected: it splits one take's states across two
  surfaces, and the state left behind is the one that needs the user most. The panel was
  made tall enough instead.
- **A time-estimate progress fill.** Consistent with the job rows beside it, but the number
  is fabricated. Rejected on the same grounds [013](013-recording-surface.md) records for
  the "live transcript" premise: do not build UI on a signal that does not exist.

## Outcomes

- Transcribing is visible from every tab, and the recording the user just made is
  accounted for continuously from capture through to an enriched entry.
- A failed take now pins the panel until Retry or Discard is chosen. That is intended — it
  is actionable and both exits are one tap away — but it is the first surface in the app
  that persists on user inaction, and worth watching.
- `EmptyPrompt` gained an optional `onPress`; without it the prompt renders as plain text
  rather than a button that does nothing.

## Related

- [013 — Recording surface](013-recording-surface.md) — the precedent, and the
  no-two-indicators rule
- [002 — On-device transcription](002-on-device-transcription.md) — why there is no
  progress to show
- [011 — Testing strategy](011-testing-strategy.md) — the 100% `.ts` threshold this is
  shaped around
- [012 — Design system](012-design-system.md)
- [Covered pure helper](../knowledge/patterns/covered-pure-helper.md)
- [Theme via useTheme](../knowledge/patterns/theme-via-usetheme.md)

## Status

- **Created**: 2026-08-05 (Phase: Build)
- **Status**: Accepted
- **Ticket**: GOO-345
