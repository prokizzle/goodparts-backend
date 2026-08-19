# Project Intent: GoodParts

## What

GoodParts is a mobile journaling app built around Internal Family Systems (IFS).

The user speaks a journal entry out loud. The app writes down what they said, then reads it
back to them as structure: which inner parts showed up, who and what they talked about, how
those threads connect to entries they recorded weeks ago, and what might be worth sitting
with next.

The four things the app keeps for a user:

- **Entries** — what they said, in their own words, with the filler and false starts tidied.
- **Parts** — the recurring inner voices the entries reveal, each with a role (manager,
  exile, firefighter, protector, or unknown), a description, and a history of when it spoke.
- **Mentions** — the people, pets, places, and situations that come up, with the detected
  relationship and how warm or tense the speaker sounds toward each.
- **Insights** — observations drawn across entries rather than from any single one.

Everything else in the app exists to get a person from "I have a feeling" to a recorded entry
with as little friction as possible, and then to show them what happened to it.

## Why

IFS models a person's inner life as distinct parts plus a core Self. Doing that work
normally requires either a therapist in the room or a lot of discipline with a paper
notebook — and a notebook does not notice that the voice you called "the planner" in March is
the same one you called "the fixer" in June.

Three bets sit under the product:

1. **Speaking beats typing.** A person mid-feeling will talk for four minutes and will not
   type for four minutes. Removing the keyboard removes most of the reason entries do not get
   written.
2. **The pattern is the product.** A single entry is worth something to the person who wrote
   it. The value that compounds is the catalog built across entries — the part that keeps
   reappearing, the person whose name always arrives with tension.
3. **Journals are private in a way most apps are not.** The content is the user's therapy
   material. That constrains what the product may do with it, and it is why the privacy
   posture is a feature rather than a policy page.

## Current State

The app is in production on iOS; on Android it is in closed testing on Google Play (no
production-track release yet — see `docs/android-play-release-runbook.md`). All ten features
listed below are implemented and shipping; none of this document describes planned work.

- Recording, transcription, and submission work end to end. Transcription can run entirely on
  the phone or in the cloud — see [on-device transcription](../decisions/002-on-device-transcription.md)
  and [cloud transcription](../decisions/003-cloud-transcription.md).
- Analysis runs server-side and its progress is visible to the user while it happens.
- Two backends exist behind one interface: the current one and a legacy fallback. See
  [backend choice](../decisions/004-backend-supabase-over-firebase.md).
- Paid access is live with three purchase options. See [in-app purchase](../decisions/007-iap-revenuecat.md).
- Over-the-air updates ship on every merge to the main branch, under the constraints
  described in [OTA runtime version](../decisions/008-ota-runtime-version.md) — a policy
  written after a production incident, not in advance of one.

Two areas carry scar tissue worth knowing about before changing them: duplicate submissions
(see [submit idempotency](../decisions/009-submit-idempotency.md)) and deleting a user's
uploaded audio (see [fail-safe destructive gating](../knowledge/patterns/fail-safe-destructive-gating.md)).

## Current Features

| Feature | What it does |
|---|---|
| [Voice Journaling](feature-voice-journaling.md) | Speak an entry; it is transcribed and submitted for analysis. |
| [IFS Parts](feature-ifs-parts.md) | A catalog of the recurring inner parts the entries reveal, with roles and history. |
| [People and Mentions](feature-people-and-mentions.md) | The people, pets, places, and situations that come up, with relationship and warmth. |
| [Insights](feature-insights.md) | Observations drawn across entries, each openable as a prompt to record against. |
| [Guided Prompts](feature-guided-prompts.md) | Personalized prompts woven from the user's own parts and mentions, plus server-suggested ones. |
| [Pipeline Visibility](feature-pipeline-visibility.md) | Live, honest progress for every entry moving through analysis, including failures. |
| [Subscription and Trial](feature-subscription-and-trial.md) | Paid access with monthly, annual, and lifetime options. |
| [Onboarding](feature-onboarding.md) | First-run explanation, focus question, and readying the app so the first recording works. |
| [Privacy Controls](feature-privacy-controls.md) | App lock, a plain-language account of what happens to the data, and full export. |
| [Reminders](feature-reminders.md) | Optional local reminders on a chosen time and set of weekdays. |

## Related

- [Context Mesh framework](../.context-mesh-framework.md)
- [Technical decisions](../decisions/001-tech-stack.md) — the stack and the rest of the
  decision record
- [Changelog](../evolution/changelog.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
