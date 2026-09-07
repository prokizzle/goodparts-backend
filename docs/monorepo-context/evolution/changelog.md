# Changelog

How the GoodParts context mesh changes over time. The first entry is the baseline: it records
the state of the project on the day the mesh was written, reconstructed from the code that
already existed. Every change after that is appended **below** it, newest last.

---

## [Current State] - Context Mesh Added

**Date**: 2026-07-29

The Context Mesh was added to a codebase that was already in production. Nothing in this
entry describes new work — it is a record of what existed when the documentation started, so
that later entries have something to be a diff against.

### Features documented

Ten features, all implemented and shipping. See [project intent](../intent/project-intent.md)
for how they relate.

1. [Voice Journaling](../intent/feature-voice-journaling.md) — speak an entry, get it
   transcribed and submitted.
2. [IFS Parts](../intent/feature-ifs-parts.md) — the catalog of recurring inner parts, with
   roles and history.
3. [People and Mentions](../intent/feature-people-and-mentions.md) — people, pets, places, and
   situations, with relationship and warmth.
4. [Insights](../intent/feature-insights.md) — cross-entry observations, each openable as a
   recording prompt.
5. [Guided Prompts](../intent/feature-guided-prompts.md) — prompts woven from the user's own
   parts and mentions, plus server-suggested ones.
6. [Pipeline Visibility](../intent/feature-pipeline-visibility.md) — live progress and honest
   failure states for every entry in analysis.
7. [Subscription and Trial](../intent/feature-subscription-and-trial.md) — paid access with
   monthly, annual, and lifetime options.
8. [Onboarding](../intent/feature-onboarding.md) — first-run explanation, focus question, and
   readying the app so the first recording works.
9. [Privacy Controls](../intent/feature-privacy-controls.md) — app lock, a plain-language
   account of the data, full export.
10. [Reminders](../intent/feature-reminders.md) — optional local reminders at a chosen time on
    chosen weekdays.

### Tech stack documented

Thirteen decisions, all reconstructed from the implementation. Where the original reasoning
was not recorded anywhere in the repository, the decision file says so rather than inventing
one.

- [001 — Tech stack](../decisions/001-tech-stack.md)
- [002 — On-device transcription](../decisions/002-on-device-transcription.md)
- [003 — Cloud transcription](../decisions/003-cloud-transcription.md)
- [004 — Supabase over Firebase](../decisions/004-backend-supabase-over-firebase.md)
- [005 — State management](../decisions/005-state-management-zustand.md)
- [006 — File-based navigation](../decisions/006-navigation-expo-router.md)
- [007 — In-app purchase](../decisions/007-iap-revenuecat.md)
- [008 — OTA runtime version](../decisions/008-ota-runtime-version.md) — written after a
  production incident in which an over-the-air update reached builds that lacked the native
  modules it required.
- [009 — Submit idempotency](../decisions/009-submit-idempotency.md) — the submit RPC takes a
  client-supplied key, backed by a partial unique index; the migration was applied to
  production on 2026-07-29.
- [010 — Error monitoring](../decisions/010-error-monitoring-sentry.md)
- [011 — Testing strategy](../decisions/011-testing-strategy.md) — full coverage on plain
  TypeScript modules, no component render tests.
- [012 — Design system](../decisions/012-design-system.md)
- [013 — Recording surface](../decisions/013-recording-surface.md)

### Patterns identified

Eight recurring patterns, each with an example taken from a real file in this repository:

- [Covered pure helper](../knowledge/patterns/covered-pure-helper.md) — push every branch
  decision into a plain TypeScript module so it can be tested, and keep the component a thin
  glue layer.
- [Durable transcription queue](../knowledge/patterns/durable-transcription-queue.md)
- [Resolve after insert](../knowledge/patterns/resolve-after-insert.md)
- [Fail-safe destructive gating](../knowledge/patterns/fail-safe-destructive-gating.md) —
  delete a user's audio only on proof the work was never admitted; treat unrecognised errors
  as "do not delete".
- [Bounded post-commit await](../knowledge/patterns/bounded-post-commit-await.md)
- [Config contract test](../knowledge/patterns/config-contract-test.md)
- [Theme via useTheme](../knowledge/patterns/theme-via-usetheme.md)
- [Idempotent RPC](../knowledge/patterns/idempotent-rpc.md)

Two anti-patterns, each written up from the incident that motivated it:

- [Constant with two meanings](../knowledge/anti-patterns/constant-with-two-meanings.md)
- [Inferring success from timeout](../knowledge/anti-patterns/inferring-success-from-timeout.md)

---

<!-- Append new entries below this line, newest last. -->

## fix: clear stale pending transcription cards on session rotation (2026-07-30)

After #189 scoped the durable queue by `uid`, sign-out still called `initialize()` without
`reset()`, leaving the prior session's optimistic pending cards in the Zustand store. Those
cards are not uid-tagged, so they remained visible on a fresh anonymous session; Retry could
strand a card in `transcribing` while the worker correctly parked the foreign job. Settings
sign-out now mirrors account deletion (`reset()` then `initialize()`), and `RecordingProvider`
clears pending cards whenever `uid` changes before `resumeTranscriptionForSession()` replays.

## feat: add trustworthy expanded insight detail (2026-08-09)

Insight cards now open a dedicated Expo Router detail screen with a longer explanation,
linked source entries and parts, and the existing reflection and copy/share actions. The
route marks the insight read on open, fetches cold-cache IDs directly, falls back to the
short body for older rows, and recovers clearly when a regenerated insight no longer exists.
Reads also tolerate the mobile app arriving before the `detail_body` migration, and a later
store refresh supersedes an earlier cold-cache miss.

## feat: hand off completed foreground analysis once (2026-08-10)

An authoritative transition to `enriched` now produces one privacy-safe root handoff when
the active user is away from the Journal and matching entry. Nearby completions coalesce,
recording and lock surfaces defer it, and accessibility settings govern its motion and
timeout. Matching completion pushes are suppressed only in the foreground, while push taps
route to the completed entry and background delivery remains unchanged.

## chore: align the mobile toolchain with Expo SDK 57 (2026-08-10)

Expo's supported resolver aligned 19 mismatched packages to the SDK 57 patch baseline,
including Expo 57.0.11, React Native 0.86.2, TypeScript 6.0.3, Reanimated 4.5.1, and
Worklets 0.10.1. Clean install, Expo dependency validation, and all Expo Doctor checks are
green, as are clean local iOS simulator and Android APK Debug/Release builds. Compatible
development-tool audit fixes were applied; the remaining audit cascade comes only from
Metro's asset parser and Expo's Xcode project writer, has no SDK-57-safe fix, and is
recorded with exact paths in [001 — Tech stack](../decisions/001-tech-stack.md).
Because native inputs changed under the fingerprint runtime policy, this release requires a
new binary before dependent production updates.

Production build delivery completed with iOS build 91 and Android versionCode 11. The iOS
build is approved and active in TestFlight for the internal Team Nick and external Friends
groups with tester notes and auto-notify enabled. A first EAS attempt exposed local native
artifacts under `node_modules` as a fingerprint input; a clean `npm ci` made the local and
remote fingerprints deterministic before the successful builds.

## fix: keep the activity button's meaning stable (2026-08-16)

The top-bar activity button now always opens the activity screen, including while pipeline
work is in flight. The peek strip's chevron remains the sole control for expanding and
collapsing the compact drawer, and the activity button keeps one stable accessibility label
with its current processing and failure counts.

## fix: read the session from a locked keychain (GOODPARTS-IOS-17) (2026-08-16)

Every production event was a background `secureStorage.get` (`in_foreground: false`)
throwing `KeyChainException: User interaction is not allowed`. SecureStore defaults to
`WHEN_UNLOCKED`, so Supabase's background token refresh could not read the session; the
adapter treated that as "keychain gone" and either fell back to AsyncStorage or reported
no session. Writes now use `AFTER_FIRST_UNLOCK` (not `THIS_DEVICE_ONLY` — an anonymous
session is the account and must survive a backup restore), existing items are rewritten
on the next successful read, and a locked-device miss returns the in-memory session
instead of paging Sentry or minting a second anonymous user.

## fix: include local transcription takes in Activity (2026-08-16)

The Activity screen now merges pending on-device and cloud transcription takes
with server pipeline jobs in a newest-first timeline. Processing and failed
filters cover both sources, the empty state reflects both, and failed local takes
retain the same Retry and Discard recovery controls as the top-bar peek.

## fix: configure Android completion pushes (GOO-473) (2026-08-16)

Android production builds now initialize the GoodParts Firebase application through
the generated `google-services.json`, and EAS uses a dedicated least-privilege FCM V1
service account to send completion pushes. A config contract test keeps the Firebase
client package aligned with the Expo Android application id.

## fix: resume completed-but-truncated voice model downloads (GOO-474) (2026-08-16)

When Expo reported a successful 2xx download with an undersized model file, every retry
deleted the usable prefix and restarted the full 148 MB transfer. The downloader now
preserves a non-empty partial file as resumable state, while empty and oversized files
still restart cleanly.

## chore: refresh Expo SDK 57 patch dependencies (GOO-464) (2026-08-17)

Seventeen Expo packages now match the current SDK 57 patch baseline. TypeScript remains
temporarily excluded from Expo validation for its separate governance ticket. Clean install,
Expo validation, all Doctor checks, typecheck, full coverage, and iOS export pass. The iOS
fingerprint changed to `b36d266939d284b3d59764138ea6a7e3eb2d285f`, so this dependency
set is held for the next native store build rather than shipped OTA.

## chore: pin the app toolchain to Expo and CI majors (GOO-470) (2026-08-17)

TypeScript is back on Expo SDK 57's 6.0.3 baseline, `@types/node` is back on the Node 22
line used by CI, and the temporary Expo validator exclusion is gone. Dependabot may still
offer minor and patch updates for both tools but cannot silently re-land a new major. The
iOS fingerprint is unchanged, confirming the change is development-only.

## chore: clear actionable npm audit findings (GOO-465) (2026-08-17)

The transitive Nano ID and UUID findings are patched without changing application code,
reducing `npm audit` from 27 findings to 17 highs and no moderates. The residual findings
all trace to Metro's archived `image-size` parser; its two denial-of-service advisories,
build-time reachability, and lack of a released fix are recorded in Decision 001. Package
metadata is a fingerprint input, so existing binaries cannot receive this merge by OTA;
the dependency set must ride the next store build.

## fix: describe concurrent activity honestly (GOO-477) (2026-08-17)

The top-bar peek now names a pipeline stage only when every in-flight entry shares it;
mixed-stage queues use neutral group copy, and the progress track averages the queue rather
than borrowing the leading entry's fill. The compact drawer remains a four-entry preview,
but its footer quantifies any entries omitted before routing to the complete Activity list.

## chore: remove redundant direct development dependencies (GOO-472) (2026-08-17)

The app no longer declares `lodash`, `stacktrace-js`, or `test-renderer` as direct
development dependencies. Clean install leaves them only under the tools that own them:
`jest-expo` supplies the first two and React Native Testing Library resolves the third as
its peer. Typecheck, full coverage, and iOS export remain green, and the clean iOS
fingerprint remains `d4c769f7149a4d8132266cd040aa8f13238d70e3`.

## chore: bump @supabase/supabase-js to 2.112.3 with the backend (GOO-471) (2026-08-18)

The app moves `@supabase/supabase-js` from `^2.112.2` to `^2.112.3` in the same change set
as the worker and the three edge functions in `feeling-mindful-supabase` (#147), so all
three surfaces that share one Postgres schema and Realtime channel run the same client. The
lockfile moves only the six `@supabase/*` sub-packages. 2.112.3 carries tracing-only fixes;
nothing here uses supabase-js tracing. Typecheck, the full Jest suite at 100% coverage, and
the dependency-bump gate pass; the clean iOS fingerprint is unchanged at
`d4c769f7149a4d8132266cd040aa8f13238d70e3` — measured before and after, not assumed — so
this can ship over the air. The backend repo now carries a CI guard
(`scripts/check-supabase-js-pins.mjs`) that fails when its own homes disagree; the app is
the one home that guard cannot see, so keep this pin moving with GOO-471-style bumps.

## fix: skip orphan WAV cleanup when transcription queue is unreadable (2026-08-30)

When `readPersistedJobs()` failed (AsyncStorage throw or corrupt JSON), startup still
deleted every on-disk `recording-*.wav` because the survivor set was empty. Sign-in was
already blocked via `pendingTakeCount() === null`, but the WAVs were gone before that gate
mattered — permanent recording loss on a transient storage read failure. Orphan cleanup now
runs only when `shouldDeleteOrphanWavs(persistedJobsUnreadable)` allows it, matching the
fail-safe destructive gating pattern used elsewhere in the transcription pipeline.

## 2026-09-07 — Startup sweep orchestration pinned in transcriptionQueue

Extracted `planStartupPersistedRewrite`, `planOrphanWavDeletions`, `resolvedPendingTakeCount`,
and `queueAfterPersistAdd` so the GOO-350/353 fail-closed wiring in `recording.ts` is
unit-testable without mocking AsyncStorage or the file system. `recording.ts` now delegates
to these planners; behavior unchanged.

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
