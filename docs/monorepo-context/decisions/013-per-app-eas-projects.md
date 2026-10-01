# Decision: Per-App EAS Projects Rooted at the App Directory

## Context

Four surfaces are Expo apps built and updated through EAS: GoodParts, BecomingOne, Shanks
Awareness Training and Simple Rituals. EAS reads an app's configuration from the directory it
is linked to, and EAS Workflows resolve `.eas/workflows/` against the linked project's base
directory. After the fold every app lives two levels below the repository root, while the
GitHub repository is shared by all of them.

## Decision

Each Expo app is its own EAS project, configured entirely inside its own directory:

| App | Configuration | EAS project and update URL in `app.json` | Build channels |
|---|---|---|---|
| `apps/goodparts` | `eas.json`, `app.json`, `fingerprint.config.cjs`, `.eas/workflows/publish-production-update.yml` | Present | `development`, `preview`, `production` |
| `apps/becomingone` | `eas.json`, `app.json`, `fingerprint.config.cjs` | Present | `development`, `development-testflight`, `preview`, `production` |
| `apps/shanks-awareness` | `eas.json`, `app.json`, `fingerprint.config.cjs` | Not yet: its `README.md` requires a separate EAS project and App Store record before release | None set |
| `apps/simplerituals` | `eas.json`, `app.json` | Present | `development`, `preview`, `production` |

- **All four set `runtimeVersion.policy` to `fingerprint`**, so an over-the-air update reaches
  only binaries built from the same native inputs. The policy itself is each app mesh's
  decision.
- **Identities are never shared.** Each app has its own bundle identifier, and Shanks
  Awareness Training's `AGENTS.md` forbids copying BecomingOne's EAS, OAuth, App Store or
  update-channel identifiers into it.
- **Only GoodParts publishes automatically.** Its EAS workflow publishes a production update
  on every push to `main`, after re-running typecheck and tests on the merged commit. The
  GitHub link for that project uses `apps/goodparts` as its base directory (GOO-555).
- **Native release tooling stays in the app.** The Android release helpers
  `apps/goodparts/scripts/play-status.mjs` and `play-promote.mjs` read and move Play tracks for
  GoodParts by default, and for another app named by `--package` or `PLAY_PACKAGE_NAME`
  (Simple Rituals, from SIM-229). They still live in `apps/goodparts/scripts` and still
  refuse `production`; `CLAUDE.md` lists the commands and
  `apps/goodparts/docs/android-play-release-runbook.md` owns the sequence. One exception:
  `apps/becomingone/fastlane/Fastfile`'s metadata lane also accepts `app:GoodParts` (bundle
  `com.feelingmindful.goodparts`) and uploads `apps/becomingone/fastlane/metadata/GoodParts/`,
  a second copy of the GoodParts listing beside `apps/goodparts/docs/app-store/metadata/`.
  The lane predates the split into separate repositories (`771b23da`), and the records do not
  say which copy is current.

## Rationale

Rationale not documented in existing codebase, inferred from implementation.

The fold kept each app's tree intact so that every path relative to its `package.json`,
including `eas.json`, stayed valid (`8c3bc146`). One EAS project per directory follows from
that: each app keeps the build profiles, channels and fingerprint it had before the fold, and
a change to one app's EAS configuration cannot move another app's runtime version. The base
directory had to follow the app because, as `CLAUDE.md` records, EAS "resolves
`.eas/workflows/` against the linked project's base directory" and reports no error when it
finds nothing there.

## Alternatives Considered

Alternatives not documented in existing codebase.

## Outcomes

After the fold the GitHub link kept the repository root as its base directory. `CLAUDE.md`
records that it "cost six merges with no OTA published, silently" until GOO-555 set it to
`apps/goodparts`, and that the fix is confirmed "from a GitHub-triggered entry in
`eas workflow:runs`, never by reading config".

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Feature: BecomingOne Meditation](../intent/feature-becomingone.md)
- [Feature: Shanks Awareness Training](../intent/feature-shanks-awareness.md)
- [Feature: Simple Rituals](../intent/feature-simple-rituals.md)
- [Decision: Technology Stack](001-tech-stack.md)
- [Decision: History-Preserving Fold of Separate Repositories](003-history-preserving-fold.md)
- [Decision: Tooling Invoked Outside the npm Scripts Field](007-tooling-outside-npm-scripts.md)
- [Decision: Independent Deploys per Surface](012-independent-deploys.md)
- [Decision: runtimeVersion policy `fingerprint`, not `appVersion`](../../apps/goodparts/context/decisions/008-ota-runtime-version.md)
  — the GoodParts app mesh
- [Decision: EAS Update, gated by a fingerprint runtime version](../../apps/simplerituals/context/decisions/025-eas-update-fingerprint-runtime.md)
  — the Simple Rituals mesh
- [Decision: Fingerprint Runtime Version with License Notices](../../apps/becomingone/context/decisions/012-fingerprint-runtime-version.md)
  — the BecomingOne mesh
- [Decision: Fingerprint Runtime Version](../../apps/shanks-awareness/context/decisions/006-fingerprint-runtime-version.md)
  — the Shanks Awareness Training mesh
- [Decision: Own App Identity](../../apps/shanks-awareness/context/decisions/004-own-app-identity.md)
  — the Shanks Awareness Training mesh
- [CLAUDE.md](../../CLAUDE.md) — "What the fold did NOT change" and "Reading Android release
  state"
- [Decision: EAS Build and Submit, Fastlane for Metadata Only](../../apps/becomingone/context/decisions/013-release-tooling.md)
  — the BecomingOne mesh's build profiles, channels and submit setup

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
