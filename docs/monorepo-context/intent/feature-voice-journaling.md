# Feature: Voice Journaling

## What

The user speaks; the app turns it into a journal entry and sends it off to be analyzed. This
is the only way entries are created — there is no typing path.

**Starting a take.** The journal screen carries a record card. The user can speak freely, or
speak against the prompt shown on the card (see
[Guided Prompts](feature-guided-prompts.md)). Either way one tap starts, and a second tap
stops. An insight can also be opened as a recording, which starts a take framed by that
observation (see [Insights](feature-insights.md)).

**While recording.** A recording surface stays on screen for the whole take, so the user can
move between tabs, read an old entry, or look at a part, and still see how long they have
been speaking and stop from wherever they are. It can be collapsed to a slim bar, and it
never covers the tab bar. The user does not see their words during the take — the entry is
written up after they stop.

**Limits and interruptions.** A single take runs up to 30 minutes. About five minutes before
that limit the app says so, and at the limit it stops the take on its own — the entry is
still captured and saved rather than discarded. Recording is foreground-only: leaving the
app stops the take, and again the audio already captured is kept and turned into an entry.

**After stopping.** The entry appears in the feed immediately as a card that says it is
still being written up, and becomes the real entry when it is saved. If transcription
fails, the card says so and offers two actions: try again, which re-uses the same recording
rather than asking the user to speak it over, or discard, which drops the card and deletes
the audio. A take captured with no connection waits in that state and finishes when the
device is back online. Nothing about this survives only in memory — a take interrupted by
the app being killed is still there on relaunch.

**Where the words are turned into text.** The user chooses this during onboarding and can
change it later in settings. The choice is presented in plain language and is the user's,
not a silent default (see [on-device transcription](../decisions/002-on-device-transcription.md)
and [cloud transcription](../decisions/003-cloud-transcription.md)).

**The feed.** Entries are listed newest first under a day header, with a greeting that shows
the current streak and when the last entry was. The list can be filtered to everything, the
ones still being analyzed, the finished ones, or the failed ones, and pages in more entries
as the user scrolls. Under an active filter or with no connection, it stops auto-loading
rather than pulling page after page looking for matches.

**A single entry.** Opening an entry shows its title (or the date, when analysis has not
named it yet), the time, a status badge, and what the user actually said. Once analysis
finishes it also shows the mood and themes detected, a written reflection, the parts that
showed up with the lines that revealed them, and the people and places mentioned. If
analysis failed, the entry says so in the user's language and offers to run it again.

**Free use.** A user without a subscription gets five entries. The sixth attempt raises the
paywall before recording starts, not after they have spoken (see
[Subscription and Trial](feature-subscription-and-trial.md)).

## Why

The product's central bet is that a person mid-feeling will talk for four minutes and will
not type for four minutes. Removing the keyboard removes most of the reason journal entries
do not get written, so every decision in this feature is aimed at the gap between "I have a
feeling" and "it is recorded": one tap to start, no waiting for a transcript after stopping,
no lost take when the phone rings or the app is killed, and a paywall that interrupts before
someone speaks rather than after.

The corollary is that a recording the user has already made is treated as expensive. A
failed transcription is a retry, not a re-record. An interrupted take is saved, not
discarded. A background stop produces an entry.

## Acceptance Criteria

- A user can record an entry from the journal screen with a single tap, either free-form or
  against the displayed prompt.
- The transcript is visible and growing while the user is still speaking, not only after
  they stop.
- A live take remains visible and stoppable from every tab, and can be collapsed without
  being stopped.
- A take reaching 30 minutes stops on its own and still produces an entry; the user is
  warned roughly five minutes ahead.
- Sending the app to the background stops the take and still produces an entry.
- Between stopping and the entry being saved, the feed shows a placeholder card for that
  take.
- A failed transcription offers retry and discard; retry re-uses the same recording, and
  discard removes both the card and the audio.
- A take captured offline is preserved and completes when connectivity returns.
- Killing the app mid-flight does not lose a take that has already been recorded.
- Retrying a save never produces two journal entries for one recording.
- The user chooses where transcription happens during onboarding and can change it in
  settings.
- The feed lists entries newest first, can be filtered to processing, complete, or failed,
  and loads further pages on scroll when unfiltered and online.
- An entry screen shows what the user said even while analysis is still running.
- A failed entry can be re-analyzed from the entry screen.
- A free user is shown the paywall on their sixth entry attempt, before recording begins.

## Related

- [Project Intent](project-intent.md)
- [On-device transcription](../decisions/002-on-device-transcription.md)
- [Cloud transcription](../decisions/003-cloud-transcription.md)
- [Recording surface](../decisions/013-recording-surface.md)
- [Submit idempotency](../decisions/009-submit-idempotency.md)
- [Durable transcription queue](../knowledge/patterns/durable-transcription-queue.md)
- [Idempotent RPC](../knowledge/patterns/idempotent-rpc.md)
- [Fail-safe destructive gating](../knowledge/patterns/fail-safe-destructive-gating.md)
- [Pipeline Visibility](feature-pipeline-visibility.md) — what happens to the entry next
- [Guided Prompts](feature-guided-prompts.md) — what the user is invited to speak about
- [Subscription and Trial](feature-subscription-and-trial.md) — the free-entry gate
- [Onboarding](feature-onboarding.md) — the transcription choice and mic permission
- [Privacy Controls](feature-privacy-controls.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
