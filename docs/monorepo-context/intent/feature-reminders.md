# Feature: Reminders

## What

An optional recurring nudge to check in, described in settings as "gentle nudges
to check in" rather than as a streak or a target.

**Off until asked for.** Reminders are off by default. Permission to send
notifications is requested during onboarding and explicitly marked optional there;
declining it does not affect anything else in the app.

**What the user configures.** Three things, on one settings screen:

- **On or off**, as a single switch at the top. Everything below only appears once
  it is on, so the screen is one row when the feature is unused.
- **A time of day**, shown in twelve-hour form. The hour steps by one and wraps
  around midnight; the minute steps in five-minute increments and wraps at the
  hour. The default is 7:30 in the morning.
- **Which days**, as seven day circles that toggle independently. The default is
  weekdays. Any combination is allowed.

**Two rules that keep the setting honest.** Turning reminders on while no days are
selected selects weekdays rather than enabling a reminder that would never fire.
Clearing the last remaining day turns reminders off rather than leaving the switch
on with nothing scheduled. In both cases the visible switch matches what will
actually happen.

**Applied immediately.** Every change — the switch, the time, a day — takes effect
the moment it is made. There is no save button and no confirmation step.

**Summarised where it is entered.** The settings row that leads to this screen
reads back the current schedule in one line — part of day, time, and days, as in
"Morning · 7:30am · weekdays" — or simply "Off". The days are described the way a
person would say them: "every day", "weekdays", "weekends", or the specific list.

**Survives restarts.** The schedule is stored on the device and re-applied when the
app starts, so it keeps firing across relaunches and updates. If reminders were
turned off since the last run, any leftover schedule is cleared rather than left
firing.

**The notification itself.** Titled "A moment with your parts", with the body "Take
a breath and check in with how you're feeling." It invites; it does not report a
streak, count a missed day, or imply a debt.

**Failure is quiet.** If a reminder cannot be scheduled — permission revoked at the
system level, an unsupported environment — the app does not error at the user or
block the settings screen. The rest of the app is unaffected.

## Why

A journalling habit fails on the trigger, not on the writing. Most people who want
to reflect daily do not decide against it; they simply never encounter a moment
that reminds them. A nudge at a time the user chose is the smallest intervention
that fixes that.

The tone is a product decision, not copywriting trim. Streak-preservation and
guilt language work for fitness apps and are actively harmful here — a user who
opens an IFS journal because a notification told them they were failing is
starting from exactly the self-criticism the app exists to help them notice. So
the reminder invites and never scores.

Defaulting to off, and asking for the permission as explicitly optional, follows
from the same place. This app records the most private thing a person has. Anything
it does uninvited costs more trust than the feature is worth.

The two consistency rules exist because a schedule that claims to be on while
firing nothing is worse than one that is honestly off: the user believes they are
covered, notices nothing arrives, and concludes the app is broken.

## Acceptance Criteria

- Reminders are off by default and send nothing until explicitly enabled.
- Notification permission is requested during onboarding as optional; declining
  blocks nothing else.
- The settings screen shows only the on/off switch while reminders are off, and
  reveals the time and day controls once on.
- The time defaults to 7:30 in the morning and the days default to weekdays.
- The hour control steps by one and wraps around the full day.
- The minute control steps in five-minute increments and wraps within the hour.
- Each of the seven days can be toggled independently, in any combination.
- Enabling reminders while no days are selected selects weekdays.
- Clearing the last selected day turns reminders off.
- Every change is applied immediately, with no save step.
- The settings row summarising reminders reads "Off" when disabled, and otherwise
  states part of day, time, and days, naming common day sets as "every day",
  "weekdays", or "weekends".
- The schedule persists across app restarts and is re-applied on launch.
- Turning reminders off clears any previously scheduled notifications, including
  after a restart.
- A stored schedule that is missing, corrupt, or out of range falls back to the
  defaults rather than failing.
- The notification invites reflection and never references streaks, counts, or
  missed days.
- A failure to schedule or cancel does not surface as an error to the user or
  prevent other settings from working.

## Related

- [Project intent](./project-intent.md)
- [Onboarding](./feature-onboarding.md) — where the optional notification permission is requested
- [Voice journaling](./feature-voice-journaling.md) — what the reminder invites
- [Privacy controls](./feature-privacy-controls.md) — the other on-device, opt-in preferences
- [Guided prompts](./feature-guided-prompts.md) — what waits on the record card when the user arrives
- [ADR 001: Tech stack](../decisions/001-tech-stack.md) — the notification and storage capabilities relied on
- [ADR 010: Sentry for error monitoring](../decisions/010-error-monitoring-sentry.md) — how quiet scheduling failures are still reported
- [ADR 011: Testing strategy](../decisions/011-testing-strategy.md) — why the schedule rules are expressed as tested pure logic
- [ADR 012: Design system](../decisions/012-design-system.md) — the settings screen's typography and controls
- [Pattern: covered pure helper](../knowledge/patterns/covered-pure-helper.md) — day-set maths and summary copy live in tested pure code
- [Pattern: theme via useTheme](../knowledge/patterns/theme-via-usetheme.md) — how the settings controls stay correct in dark mode

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
