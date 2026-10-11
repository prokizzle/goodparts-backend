# 034 — Kill switches live in Supabase, not in PostHog flags

**Status: Accepted 2026-10-10** (GOO-1019, Nick). Applies to `public.kill_switches`,
`current_kill_switches`, `private.feature_enabled` (`supabase/migrations/*_kill_switches.sql`), the
`transcribe` edge function, the worker's transcription drain, and the GoodParts app's gates.
Runbook: [`backend/docs/kill-switches.md`](../../docs/kill-switches.md).

## Context

GoodParts needs a way to turn off three features without a release: the paywall, starting a
recording, and cloud voice (AssemblyAI transcription). GOO-774 planned PostHog remote flags. It
was canceled on 2026-10-08. The app keeps PostHog remote flags off, and PostHog loads only after
analytics consent, so a flag cannot reach a user who declined. A kill switch that misses part of
the user base is not a kill switch.

## Decision

- **One small table, `public.kill_switches (app, key, enabled, reason, updated_at)`,** in the
  existing Supabase project. There is no new service and no new bill (FM-46 is cutting Supabase
  spend).
  - Keys: `paywall`, `recording` and `cloud_voice`. Rows are seeded for GoodParts with every
    feature on.
  - Rows are flipped, never deleted.
  - RLS is on and clients hold nothing.
  - `service_role` may only read, so a leaked service key cannot flip a switch.
  - Operators flip a switch with an UPDATE as `postgres`.
- **Two reads.** Clients use `current_kill_switches(p_app)`, which is authenticated and
  app-bound like `current_security_notice`. The server uses `private.feature_enabled`, where a
  missing row reads as on.
- **What off means** (Nick, 2026-10-10):
  - `paywall` off lets every account past the 5-take trial. The server's trial check in
    `submit_entry`/`submit_audio_entry` is skipped, which covers old bundles too, and the app
    skips its paywall gate.
  - `recording` off makes the app refuse new record starts. Queued takes still upload and save,
    and the server is unchanged.
  - `cloud_voice` off means no audio goes to AssemblyAI, and takes are held, never failed:
    - the app defers cloud jobs as it does offline;
    - the `transcribe` edge function answers 503 `cloud_voice_paused` before any upload;
    - the worker re-sends long takes after a delay, without spending delivery attempts.
    - It never falls back to on-device whisper, a 148 MB download that is an App Review risk.
- **Fail-safe defaults** for a switch that cannot be read:
  - The app keeps the last switches it read, stored on the device. With nothing read yet,
    `cloud_voice` counts as off and the paywall and recording count as on.
  - `cloud_voice` is the safety switch: an unknown value means nothing is forwarded to
    AssemblyAI. With the app OTA, a held take also stays on the device.
  - The paywall and recording are availability switches: an outage or a lost read must never
    block a user from recording or saving.
  - On the server, the edge function also treats an unreadable `cloud_voice` as off. A database
    with no switch at all, before the migration or with no row, counts as on.

## Alternatives considered

- **PostHog remote flags (GOO-774).** Rejected: they reach only consented users, and remote flags
  stay off in the app by design.
- **An edge function serving the switches.** Rejected: it adds a deploy target and a cold start,
  and the server-side checks need the switch inside Postgres anyway, for the trial gate.
- **A row per user, or a generic config store.** Rejected as not needed: three global booleans per
  app. A new key needs a migration, because the CHECK lists the keys, which keeps typos out.
- **The app only.** Rejected: old bundles and the server paths (the trial gate, transcription)
  would ignore the switch, and the paywall switch would leave users stuck on failed takes.

## Consequences

- The paywall switch works on the server as soon as the migration lands. The others need the edge
  function, the worker and the app OTA. The runbook tracks the rollout.
- The app reads the switches at launch, on foreground and on reconnect, so a flip reaches an open
  app at its next foreground. After a 503 `cloud_voice_paused`, which a failed switch read in the
  edge function also gives, it reads them again 30 s, 2 min and 10 min later, so a transient
  database failure does not hold takes until the next foreground.
- Bundles older than the app OTA show `cloud_voice` off as a transcription outage. Their audio
  still reaches the edge function, or the long-take upload reaches storage, but nothing is
  forwarded to AssemblyAI. The guarantee is at the provider, not the device.
