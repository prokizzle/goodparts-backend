# Decision: Simple Rituals account deletion finishes with an Auth onDelete Firestore cleanup

## Context

Simple Rituals deletes an account in two client-side steps today: it enumerates the
client-writable subcollections under `users/{uid}` (`rituals`, `completions`, `profile` and
`installations`), deletes each listed document, and then calls Firebase Auth `deleteUser()`.
That sweep is intentionally incomplete. The shared `goodparts-prod` ruleset keeps
the undeletable namespaces under the same `users/{uid}` root out of the client's delete path:
`digest`, `digests` and `refinements` stay owner-readable but client-unwritable, while
`rateLimits`, `rcWebhookEvents` and `kbRejections` stay fully server-only.

For a uid that also has GoodParts legacy Firebase data, those documents survive the client's
delete sweep. The user is gone from Firebase Auth, but part of their `users/{uid}` subtree
remains in Firestore. SIM-214 re-opened #534's review finding on exactly that point.

The fix has to work for shipped Firebase builds, not only for a future app release. Build 24
and later already call `deleteUser()`. No over-the-air update can add a new destructive
network step to an installed binary, but an Auth deletion trigger can observe the deletion
that already happens.

## Decision

The `simplerituals` Firebase codebase deploys a second function,
`simpleRitualsCleanupDeletedUser`, alongside `simpleRitualsAppleRevoke`.

- **Trigger shape:** an Auth onDelete trigger in `us-central1`, not a callable endpoint.
- **Scope:** when Firebase Auth deletes a user, the trigger removes the entire
  `users/{uid}` Firestore subtree with one recursive delete, not a hard-coded list of
  namespaces.
- **Deletion primitive:** `firestore.recursiveDelete(firestore.doc('users/{uid}'))`, so
  the cleanup reaches both the client-writable paths and every server-only namespace below
  that root, including nested paths like `digest/meta/alerts/*` and
  `refinements/{proposalId}/audit/*`.
- **Operational limits:** `timeoutSeconds: 540` and `maxInstances: 5`, matching the feature's
  requirement that a large account gets enough time to finish deleting while still capping
  what an unexpected burst can cost.
- **Test shape:** one unit test pins the trigger/helper wiring, one emulator test seeds both
  client and undeletable descendants and proves the recursive delete removes the deleted
  user's subtree without touching another user's data, and the existing rules suite keeps
  those namespaces on their intended read/write boundary.
- **Deploy shape:** rules first, then both function ids by codebase:
  `functions:simplerituals:simpleRitualsAppleRevoke` and
  `functions:simplerituals:simpleRitualsCleanupDeletedUser`.

## Rationale

An Auth onDelete trigger is the only smallest-correct fix for installed builds. The client
already performs the auth deletion step, for anonymous, Apple-linked and Google-linked users
alike, so the trigger can finish cleanup without changing app code or waiting for a release.

Deleting the whole `users/{uid}` subtree is safer than enumerating today's known
server-only namespaces. The acceptance criterion is "every `users/{uid}` namespace", and the
shared Firebase project has already accumulated legacy GoodParts data under that root. A
recursive delete makes the cleanup future-proof against another server-only child being added
later and forgotten here.

Running the cleanup *after* auth deletion is acceptable because the feature contract is about
total removal, not synchronous completion before sign-out. The app already invalidates the
session with `deleteUser()`, and the trigger finishes the Firestore side as the follow-on
server step.

## Alternatives Considered

- **A callable HTTPS cleanup endpoint invoked before `deleteUser()`.** Rejected because it would
  need an app change and a new shipped release before any installed Firebase build benefited.
- **Adding the server-only namespaces to the client sweep.** Rejected because the rules are
  correct to keep those paths out of the client's delete surface; opening them for deletion
  would weaken the current write boundary and still miss future namespaces.
- **Deleting a hard-coded server-only list in the trigger.** Rejected because SIM-214 is
  specifically about stale namespaces being forgotten. A whole-subtree delete avoids repeating
  that maintenance hazard.

## Outcomes

- 2026-09-26 (SIM-214): `simplerituals` now exports a second function,
  `simpleRitualsCleanupDeletedUser`, and its emulator test proves a deleted user's
  `rituals`, `completions`, `profile`, `installations`, `rateLimits`, `rcWebhookEvents`,
  `digest`, `digests`, `refinements`, and `kbRejections` documents are removed while another
  user's data remains.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Simple Rituals](../intent/feature-simple-rituals.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](018-backend-firebase-custody.md)
- [Decision: The Firestore rules and the Apple revoke function live in the monorepo's backend/firebase](../../apps/simplerituals/context/decisions/028-rules-and-revoke-function-in-backend-firebase.md)
  — the Simple Rituals mesh's custody record
- [Decision: Account deletion as an ordered state machine with injected side effects](../../apps/simplerituals/context/decisions/009-provider-aware-deletion-state-machine.md)
  — the client-side deletion sequence that ends in `deleteUser()`
- [Decision: Apple token revocation runs on a server endpoint, never in the client](../../apps/simplerituals/context/decisions/010-server-side-apple-token-revocation.md)
  — the other account-deletion function in the same codebase

## Status

- **Created**: 2026-09-26 (Phase: Intent)
- **Status**: Accepted
