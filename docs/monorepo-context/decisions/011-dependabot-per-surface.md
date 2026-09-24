# Decision: Per-Surface Dependabot with SDK-Owned Packages Excluded

## Context

Each surface has its own lockfile (decision 004), so a dependency update is always a change to
one surface. For the Expo apps a dependency change carries two risks. Expo pins the versions
of its own packages that each SDK is tested against, so a lone bump drifts the tree off that
baseline. And a bump that changes the installed set of autolinked native modules moves the
runtime fingerprint, which stops every shipped build receiving over-the-air updates until a
new store build ships. `.github/dependabot.yml` records both, and a correction: an earlier
version of the file claimed every dependency PR moved the fingerprint, which "was measured
and is false".

## Decision

`.github/dependabot.yml` has one `npm` entry per surface it updates, each pointing at that
surface's directory, on a weekly schedule with at most three open PRs:

| Directory | Grouping | Ignored |
|---|---|---|
| `/apps/goodparts` | `expo-sdk` (Expo and React Native packages move as a set) and `other` | Every package the SDK dictates, named individually or by an SDK-owned namespace; `typescript`, `@types/node`, `jest` and `@types/jest` majors |
| `/apps/goodparts-web` | `all` | Nothing: "No Expo, no fingerprint, no SDK pins" |
| `/apps/simplerituals` | `other` | The Expo, React and React Native packages the SDK owns |
| `/apps/becomingone` | `other` | The SDK-owned packages enumerated from its `package.json` at the fold, and the TypeScript and Jest toolchain majors |

- **SDK-owned packages are updated with `npx expo install`, never by Dependabot.** Wildcards
  are used only where the namespace guarantees SDK ownership (`expo-*`, `@expo/*`,
  `@react-native/*`). Third-party React Native modules the SDK does not pin keep receiving
  bumps, so they are not caught by a `react-native-*` wildcard.
- **Dependabot's GoodParts PRs meet the `deps` gate.** The file landed together with the
  `deps` job in `ci.yml` "rather than before it: enabling first means the first wave of PRs
  arrives ungated". BecomingOne has no such gate, so its ignore list "is the only thing
  keeping a bot PR off the SDK baseline".
- **No entry for `apps/shanks-awareness`, `backend/worker` or `backend/firebase/functions`.**
  `README.md` records that all three are updated by hand, and so does a comment at the end of
  `.github/dependabot.yml`. Shanks' lockfile mirrors BecomingOne's ranges through a `file:`
  dependency, and its `README.md` makes refreshing that mirror part of dependency-update
  review. The Firebase functions follow the worker's policy (decision 018).

## Rationale

The header of `.github/dependabot.yml` states it: "GROUPING IS THE POINT, not tidiness."
Ungrouped, "each native bump is its own PR, its own fingerprint move, and its own build to
restore OTA", and SDK packages "travel together or the tree drifts off the baseline". The
ignore list exists because "Dependabot cannot produce a valid bump for these at all, so every
PR it opens for one is red on arrival and unfixable except by reverting it".

## Alternatives Considered

- **Grouping alone, without the ignore list.** Tried first. PRs #238 and #239 both failed the
  `deps` gate the day they opened, because grouping "could not change which version was
  chosen".
- **Wildcard ignores for `react-native-*` and `@react-native-*`.** Rejected in the file: they
  would also freeze third-party modules for which "Dependabot CAN produce a valid bump", and
  "a wrong wildcard silently freezes a dependency".
- **Ignoring Jest at every version.** Rejected in favour of majors only, because every 29.x
  minor and patch, including security patches, is compatible with `jest-expo`.

## Outcomes

- PR #242 took a Jest 30 bump and all 102 suites failed before a test ran, while the `deps`
  gate passed it; the Jest major is ignored for that reason.
- PR #275 showed that the catch-all group let a bot PR replace the TypeScript and Node type
  majors; those majors are ignored for that reason.

## Related

- [Project Intent](../intent/project-intent.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Tooling Invoked Outside the npm Scripts Field](007-tooling-outside-npm-scripts.md)
- [Decision: Unfiltered Required Checks with In-Job Skip Detection](008-required-checks-in-job-skip.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](018-backend-firebase-custody.md)
- [Decision: runtimeVersion policy `fingerprint`, not `appVersion`](../../apps/goodparts/context/decisions/008-ota-runtime-version.md)
  — the GoodParts app mesh
- [Decision: Isolated App Lockfile](../../apps/shanks-awareness/context/decisions/005-isolated-app-lockfile.md)
  — the Shanks Awareness Training mesh
- [Decision: Tech Stack: Expo SDK 57 / React Native 0.86 / TypeScript](../../apps/goodparts/context/decisions/001-tech-stack.md)
  — the GoodParts app mesh: its Dependabot semver-major ignores

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
