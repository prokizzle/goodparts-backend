# Feature: GoodParts Web and ChatGPT Connector

## What

GoodParts Web is the public website for GoodParts and the way a person connects their
private journal to ChatGPT. Once connected and consenting, a person can ask ChatGPT about
their own entries, parts, insights and people, and complete guided reflections that are saved
back to their journal. The same site hosts the web upgrade page for GoodParts Pro and an
operations dashboard for authorized operators.

## Why

People can bring their reflective history into a conversation when they ask for it, without
copying it by hand, while consent, account boundaries and limits on detailed journal text
stay in force. The site also supports the paid product and gives operators enough visibility
to respond to service problems.

## Acceptance Criteria

- [x] A person can connect their GoodParts journal to ChatGPT and give or refuse consent.
- [x] Reflections saved through ChatGPT enter the same analysis as entries recorded in the
      app.
- [x] The connector reads only the connected person's own journal.
- [x] The daily limit on reading entry text that the site states publicly is the limit the
      service enforces.

## Related

- [Project Intent](project-intent.md)
- [Project Intent: GoodParts Web](../../apps/goodparts-web/context/intent/project-intent.md) —
  the GoodParts Web mesh
- [Feature: Account-Wide Privacy Withdrawal](feature-privacy-withdrawal.md)
- [Decision: Technology Stack](../decisions/001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](../decisions/002-one-monorepo-per-shared-backend.md)
- [Decision: Independent Deploys per Surface](../decisions/012-independent-deploys.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
