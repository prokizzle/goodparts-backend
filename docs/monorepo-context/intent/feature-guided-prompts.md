# Feature: Guided Prompts

## What

The record card never shows a blank invitation. It shows a single gentle question,
large and centred, with the microphone directly beneath it.

**Where prompts come from.** Two sources, in priority order:

1. **Prompts the app generates for you after analysing your entries.** Once an
   entry has been processed, the backend proposes follow-up questions tied to
   what it heard — a part it wants to know more about, a person who keeps coming
   up, a gap it noticed. These carry a priority and the highest-priority one is
   shown first, except in the first-session case below, which is promoted ahead of
   them.
2. **A daily reflective prompt built on-device from your own parts and the people
   you have mentioned** ("What is *the Inner Critic* trying to protect you from?",
   "What's alive in your relationship with *Sam* right now?"). This rotates once
   per local day and is stable within the day, so the card does not shuffle every
   time you open the app. It is always present as the last option, so there is
   never a state with nothing to answer.

**The first one back.** Once a user's very first recording has been analysed, the
card leads with a prompt that names something found in that entry — a part, or a
person — ahead of everything else, because priority ranks prompts against each
other and knows nothing about it being someone's first day. If that entry turned
up no parts and no people, the card still leads with a question about the entry
itself, quoting its own subject or the user's own words; the generic daily
question is not good enough on the one occasion the app most needs to sound like
it listened. Prompts about an entry arrive shortly after the analysis finishes
rather than with it, so until one does the card looks exactly as it always does —
nothing is held open waiting for it. Recording a second entry ends this for good.

**Swiping between them.** When more than one prompt is available the card becomes
a horizontal pager with page dots. Swiping moves between prompts; the one on
screen is the one the microphone records against. When only one option exists the
pager collapses to plain text — no dots, no swipe affordance implying more.

**Only answerable prompts appear here.** Prompts the app raises that are *not*
answered by speaking — "are these two parts the same?", "would you like to rename
this part?" — never reach the record card. They are acted on where they belong,
in the parts and mentions surfaces, as a banner with the actual choice attached.
The record card is reserved for prompts a recording answers.

**Answering.** Tapping the microphone while a generated prompt is showing records
against that prompt: the entry is attributed to it, the prompt is marked answered
so it stops being offered, and the card advances to the next one rather than
repeating the question just answered. A prompt is only consumed when a recording
genuinely started and stopped — a recording that failed to start leaves the prompt
in the pool.

**Speaking freely instead.** Whenever a generated prompt is showing, a quiet
secondary link — "or just speak freely" — starts an unattributed entry. The prompt
is a suggestion, never a gate.

**Before you have any history.** A brand-new user has no parts, no mentions, and no
generated prompts. Two answers captured during onboarding — the part that shows up
most often for you, and what brought you here — seed the first prompts so the very
first question already sounds like it is about you. The seed retires by itself the
moment real parts, real mentions, or real generated prompts exist. The onboarding
answer never becomes a real part in your catalogue.

**Freshness.** Generated prompts arrive after processing finishes rather than with
it, so the list updates on its own while the app is open — a new prompt appears
without needing a relaunch or a pull-to-refresh.

## Why

The hardest moment in a journalling app is the empty screen. "Record something"
asks the user to do the work of choosing a subject before they have done any of
the work of reflecting. A specific, gentle question removes that step.

Prompts drawn from the user's own parts and people do something a generic prompt
library cannot: they make the app feel like it remembered. Returning after a few
days to "When did *the Perfectionist* show up recently — and what set it off?"
signals continuity, which is the whole point of a longitudinal journal.

Retiring answered prompts matters as much as generating them. A prompt that keeps
reappearing after you answered it reads as the app not listening — precisely the
opposite of the feeling this product is built to produce.

The escape hatch is not a concession. Some sessions arrive with their own subject,
and a prompt that cannot be ignored is a prompt that makes the app feel like
homework.

## Acceptance Criteria

- The record card always displays exactly one prompt, and there is always at least
  one prompt available regardless of account age or history.
- Generated prompts are ordered by priority, highest first, ahead of the daily
  reflective fallback. One exception, below: a first-session prompt is promoted to
  the front regardless of its priority, because the moment it answers is gone by
  the second entry.
- A user with exactly one entry, once it has been analysed, is shown a prompt about
  something found in that entry first — and a prompt about the entry itself when it
  yielded no parts or people. With nothing yet to say about it, the card is
  unchanged: no placeholder and no reserved space.
- Recording against a prompt that names a part or a person stores the resulting
  entry against that part or person, not only against the prompt.
- With more than one prompt available, the card can be swiped horizontally and
  shows one page dot per prompt with the current one marked.
- With exactly one prompt available, no dots and no pager are shown.
- Recording against a generated prompt attributes the resulting entry to that
  prompt and marks it answered.
- An answered prompt is removed from the card's rotation without waiting for a
  reload; the card advances to the next prompt rather than repeating.
- A recording that never actually starts does not consume the prompt on screen.
- Prompts that ask the user to merge or rename something never appear on the
  record card; they are surfaced on the parts or mentions surface with their
  action attached.
- While a generated prompt is showing, a visible option to record a free entry
  instead is available, and using it produces an entry attributed to no prompt.
- The daily reflective prompt is drawn from the user's own parts and mentioned
  people where any exist, and does not change within a local calendar day.
- A user with no parts and no mentions still sees a prompt shaped by their
  onboarding answers; that seeded prompt disappears once real material exists.
- The onboarding answer used to seed prompts never appears in the parts catalogue.
- Newly generated prompts become available while the app is open, without a
  relaunch.
- If the prompt list shrinks while the user is partway through the pager, the
  selection stays valid rather than pointing past the end.

## Related

- [Project intent](./project-intent.md)
- [Voice journaling](./feature-voice-journaling.md) — the recording this prompt starts
- [IFS parts](./feature-ifs-parts.md) — one source of prompt subjects
- [People and mentions](./feature-people-and-mentions.md) — the other source
- [Insights](./feature-insights.md) — the other thing analysis produces
- [Onboarding](./feature-onboarding.md) — captures the two prompt seeds
- [Pipeline visibility](./feature-pipeline-visibility.md) — prompts appear after processing
- [ADR 004: Supabase over Firebase](../decisions/004-backend-supabase-over-firebase.md) — where generated prompts live and how they arrive live
- [ADR 005: Zustand for state](../decisions/005-state-management-zustand.md) — how the prompt pool is held client-side
- [ADR 013: Recording surface](../decisions/013-recording-surface.md) — the card the prompt sits on
- [Pattern: covered pure helper](../knowledge/patterns/covered-pure-helper.md) — prompt selection and filtering live in tested pure code

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
