# 011 — Testing Strategy: 100% on Pure `.ts`, No Render Tests

## Context

The app is a React Native client whose interesting behaviour is almost all *decisions*:
should this recording stop because the app went to background, is this user trial-blocked,
is this thrown value a user cancellation or a real failure, does this whisper download
status warrant a retry, does this pipeline status map to "analysing" or "finished". The
consequences of getting those wrong are silent and personal — a lost recording, a duplicate
entry, a paywall shown to a paying user.

The surrounding code is not amenable to the same treatment. Roughly two-thirds of the
source files are `.tsx` components, and the modules that talk to the outside world
(`whisper.rn`, `expo-notifications`, `expo-file-system`, `react-native-purchases`, the
Supabase client, the Zustand store's subscription plumbing) do most of their work through
native modules and effects that only exist in a real build.

An attempt was made to close that gap with render tests. `@testing-library/react-native`
was added and then removed in commit `8aea285` — "unused — render tests not viable with
React 19" — after it broke `npm ci` through lock-file drift without having produced a
single test.

## Decision

**One runner, one gate, one scope.**

Tests run on `jest-expo` (`jest ^29.7.0`, `jest-expo ~57.0.4`) with
`resolver: "react-native-worklets/jest/resolver.js"`. `testMatch` is
`**/__tests__/**/*.test.ts(x)`, and test files live next to the code they cover in
per-directory `__tests__/` folders (21 of them under `src/`).

Coverage is collected from **`src/**/*.ts` only** — `.tsx` is not in
`collectCoverageFrom` at all — with a global threshold of **100% branches, functions,
lines and statements**. Not 90%, not 80%: 100%, so any uncovered branch fails CI rather
than eroding a percentage.

Specific `.ts` modules are excluded by path, in four groups:

| Group | Files | Why |
|---|---|---|
| Native / SDK-touching services | `services/recording.ts`, `services/notifications.ts`, `services/transcription/cloudAssemblyAI.ts` | Drive `whisper.rn`, the PCM stream, `expo-notifications`, and network upload; behaviour is the native module's, not ours |
| Backend clients and config | `supabase/journal.ts`, `supabase/config.ts`, `supabase/auth.ts`, `firebase/config.ts`, `revenuecat/config.ts` | Thin wrappers over an SDK client; a test would assert the mock, not the contract |
| Effectful hooks | `useRecordingFlow`, `usePipelineJobs`, `useOnboardingFlow`, `useWhisperModelPreparation`, `usePermissions`, `useNetworkStatus`, `usePromptSync`, `useOTAUpdates` | React effects + subscriptions; testable only by rendering, which this strategy does not do |
| Store and glue | `store/journalStore.ts`, `components/journal/journalSelectors.ts`, `components/journal/selectors/index.ts`, `components/journal/index.ts`, `components/journal/types.ts`, `components/primitives/index.ts`, `components/onboarding/onboardingCopy.ts` | Barrels, type-only modules, copy constants, and the store's effectful branch-per-backend body |

Everything else under `src/**/*.ts` is at 100%.

**At the time of this decision, render tests were not part of the strategy.**
`@testing-library/react-native` was not a dependency. Three `.test.tsx` files exist and use
`react-test-renderer` with `act` directly, mocking the store, theme, Sentry and icon modules
by hand — they are the
exception, not a pattern to extend.

**The consequence is a code-shape rule.** Because `.tsx` is not measured and hooks are
excluded, *every branch decision is pushed out of the component into a pure `.ts` helper
that is measured*. `useWhisperModelPreparation.ts` is excluded, but the state transitions
it performs live in `whisperPrepUtils.ts` and are covered. `provider.tsx` is not measured,
but `resolveApiKey.ts`, `errors.ts` and `loadPaywallProducts.ts` are. `recording.ts` is
excluded, but `recordingUtils.shouldStopRecordingOnAppState` is not. The `.tsx` layer is
kept as thin glue: read state, call helper, render. This is documented as
[covered-pure-helper](../knowledge/patterns/covered-pure-helper.md).

**Contract tests cover what no source file references.** Two suites in `src/__tests__/`
assert configuration rather than behaviour:

- `expoConfigContract.test.ts` reads `app.json` off disk and asserts the invariants the
  running app depends on but no import chain touches — `runtimeVersion.policy` is
  `fingerprint` and explicitly not `appVersion`/`sdkVersion` (the policy that caused the
  production incident in [008-ota-runtime-version](008-ota-runtime-version.md)), an
  `updates.url` exists, `expo-audio`'s `enableBackgroundPlayback`/`enableBackgroundRecording`
  are both `false`, the microphone usage string is a real explanation, and
  `ITSAppUsesNonExemptEncryption` is declared.
- `gestureAnimationEnv.test.ts` imports `@gorhom/bottom-sheet`, Reanimated and
  gesture-handler and asserts nothing beyond "the import succeeded" — so removing the
  worklets jest resolver fails here, naming the cause, instead of failing inside whichever
  component test imports a bottom sheet first.

See [config-contract-test](../knowledge/patterns/config-contract-test.md).

**CI runs both gates.** `.github/workflows/ci.yml` (self-hosted Linux, Node 22, 25-minute
timeout) runs `npm ci`, then `npm run typecheck` (`tsc --noEmit`, `strict`), then
`npm run test:ci` (`jest --forceExit --coverage`). Types and coverage are the two things
that can block a merge.

## Rationale

- **100% on a narrow scope beats 80% on everything.** A threshold below 100% is a budget
  for untested branches, and the branch that gets skipped is the one that looked obvious.
  Restricting the scope to code that is *worth* holding at 100% makes the number
  enforceable instead of aspirational — an uncovered `else` fails the build.
- **`.tsx` is excluded because measuring it would be measuring nothing.** Without render
  tests, collecting coverage from components would either force the threshold down or force
  meaningless import-only tests. Excluding the layer entirely states the boundary honestly:
  components are not tested, so components must not decide anything.
- **The exclusions are all "the test would assert the mock".** Every excluded module's real
  behaviour lives in a native module, an SDK client, or React's effect scheduler. A test
  would stub that dependency and then verify the stub was called — which passes whether or
  not the code works on a device.
- **Render tests were tried and abandoned on evidence.** The removal commit is explicit
  that they were not viable under React 19, and the attempt's only observable effect was a
  broken `npm ci`. Re-litigating it costs a dependency, a lock file, and CI time.
- **Contract tests exist because comments cannot fail CI.** The OTA runtime-version rule was
  documented in comments and `CLAUDE.md` and still shipped an app-bricking update. Both
  contract suites carry that reasoning inline, so the failure message teaches instead of
  just failing.
- **Typecheck carries the load coverage cannot.** `strict` TypeScript with no per-file
  escapes catches the shape errors — an unexpected pipeline status, a nullable entry field —
  across the whole tree including `.tsx`, which is why the untested component layer is
  tolerable at all. See [001-tech-stack](001-tech-stack.md).


## Update — 2026-08-08: the excluded layer is where the bugs are (GOO-384)

The split below is still right about what it was defending. It is wrong about what it
leaves unguarded, and the evidence has accumulated to the point where "nobody chose" is no
longer an accurate description of the gap — so this chooses.

**Nine defects, all in the same seam.** GOO-384 documented three: GOO-380, GOO-381 and
GOO-376, each shipping a fully-covered pure module with a real defect in the `.tsx` that
used it. One session on 2026-08-08 added six more — a control enabled during a
start-pending window it was meant to block, a consent path silently dropping the reflection
subject, a reflect control offered on entries the pipeline had not finished, an
auto-rotating carousel repointing an open menu at a different prompt, a dots row that could
not position what it contained, and a store action defined and never called at all. Every
one was found by a review bot. None was findable by the suite, because in every case the
pure function was correct and the call site was wrong.

**Both facts the original rejection rested on have expired.** React Native Testing Library
was rejected here (`8aea285`) as "not viable with React 19 at the time" and for
destabilising `npm ci`. RTL 14 declares `react >=19.0.0`, `react-native >=0.78`,
`jest >=29` — this repo is on 19.2.3, 0.86.2 and 29.7. Meanwhile the library the four
`.test.tsx` files that PREDATE this decision use, `react-test-renderer`, is now
**deprecated**: React 19 logs a warning on it and React's own guidance is to migrate to
RTL. It is also undeclared, reaching those files transitively through `react-native` and
`jest-expo`. The status quo is not
"no render tests"; it is render tests on a deprecated dependency that was never declared in
`package.json` at all.

### Decision

Adopt RTL as a **declared devDependency**, for behaviour tests at one specific seam:
**where a covered pure module meets the component that calls it.** Not for coverage — the
exclusion below stands, `collectCoverageFrom` is unchanged, and `.tsx` remains unmeasured.

The distinction is the whole point. Coverage asks "did a line run"; these tests ask "was
the module called with the right argument". Nine defects say the second question is the one
going unasked. Chasing the first across components would produce exactly the weaker tests
this document rejected, and would not have caught any of the nine.

Verified rather than assumed, because the original rejection was operational:

* `npm install` resolves cleanly, `npm ci` exits 0 from clean, and the pre-existing suite
  stays green.
* RTL **and its `test-renderer` peer** were both declared in `devDependencies` when this
  decision was adopted. GOO-472 later superseded that ownership detail after the locked
  peer graph proved deterministic under clean install: RTL remains direct and
  `test-renderer` is peer-resolved. See the status update below.
* **The Expo fingerprint is unchanged** — `169075dd55d373597f7c101753bd59cdd5d54841` both
  with and without the dependency. `runtimeVersion.policy` is `fingerprint`, so a change
  here would have stranded every build already with testers behind a new native build
  before any further JS update could reach them. A devDependency does not.
* The exemplar (`src/components/__tests__/ReflectButton.test.tsx`) was run against the
  pre-fix component: two of its four cases fail there and pass after. It catches the class
  of bug it was written for, which is the only evidence worth having.

### Scope, deliberately narrow

Write one of these when a component's behaviour depends on state it does not own — provider
values, effect ordering, conditional rendering gated on pipeline status. Do not write them
for markup, styling or layout geometry: RTL renders without a layout engine, so the dots-row
sizing bug in that list of nine is **not** reachable by any test here and remains a device
check. Being honest about that boundary is what keeps this from becoming the coverage
theatre the original decision was right to refuse.

Migrating the four pre-existing `react-test-renderer` files off the deprecated dependency
was left as follow-up work (GOO-393), not part of this decision. From here the count of
`.test.tsx` files grows, so it is stated as "the four that predate this" rather than a
running total that the next test invalidates.

**Status update — GOO-393 is done.** All four of those files now render through RTL, and
`react-test-renderer` appears in no import anywhere under `src/`. So the paragraph above
about the four files, and the deprecation and undeclared-dependency argument in Context,
both describe the situation *this decision responded to* rather than the situation today —
they are kept as written because they are why the decision was made, not a claim about the
current tree. The migration was a port rather than a rewrite: the same 12 test cases assert
the same behaviour, which is what made it safe to do in one pass.

**Status update — GOO-472 is done.** The top-level `test-renderer` declaration was removed
after repository-wide usage checks found no app-owned import or configuration reference.
It remains resolved as RTL's peer in `package-lock.json`, and a clean `npm ci` plus the full
suite verifies that the lockfile preserves the seam-test environment without making the app
claim ownership of the peer. `lodash` and `stacktrace-js` received the same cleanup and
remain resolved only under `jest-expo`.

## Alternatives Considered

- **React Native Testing Library render tests.** The obvious way to cover the `.tsx` layer.
  Tried and removed (`8aea285`): not viable with React 19 at the time, and it destabilised
  `npm ci`. The cost of the alternative — pushing logic into helpers — turned out to be a
  benefit, so it was adopted as the convention rather than a workaround. **Superseded
  2026-08-08 — see the update above.** RTL 14 supports this stack, and it is adopted for
  seam tests rather than for coverage. The helper convention is unchanged and remains the
  reason those helpers are worth testing at all.
- **A lower global threshold (80–90%) covering `.tsx` too.** Would produce a bigger number
  over weaker tests, and would let a real branch go uncovered silently as long as the
  average held. Rejected: the threshold's only job is to fail on the branch nobody wrote a
  test for.
- **Per-file thresholds instead of exclusions.** Would keep excluded modules visible in the
  report at a lower bar. Rejected as bookkeeping: a module at "60% required" still needs
  someone to decide which 40% may rot.
- **E2E tests (Detox / Maestro) for the recording and purchase flows.** Would cover exactly
  what unit tests cannot — the native module boundary. Not present. Rationale not documented
  in the existing codebase; inferred from implementation, both flows require a dev-client
  build with a 148MB model download and a live store connection, which does not fit the
  self-hosted Linux CI runner.
- **Snapshot tests for components.** Rejected implicitly by the same reasoning as render
  tests; nothing in the repo uses them.

## Outcomes

- 78 `.test.ts` suites and 3 `.test.tsx` suites across 21 `__tests__/` directories cover
  104 `.ts` source files; 73 `.tsx` source files are uncovered by policy.
- Adding a branch to a component is a coverage failure waiting to happen only if the branch
  stays there — the standing fix is to extract it to a `.ts` helper and test the helper.
  New code is therefore shaped by the threshold rather than exempted from it.
- The exclusion list in `package.json` is the honest inventory of what is not verified:
  recording, the store, the Supabase client layer, and the effectful hooks. Changes there
  are verified by running the app, not by CI.
- Removing `react-native-worklets/jest/resolver.js` or changing an `app.json` invariant
  fails with a message that explains itself, not with an opaque native-binding error.

## Related

- [001-tech-stack](001-tech-stack.md) — `jest-expo`, the worklets resolver, and strict
  TypeScript as the other half of the gate
- [008-ota-runtime-version](008-ota-runtime-version.md) — the incident the OTA contract test
  exists to prevent recurring
- [005-state-management-zustand](005-state-management-zustand.md) — why the store itself is
  outside the coverage scope
- [007-iap-revenuecat](007-iap-revenuecat.md) — a worked example of the pure/impure split
- [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md) — the code shape this
  strategy forces
- [config-contract-test](../knowledge/patterns/config-contract-test.md) — how invariants no
  source file references are held in place

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted; amended 2026-08-08 (GOO-384) and 2026-08-17 (GOO-472) — RTL
  adopted for seam tests, redundant top-level test-tool declarations removed, coverage
  scope unchanged
- **Ticket**: GOO-384, GOO-393, GOO-472
- **Note**: Documented from existing implementation
