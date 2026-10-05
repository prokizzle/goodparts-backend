# Feature: GoodParts Voice Journal

## What

GoodParts is a mobile journal for iOS and Android built around Internal Family Systems. A
person speaks an entry instead of typing it. The app writes down what they said, then shows
which inner parts showed up, the people and situations they talked about, and observations
drawn across many entries, including prompts that quote an earlier line and link back to its
source entry. The first five entries are a free trial. Paid access with monthly
and annual options is built but not yet on sale: both subscriptions are still in store
review.

At the monorepo level this product is the main client of the shared backend. Its own mesh
records the product in full.

## Why

IFS work normally needs a therapist in the room or a disciplined paper notebook, and a
notebook cannot notice that the voice called one name in March is the same one called
another in June. Speaking removes the keyboard, and the catalog built across entries is where
the value compounds. Journals are therapy material, so privacy is part of the product.

## Acceptance Criteria

- [x] A person can speak an entry and receive it back transcribed and analyzed.
- [x] A person can record and analyze five entries free, after which recording asks them to
      upgrade.
- [ ] A person can buy monthly or annual paid access. Built, and waiting on store review.
- [x] People on a current store build receive app updates without reinstalling.

## Related

- [Project Intent](project-intent.md)
- [Project Intent: GoodParts](../../apps/goodparts/context/intent/project-intent.md) — the
  GoodParts app mesh, which documents every feature of the app
- [Feature: Subscription and Trial](../../apps/goodparts/context/intent/feature-subscription-and-trial.md)
  — the GoodParts app mesh's record of the trial and the plans
- [Decision: Technology Stack](../decisions/001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](../decisions/002-one-monorepo-per-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](../decisions/004-per-surface-dependencies.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](../decisions/005-generated-cross-surface-copies.md)
- [Decision: Tooling Invoked Outside the npm Scripts Field](../decisions/007-tooling-outside-npm-scripts.md)
- [Decision: Unfiltered Required Checks with In-Job Skip Detection](../decisions/008-required-checks-in-job-skip.md)
- [Decision: Independent Deploys per Surface](../decisions/012-independent-deploys.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](../decisions/013-per-app-eas-projects.md)
- [Decision: Vale Lint for User-Facing Copy](../decisions/014-user-facing-copy-lint.md)
- [Pattern: Generated Copy with a Check Mode](../knowledge/patterns/generated-copy-with-check.md)
- [Pattern: Direct Tool Invocation Outside npm Scripts](../knowledge/patterns/direct-tool-invocation.md)
- [Pattern: In-Job Change Detector](../knowledge/patterns/in-job-change-detector.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
