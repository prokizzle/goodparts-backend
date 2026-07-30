# Feature: Onboarding

## What

First launch holds a short animated splash — long enough that the moment is seen —
then routes either into onboarding or straight to the journal, depending on
whether onboarding has been completed before. Completion is remembered on the
device, so the flow runs once.

The flow is a sequence of full-screen steps with a progress indicator, a back
control, and a skip control available throughout.

1. **Welcome.** "You are many parts." A one-line statement of what the app is: a
   quiet place to listen to them, spoken freely, on the user's terms.
2. **What IFS is.** "There are no bad parts." A plain-language introduction to the
   model the whole app rests on — managers keep you organised, exiles hold old
   pain, firefighters react fast to protect you, and Self can lead them all.
3. **How it works.** Four beats: record (a minute or an hour), transcribe (and it
   is never used to train AI), reflect (the app gently names the parts it hears),
   return (revisit them and get to know them over time).
4. **Where your words become text.** When more than one transcription option is
   offered, the user chooses between them here, with the trade-off stated and any
   consent captured at the point of choosing. The step is skipped entirely when
   only one option exists. Either way the choice is changeable later in settings,
   and the screen says so.
5. **Permissions.** Microphone is requested and marked required. Notifications
   (for gentle reminders) and biometric lock (to keep entries private) are
   requested and marked optional. Each row can be granted individually and shows
   a confirmation once granted. Declining an optional one does not block
   continuing, and the screen states that all of these can be changed later.
6. **Who shows up for you most often.** A short list of recognisable archetypes —
   inner critic, perfectionist, people-pleaser, withdrawer — plus "someone else".
   The screen says the choice can be renamed later.
7. **What brought you here.** Stress and overwhelm, relationships, understanding
   myself, or habits and patterns. The screen states plainly that this tunes the
   very first prompts and that anything can be explored later.

**The two answers are prompt seeds, nothing more.** They shape the first questions
the record card asks so a brand-new account does not open on generic copy. The
archetype picked in step 6 never becomes a real part in the catalogue, and the
seed stops being used as soon as real parts, real mentions, or real generated
prompts exist.

**Whatever recording needs is prepared in the background.** If the chosen way of
turning speech into text requires a one-time preparation, it starts as soon as
onboarding opens and runs while the user reads. Finishing onboarding never waits
on it. If that preparation fails, the failure is surfaced later at the record
control — which can retry — and never as an onboarding step the user cannot get
past.

**Skipping is real.** Skip finishes onboarding at any point, persisting whatever
answers were given so far, and lands the user on the journal.

## Why

The app asks for two unusual things in the first thirty seconds: permission to
listen, and a willingness to think about oneself as plural. Neither survives being
sprung on someone. The IFS step exists because "parts" is the vocabulary every
other screen uses, and a user who has not met the idea will read the parts
catalogue as the app telling them what is wrong with them rather than as a map of
protectors doing their jobs.

Permissions are asked for with their reasons attached, and only the microphone is
required, because a first-run flow that demands notifications and biometrics
before showing anything reads as extraction. Being explicit that everything is
changeable later lowers the cost of saying yes and of saying no.

The two personalisation questions are worth a step each because the alternative —
a brand-new user meeting a generic prompt — is the weakest possible first
impression of a product whose entire value proposition is that it remembers you.
They are cheap to answer and they retire themselves, so they cost nothing later.

Making background preparation non-blocking is the outcome of a real failure: an
earlier version held the final step until preparation reached a ready state, which
trapped users behind a failed download with no way forward and no way back. The
rule now is that onboarding always terminates, and anything that can fail is
retried at the point of use.

## Acceptance Criteria

- The splash is shown for a visible minimum on launch, and the app routes onward
  only once both the destination is known and that minimum has elapsed.
- A user who has completed onboarding is routed to the journal and never sees the
  flow again.
- If the completion check cannot be resolved, the user is routed into onboarding
  rather than left on the splash.
- Every step shows progress, and back and skip are reachable throughout.
- The transcription-choice step appears only when more than one option is offered,
  and the flow's step count and progress indicator adjust accordingly.
- The microphone is presented as required; notifications and biometric lock are
  presented as optional and can be declined without blocking progress.
- Each permission can be granted individually and shows a granted state once
  allowed.
- The permissions and transcription steps both state that the choice is changeable
  later in settings.
- Skipping at any point completes onboarding, persists the answers given so far,
  and lands on the journal.
- Completing or skipping onboarding never waits on any background preparation.
- A failure in background preparation does not block, interrupt, or reverse
  onboarding; it is surfaced later at the record control with a way to retry.
- A failure to save the onboarding answers does not prevent onboarding from being
  marked complete.
- The archetype chosen during onboarding influences the first prompts and does not
  appear in the parts catalogue.
- Both onboarding answers stop influencing prompts once real parts, mentions, or
  generated prompts exist.
- Corrupt or unrecognisable stored onboarding answers are treated as absent rather
  than causing an error on the journal.

## Related

- [Project intent](./project-intent.md)
- [Voice journaling](./feature-voice-journaling.md) — what onboarding prepares for
- [IFS parts](./feature-ifs-parts.md) — the vocabulary introduced in step 2
- [Guided prompts](./feature-guided-prompts.md) — consumes the two onboarding answers
- [Privacy controls](./feature-privacy-controls.md) — the lock and transcription choices offered here
- [Reminders](./feature-reminders.md) — the optional notification permission asked for here
- [Subscription and trial](./feature-subscription-and-trial.md) — what happens after the free entries run out
- [ADR 002: On-device transcription](../decisions/002-on-device-transcription.md) — the preparation warmed in the background
- [ADR 003: Cloud transcription](../decisions/003-cloud-transcription.md) — the alternative offered at the choice step
- [ADR 006: expo-router navigation](../decisions/006-navigation-expo-router.md) — the splash and onboarding routes
- [ADR 012: Design system](../decisions/012-design-system.md) — the typography and palette these screens use
- [ADR 013: Recording surface](../decisions/013-recording-surface.md) — where a failed preparation is retried
- [Pattern: covered pure helper](../knowledge/patterns/covered-pure-helper.md) — step navigation and copy live in tested pure code
- [Pattern: theme via useTheme](../knowledge/patterns/theme-via-usetheme.md) — how these screens stay correct in dark mode

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
