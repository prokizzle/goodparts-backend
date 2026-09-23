# Feature: Shared Backend Platform

## What

One backend serves the journaling and meditation apps. It holds every person's journal and
what was derived from it, the shared meditation and course catalogs with per-person
reflections and sessions, the trial and subscription gate, and account deletion. A person
submits an entry and the service analyzes it afterwards, with its progress visible in the
app.

## Why

The derived understanding of a person's journal only becomes useful once it accumulates, so
it has to be consistent, private to its owner and durable across failures. Serving every app
from one place lets a contract change and the clients that depend on it be reviewed together.

## Acceptance Criteria

- [x] The GoodParts app, the ChatGPT connector and Shanks Awareness Training read and write
      through the same backend, and BecomingOne does too when it is configured to.
- [x] Every app that reads a person's journal sees the same entries and the same analysis.
- [x] A person's journal and what was derived from it are readable only by that person.
- [x] A backend change and an app update can ship at different times without breaking the
      apps people already have installed.

## Related

- [Project Intent](project-intent.md)
- [Project Intent: Feeling Mindful Supabase](../../backend/context/intent/project-intent.md)
  — the backend mesh, which documents every backend feature
- [Feature: Crisis Language Safeguard](feature-crisis-safeguard.md)
- [Feature: Account-Wide Privacy Withdrawal](feature-privacy-withdrawal.md)
- [Decision: Technology Stack](../decisions/001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](../decisions/002-one-monorepo-per-shared-backend.md)
- [Decision: History-Preserving Fold of Separate Repositories](../decisions/003-history-preserving-fold.md)
- [Decision: Per-Surface Dependencies with No Hoisting](../decisions/004-per-surface-dependencies.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](../decisions/005-generated-cross-surface-copies.md)
- [Decision: Independent Deploys per Surface](../decisions/012-independent-deploys.md)
- [Pattern: Generated Copy with a Check Mode](../knowledge/patterns/generated-copy-with-check.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
