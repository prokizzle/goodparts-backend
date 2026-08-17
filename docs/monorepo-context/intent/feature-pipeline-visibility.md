# Feature: Pipeline Visibility

## What

Speaking an entry is fast. Turning it into transcript, parts, people,
relationships, and insights is not — it happens elsewhere and takes time. This
feature is everything the app shows about that gap.

**In the app chrome, immediately.** The moment a recording stops, the top-bar
peek accounts for it from every tab. It states which of three things is true:
still being turned into text, saved but waiting because there is no connection,
or unable to finish. There is deliberately no "done" state on this surface —
when the work succeeds the real entry and its pipeline job replace it.

**Recovery wherever the take is shown.** A take that could not finish explains
what went wrong in plain language, states that the recording itself is safe, and
offers two actions: try again, or discard. Trying again re-uses the same recording
rather than asking the user to speak it over. Discarding removes both the take
and the recording.

**In-flight entries, grouped.** Below the greeting, a "Coming in" section lists
every entry currently being worked on, each showing what is happening to it right
now. The section disappears entirely when nothing is in flight — it is never an
empty shelf.

**On the top bar, always.** A persistent indicator carries how many entries are
being processed and how many need attention. It stays pinned while the feed
scrolls, so an entry's progress is reachable from anywhere in the journal, and it
always opens the activity screen. The in-flight peek strip's chevron separately
expands and collapses its compact drawer, so neither control changes meaning with
invisible state. When several entries share a stage, the peek can name it; when
their stages differ, it describes the group neutrally and its progress track
represents the group rather than whichever entry happens to come first. The drawer
remains a short preview and states exactly how many entries continue on the full
activity screen.

**The activity screen.** A dedicated screen titled around what the app is tending
merges local transcription takes with server pipeline jobs, newest first, and
groups them into four sections: working now, waiting, needs you, and finished
today. A filter narrows both sources to processing, complete, or failed. Pending
failures keep Retry and Discard on this screen; pipeline rows open their detailed
journey. When a filter matches nothing, the screen says so and points at the
other filters rather than implying the journal is empty.

**A single entry's journey.** Opening any job shows its full path as a vertical
spine of stages, each named twice: gently for the user ("Tidying the words",
"Listening for parts", "Noticing who came up", "Mapping relationships", "Sensing
the shape", "Weaving connections") and technically for anyone who wants the
detail. Completed stages are marked done, the current one is marked active with
its sub-step, and later ones are marked upcoming. A failed job marks the stage
that failed and shows the failure there. A finished job offers a way straight into
the resulting entry.

**Live, not polled by hand.** Progress updates arrive on their own while a screen
is open. The user never pulls to refresh to find out whether something moved.

**A foreground handoff.** When analysis finishes while the active user is away
from the Journal and that entry, one privacy-safe banner offers to open the entry.
Nearby completions collapse into one route to Activity. It waits behind recording,
the app lock, and recording-owned modals, then expires; the same completion push is
suppressed in the foreground so the user never gets two announcements. Tapping a
completion notification from outside the app opens that entry. Android production
builds carry the matching Firebase client configuration, and EAS sends those pushes
through a dedicated FCM V1 service account.

**Honest about entries that predate all of this.** Older entries with no recorded
progress are shown as finished rather than parked forever in a waiting state that
will never resolve. An entry in a state the app genuinely does not recognise is
surfaced as needing attention rather than silently hidden.

## Why

The processing gap is the app's single largest trust risk. A user speaks something
personal, the screen returns to a feed, and nothing they said is visible. Without
an explicit account of what is happening, the only available conclusions are "it
was lost" or "it is broken" — and the natural response to both is to record it
again, which makes the problem worse.

Showing the work also reframes the wait. The stage names are written to describe
attention rather than computation: the app is *listening for parts*, not running
an inference request. Time spent watching that is time spent understanding what
the app actually does with an entry, which is the same understanding the parts and
insights surfaces depend on.

Recovery is a separate need from progress. A failure with no route back is a lost
recording, and a lost recording is unrecoverable in a way a lost API call is not —
the user cannot say the same thing twice. So every failure state carries both a
retry that reuses the original audio and an explicit discard, and the copy says
out loud that the recording is safe.

The surfaces exist at two distances deliberately: the top-bar peek answers "where
did the thing I just said go" and "is anything still happening" from anywhere;
the activity screen answers "what exactly, and how far along" for anyone who
wants it.

## Acceptance Criteria

- A just-finished recording appears in the top-bar peek and activity screen
  without waiting for any backend round trip.
- Both surfaces distinguish being transcribed, waiting for connectivity, and failed.
- A pending take is never shown in a completed state; a successful entry replaces it.
- A failed take states that the recording is safe, and offers retry and discard.
- Retry reuses the existing recording and returns the card to its in-progress
  state; it never requires the user to speak again.
- Discard removes the card and the underlying recording.
- The in-flight section on the journal is hidden entirely when nothing is in
  flight.
- The top-bar indicator reflects both the number of entries being processed and
  the number needing attention, stays visible while the feed scrolls, and opens
  the activity screen.
- A multi-entry top-bar peek names a stage only when the entries share it; mixed
  stages use neutral group copy and group progress rather than presenting the
  first entry as the whole queue.
- When the compact drawer cannot show every in-flight entry, its link to the full
  activity screen states exactly how many entries are not shown.
- The activity screen merges pending takes and pipeline jobs newest-first. The
  existing batched resolve-after-insert handoff replaces a successful take with
  its entry, and the screen groups both sources as working now, waiting, needs
  attention, and finished today.
- Filtering the activity screen never produces a section the list would not then
  render; an empty result explains that the filter, not the journal, is empty.
- Each job row shows a one-line, plain-language description of its current state,
  including the reason when it is waiting or failed.
- A job's detail view shows every stage of its path, marked done, active,
  upcoming, or failed, with both a gentle and a technical name.
- A failed job's detail identifies which stage failed and shows the failure text.
- A completed job's detail offers direct navigation to the resulting entry.
- Progress updates appear while a screen is open, without manual refresh.
- A newly enriched entry offers one foreground handoff outside the Journal and its
  own detail screen; nearby completions coalesce and repeat transitions do not.
- The handoff waits behind recording, app lock, and recording-owned modals; uses
  generic copy; and honors accessibility announcement, Reduce Motion, and timeout.
- Completion pushes remain visible in the background, are suppressed in the
  foreground, and route notification taps to the matching entry. Android builds
  initialize the configured Firebase application and EAS has an FCM V1 sender.
- Entries with no recorded progress information are presented as finished, not as
  perpetually pending.
- An entry in an unrecognised state is presented as needing attention.
- Opening the same job from several places does not multiply the work of watching
  it, and closing every view of it stops that work.

## Related

- [Project intent](./project-intent.md)
- [Voice journaling](./feature-voice-journaling.md) — what produces the work being watched
- [IFS parts](./feature-ifs-parts.md) — one output of the pipeline
- [People and mentions](./feature-people-and-mentions.md) — another output
- [Insights](./feature-insights.md) — the post-processing output
- [Guided prompts](./feature-guided-prompts.md) — arrive after processing completes
- [ADR 004: Supabase over Firebase](../decisions/004-backend-supabase-over-firebase.md) — where the pipeline runs and how live progress reaches the client
- [ADR 005: Zustand for state](../decisions/005-state-management-zustand.md) — how job state is held
- [ADR 006: expo-router navigation](../decisions/006-navigation-expo-router.md) — the activity and job-detail routes
- [ADR 010: Sentry for error monitoring](../decisions/010-error-monitoring-sentry.md) — failures the user sees are also reported
- [ADR 016: foreground analysis handoff](../decisions/016-foreground-analysis-handoff.md) — completion signal, dedupe, accessibility, and notification behavior
- [Pattern: durable transcription queue](../knowledge/patterns/durable-transcription-queue.md) — why a pending card survives a relaunch
- [Pattern: resolve after insert](../knowledge/patterns/resolve-after-insert.md) — how a pending card hands off to the real entry
- [Pattern: covered pure helper](../knowledge/patterns/covered-pure-helper.md) — stage maths, grouping, and copy live in tested pure code
- [Anti-pattern: inferring success from timeout](../knowledge/anti-patterns/inferring-success-from-timeout.md) — why elapsed time is never treated as progress

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
