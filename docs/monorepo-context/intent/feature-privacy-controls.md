# Feature: Privacy Controls

## What

A journal holds the things a person has not said out loud anywhere else. The privacy
controls are the user's levers over where those words go, who can open the app, and
how to get everything back out or destroy it.

**Choosing where transcription happens.** The user picks between two ways of turning
their voice into text:

- *Cloud* — the recording is sent off the device, transcribed, and then deleted. It is
  instant and there is nothing to download.
- *Private, on-device* — the recording never leaves the phone and works with no
  network. It requires a one-time model download before the first entry.

Cloud is the recommended default. The choice is made during onboarding — the first
point at which the user could send anything off-device — and can be changed at any
time in Settings. Switching to Private starts the download immediately so the user is
not left unable to record. When only on-device transcription is available, no choice
is presented at all.

**Consent for sending audio off-device.** Choosing Cloud, whether in onboarding or in
Settings, *is* the consent. If a recording would go off-device with no consent on
record, the app asks before opening the microphone rather than after. Declining
switches the user to on-device transcription permanently; it does not silently upload
anyway and does not lose the take the user was about to make. The upgrade gate is
checked before this prompt, so the consent question is never used as a way around a
gate.

**App lock.** The user can require Face ID, Touch ID, or the device passcode to open
the app. When enabled, the app locks whenever it leaves the foreground and asks to
unlock on return. Enabling it requires passing the biometric check once, so nobody can
lock a journal they cannot themselves open. If the device has no biometrics or
passcode set up, the app says so instead of enabling a lock that cannot be satisfied,
and if the lock is somehow reached on a device with nothing enrolled, it opens rather
than trapping the user out of their own journal. Turning the lock off while the app is
in the background takes effect on return.

**Export.** The user can export everything the app holds about them — transcripts,
detected parts, people, and insights — as a single JSON file, shared through the
normal system share sheet. The screen shows live counts of what will be included
before the export runs. Audio files are not included. Export needs no account, no
support request, and no waiting period.

**Deletion.** A signed-in user can permanently delete their account and everything in
it — entries, parts, insights. The action is confirmed first and described plainly as
irreversible. After deletion the app returns to a clean, usable state rather than
showing the deleted user's data until the next launch.

**The privacy explainer.** A dedicated screen states, in the user's own language,
what happens to their words: voice is transcribed to text and never used to train AI;
on-device transcription keeps audio on the phone and works offline; entries sync over
an encrypted connection to a space only their account can read; everything can be
exported as JSON at any time; and the app is funded by subscriptions, never by ads or
by selling data. Settings also shows whether sync is currently on.

## Why

The app asks people to say things about themselves that are hard to say. That only
works if the answer to "where does this go?" is available before they speak, in plain
words, and if the answer can be changed later.

The engine choice is a privacy control first and a performance choice second, which is
why it lives under Privacy & data rather than under a general settings list. Cloud is
the default because a several-hundred-megabyte download before a first entry loses
most new users; Private exists because for some people no cloud is acceptable, and for
them the trade-off of a download and a slower first run is worth it. Making the choice
during onboarding rather than at first record means consent is given calmly, not
under the pressure of having just decided to journal.

Declining consent switches the engine rather than blocking recording because refusing
to send audio off-device should never mean refusing to journal.

App lock exists because phones are handed to other people. Its failure modes are
deliberately asymmetric: the app would rather open for the owner than lock a person
out of their own journal, so an unenrollable device fails open and a lock turned off
elsewhere is honoured on return.

Export and deletion are not compliance checkboxes here. A user who cannot leave with
their data has not really been given it, and a user who cannot destroy it has not
really been given a private place to think.

## Acceptance Criteria

- The user is asked, during onboarding, where their words should be transcribed, with
  both options and their trade-offs described before either is chosen.
- The chosen engine can be changed later in Settings, and Settings shows which is
  currently active.
- Choosing Private starts the required download at that moment, not at first record.
- No recording is sent off-device without a recorded consent choice; if one is
  missing, the user is asked before the microphone opens.
- Declining that prompt switches transcription on-device and does not send the
  recording.
- Where only on-device transcription is available, no engine choice is shown.
- Enabling app lock requires a successful biometric or passcode check first.
- With app lock on, leaving and returning to the app requires unlocking again.
- Attempting to enable app lock on a device with nothing enrolled explains why it is
  unavailable instead of enabling it.
- Turning app lock off releases the user on their next return, even if the app locked
  while backgrounded.
- Export produces a single JSON file containing transcripts, parts, people, and
  insights, shareable through the system share sheet.
- The export screen shows the current counts of what will be exported.
- Export failure is reported to the user rather than failing silently.
- Account deletion is confirmed before it runs, is described as permanent, and leaves
  the app in a working, empty state afterwards.
- The privacy screen states what happens to recordings, that they are never used to
  train AI, that data is encrypted in transit, that export is available, and that the
  app has no ads and does not sell data.

## Related

- [002 — On-device transcription](../decisions/002-on-device-transcription.md) — the
  Private engine behind the choice above.
- [003 — Cloud transcription](../decisions/003-cloud-transcription.md) — the Cloud
  engine behind the choice above, and how consent is enforced at upload.
- [004 — Supabase over Firebase](../decisions/004-backend-supabase-over-firebase.md) —
  where synced entries live and what account deletion reaches.
- [Voice journaling](feature-voice-journaling.md) — the recording flow these controls
  sit in front of.
- [Onboarding](feature-onboarding.md) — where the transcription choice is first made.
- [Fail-safe destructive gating](../knowledge/patterns/fail-safe-destructive-gating.md)
  — how the app decides whether deleting a user's uploaded audio is safe.

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
