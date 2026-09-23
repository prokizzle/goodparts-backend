# Feature: Simple Rituals

## What

Simple Rituals is a calm iPhone habit app. The day is split into morning, afternoon and
evening, each holding a short list of rituals. A person marks rituals done, postpones them,
and sees which days were kept. The morning is free; the rest of the day is a single lifetime
purchase.

It was the last product folded into this repository. Its release keeps each person's rituals
in an online account that starts anonymously and can be linked to an Apple or Google sign-in.
That service is not part of this repository, and nothing in this repository serves it. An
alternate path to the shared backend exists in the app but cannot be switched on in a
release.

## Why

Starting without a signup and treating a missed day kindly are the product's point. Its own
mesh records the product in full.

## Acceptance Criteria

- [x] A person can use the shipped app without signing in.
- [x] The shipped app runs without any service from this repository.
- [x] People on a current store build receive app updates without reinstalling.
- [ ] A person can link their rituals to an Apple or Google account. Built; the Simple
      Rituals mesh records device checks still pending.

## Related

- [Project Intent](project-intent.md)
- [Project Intent: SimpleRituals](../../apps/simplerituals/context/intent/project-intent.md) —
  the Simple Rituals mesh
- [Decision: Technology Stack](../decisions/001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](../decisions/002-one-monorepo-per-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](../decisions/004-per-surface-dependencies.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](../decisions/013-per-app-eas-projects.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
