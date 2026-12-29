# Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules

## Context

Simple Rituals' shipped release (1.0.0, build 24) runs on the Firebase project
`goodparts-prod`. It signs in anonymously, keeps each person's rituals in Firestore under
`users/{uid}`, and offers Sign in with Apple. When an Apple-linked person deletes their
account, it POSTs to one Cloud Function,
`https://us-central1-goodparts-prod.cloudfunctions.net/simpleRitualsAppleRevoke`, to revoke
the Apple grant. That URL is compiled into the binary, and no over-the-air update can change
it.

The function and the project's Firestore rules lived in
The previous backend repository, beside 23 other functions: the GoodParts IFS
pipeline, its RevenueCat webhook and a ritual-reminder pair. The #534 fold imported that
repository as `backend/firebase/`, then dropped it again in `f243686f`, whose message says
"Simple Rituals shipped to the App Store with no login and no backend sync". That premise was
false. On 2026-09-23 every function in `goodparts-prod` was deleted. The revoke URL has
returned 404 since, and every Apple-linked Simple Rituals user who tries to delete their
account is told "Deletion incomplete", which fails App Store guideline 5.1.1(v).

A second defect sat behind the first. The live ruleset, `9170d047` (2026-06-21), has no
`allow delete` on `users/{uid}/profile/*`, which Simple Rituals' deletion sweeps from the
client. The fix existed only on the #534 fold branch.

## Decision

`backend/firebase/` is where two things in `goodparts-prod` are kept, with their tests:

- **The `simplerituals` Firebase functions codebase**, which now exports two functions:
  `simpleRitualsAppleRevoke`, the revoke endpoint compiled into shipped binaries, and
  `simpleRitualsCleanupDeletedUser`, the Auth onDelete trigger that removes the whole
  `users/{uid}` subtree after `deleteUser()` succeeds. The revoke function's name, region
  `us-central1` and project are a contract with shipped binaries. A contract test reads the
  real SDK manifest and pins both export names, the revoke endpoint's HTTPS trigger, the
  cleanup trigger, the secrets and the operational limits.
- **`firestore.rules`**, the project-wide Firestore ruleset, with its emulator suite. One
  ruleset covers Simple Rituals, BecomingOne and GoodParts' legacy Firebase data, so a rules
  change is tested against all three in one place.

How it is held:

- **History, imported linearly.** The four commits in the previous backend repository that touch the
  function, the rules and their tests were filtered to `backend/firebase/` and replayed as
  commits on `main`. Three fixes from the fold branch (`08edcf76`, `a01edcb2`, `737eebd6`)
  were ported after them, one commit each with a `Ported-from:` trailer. After the last port,
  the four ported files were byte-identical to the fold branch's `e7b01a97`. The rules still
  match it rule for rule; only two comments changed, to record the profile caveat below. The
  function and its tests were hardened and extended afterwards. `main` requires
  linear history, so unlike decision 003 there is no merge commit, and the pull request merges
  by rebase to keep the seven commits.
- **Manual, scoped deploys.** There is no deploy npm script and no CI deploy. The README's two
  commands deploy `firestore:rules`, then both function ids in the `simplerituals` codebase,
  always with `--project goodparts-prod` (there is no `.firebaserc`) and never with `--force`.
  The rules go first: with the revoke endpoint live and the old rules in place, an Apple-linked
  person with a profile document would be only partly deleted.
- **Custody copies.** `firestore.indexes.json` and `storage.rules` are here so `firebase.json`
  describes the whole project and the previous backend repository can be archived. They are never
  deployed from here. `storage.rules` is the source of the live Storage ruleset, which is not
  the previous backend repository's file.
- **Nothing else comes back.** The GoodParts functions, the RevenueCat webhook, the reminder
  pair and Hosting stay out and stay undeployed.
- **The profile's server-managed fields can be reset by their owner.** Simple Rituals'
  deletion needs `allow delete` on `users/{uid}/profile/*`, and create only refuses
  server-only keys that are present. So the owner can delete a profile holding
  `trialEntriesUsed: 5` and create it again without the field. `subscriptionStatus` can be
  dropped this way but never granted. Nothing reads these fields today, so nothing is
  bypassed. But the rules are not a paywall or cost-cap gate, and an emulator case pins
  that. Before the RevenueCat webhook or any quota function comes back, move the state it
  enforces somewhere a client cannot delete, such as a server-only subcollection like
  `rateLimits`. A narrower delete rule is not the fix: profiles the webhook once wrote may
  still carry those fields, and it would block exactly those people from deleting their
  account.
- **CI and gates.** `backend-firebase.yml` builds and tests the codebase and runs the rules
  suite under the emulator. It is path-filtered and not required. The license gate reads the
  new lockfile (decision 010). Dependencies are updated by hand, as the worker's are
  (decision 011).

## Rationale

The boundary rule admits a surface that `backend/` serves (decision 002), and this makes it
literally true for Simple Rituals' server side rather than an exception. Simple Rituals'
decision 027 kept the rules in the previous backend repository because "the test that guards them
must live beside them or it will not be run when someone changes them"; the same reasoning
moves rules and tests here together, now that the app is here. Its successor, Simple Rituals
decision 028, records the move from the app's side.

Trimming is a safety choice. A bare `--only functions` deploy of the full old tree recreates
23 functions and 8 Cloud Scheduler jobs, unpaused, several of which call LLMs daily or weekly.
With two exports, a named codebase and no deploy script, there is nothing else to deploy by
accident, and a deploy from any other codebase cannot delete either function.

## Alternatives Considered

- **The full tree from `e7b01a97`.** All 23 functions, about 42,800 lines, most of them for
  GoodParts functions with no consumer. Rejected for the deploy hazard above.
- **`apps/simplerituals/functions/`.** It puts server code under `apps/`, needs `tsconfig` and
  Metro exclusions in an app whose runtime version is a fingerprint, and splits custody of the
  rules from the function. Rejected.
- **Leave everything in the previous backend repository and deploy from there.** Its `main` lacks the
  check that an Apple authorization code belongs to the caller (`a01edcb2`) and the profile
  delete rule (`08edcf76`). Rejected.
- **One snapshot commit instead of history.** Simpler, and it would allow a squash merge, but
  `git blame` would stop at the snapshot. Kept only as the fallback if the import had failed.
- **Move Simple Rituals to the Supabase backend.** It cannot fix installed builds, which call
  the Firebase URL until they are replaced, and it needs an Apple-revoke edge function anyway.

## Outcomes

- 2026-09-23 (SIM-212): imported and tested. 34 unit tests pass, with 100% of statements,
  lines and functions and 97.29% of branches covered. All 16 rules cases pass under the
  emulator. Against the live ruleset `9170d047`, seven of the 16 fail, among them profile
  delete and the account-deletion sweep, which lists each collection before deleting from it
  as the client does.
- 2026-09-26 (SIM-214): the codebase gained a second function,
  `simpleRitualsCleanupDeletedUser`, an Auth onDelete trigger that removes the whole
  `users/{uid}` Firestore subtree after `deleteUser()` succeeds. Decision 019 records the
  trigger choice and its deploy/test contract.
- Pending: the deploy (rules, then the function), the end-to-end deletion on build 24, and
  archiving the previous backend repository.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Simple Rituals](../intent/feature-simple-rituals.md)
- [Feature: BecomingOne Meditation](../intent/feature-becomingone.md)
- [Decision: One Monorepo per Shared Backend](002-one-monorepo-per-shared-backend.md)
- [Decision: History-Preserving Fold of Separate Repositories](003-history-preserving-fold.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Repository-Wide License Allowlist Gate](010-license-allowlist-gate.md)
- [Decision: Per-Surface Dependabot with SDK-Owned Packages Excluded](011-dependabot-per-surface.md)
- [Decision: Independent Deploys per Surface](012-independent-deploys.md)
- [Decision: Simple Rituals account deletion finishes with an Auth onDelete Firestore cleanup](019-simple-rituals-auth-delete-firestore-cleanup.md)
- [Decision: The Firestore rules and the Apple revoke function live in the monorepo's backend/firebase](../../apps/simplerituals/context/decisions/028-rules-and-revoke-function-in-backend-firebase.md)
  — the Simple Rituals mesh
- [Decision: Apple token revocation runs on a server endpoint, never in the client](../../apps/simplerituals/context/decisions/010-server-side-apple-token-revocation.md)
  — the Simple Rituals mesh
- [backend/firebase/README.md](../../backend/firebase/README.md) — the contract, the deploy and
  rollback runbook, and the custody notes

## Status

- **Created**: 2026-09-23 (Phase: Build)
- **Status**: Accepted
- **Note**: Recorded with the change it describes (SIM-212)
