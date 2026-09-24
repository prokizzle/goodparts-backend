# Feature: BecomingOne Meditation

## What

BecomingOne is a meditation app built on Internal Family Systems, iOS first, with Android
support. A person follows guided meditations and courses, keeps playback going while moving
around the app, writes reflections after a session, and can open a preview of a parts
explorer that shows the same example parts to everyone. By default the app keeps its data in
an online service it shares with Simple Rituals, which is not this repository's shared
backend, and it can use this repository's shared backend instead. The rules that guard its
data in that service are kept here, with Simple Rituals', because the service has one set.

## Why

Guided practice is the other half of the IFS work that GoodParts journals. BecomingOne sits
in this repository because it shares the backend, and because its playback, sign-in and
catalog services are the engine Shanks Awareness Training is built on.

## Acceptance Criteria

- [x] A person can play a guided meditation, and playback continues while they navigate.
- [x] A person can write a reflection after a session.
- [x] The app shows offline notices for the open-source software it bundles.
- [x] People on a current store build receive app updates without reinstalling.

## Related

- [Project Intent](project-intent.md)
- [Project Intent: BecomingOne](../../apps/becomingone/context/intent/project-intent.md) —
  the BecomingOne mesh
- [Feature: Shanks Awareness Training](feature-shanks-awareness.md)
- [Feature: Open-Source Attribution and License Compliance](feature-open-source-attribution.md)
- [Decision: Technology Stack](../decisions/001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](../decisions/002-one-monorepo-per-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](../decisions/004-per-surface-dependencies.md)
- [Decision: Root-Owned Mobile Notice Tooling](../decisions/006-root-mobile-notice-tooling.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](../decisions/013-per-app-eas-projects.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](../decisions/018-backend-firebase-custody.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
