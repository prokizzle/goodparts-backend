# Feature: Shanks Awareness Training

## What

Shanks Awareness Training is a separate meditation app with its own name, look and store
identity. It reuses BecomingOne's audio engine, sign-in, catalog reading, course progression,
reflections and session history, and adds its own daily tasks, reminder settings and meal
planning. Its meditations come from a separate catalog on the shared backend, produced with
the repository's content pipeline.

## Why

A second teacher's practice can ship as its own product without forking the engine that
already plays meditations, records sessions and tracks courses. Keeping it next to
BecomingOne means one fix to the shared engine reaches both apps.

## Acceptance Criteria

- [x] A person can sign in and play meditations from the Shanks Awareness catalog.
- [x] The app always uses the shared backend.
- [x] A fix to playback, sign-in or course progress reaches both this app and BecomingOne.
- [x] The app shows offline notices for the open-source software it bundles.
- [x] New meditations reach the app's catalog without an app release, and drafts stay with
      the operator until they are published.

## Related

- [Project Intent](project-intent.md)
- [Project Intent: Shanks Awareness Training](../../apps/shanks-awareness/context/intent/project-intent.md)
  — the Shanks Awareness Training mesh
- [Feature: BecomingOne Meditation](feature-becomingone.md)
- [Feature: Open-Source Attribution and License Compliance](feature-open-source-attribution.md)
- [Feature: Content Production and Publishing](../../apps/shanks-awareness/context/intent/feature-content-production-and-publishing.md)
  — the Shanks Awareness Training mesh's record of the content pipeline
- [Decision: Technology Stack](../decisions/001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](../decisions/002-one-monorepo-per-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](../decisions/004-per-surface-dependencies.md)
- [Decision: Root-Owned Mobile Notice Tooling](../decisions/006-root-mobile-notice-tooling.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](../decisions/013-per-app-eas-projects.md)
- [Decision: Shared Agent Tooling Layout](../decisions/015-agent-tooling-layout.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
