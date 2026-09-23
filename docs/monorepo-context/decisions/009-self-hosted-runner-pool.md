# Decision: Self-Hosted Linux Runner Pool

## Context

The organization's GitHub-hosted Actions minutes sit behind a hard budget cap
(`prevent_further_usage`, per `ci.yml`), and `copilot-code-review.yml` records that they
were exhausted for the billing cycle. The organization also runs an ARC-managed pool of
self-hosted Linux runner pods and a separate macOS runner.

## Decision

Every job in every workflow runs on `runs-on: [self-hosted, linux]`, never on
`ubuntu-latest` and never on a bare `self-hosted` label. That includes the three required
checks, the backend's Docker-based jobs (the backend mesh records how they run on the pool),
and Copilot code review, whose runner is configured by the dispatch-only
`copilot-code-review.yml`.

The pool's other shared conventions, no Actions npm cache and concurrency keyed on the PR
number, are recorded with their reasons in the self-hosted workflow skeleton pattern.

## Rationale

`CLAUDE.md` records the runner choice: "the org's GitHub-hosted Actions budget is a hard cap,
and a required check on `ubuntu-latest` would block every merge once it ran out", and "never
bare `self-hosted`, which also matches the org's macOS runner". `copilot-code-review.yml`
adds that Copilot review was the largest hosted consumer in September (about 70 reviews).

## Alternatives Considered

GitHub-hosted runners, which pgTAP used until GOO-583, are the alternative the records reject.
No other alternative is recorded.

## Outcomes

Outcomes to be documented as project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Decision: Technology Stack](001-tech-stack.md)
- [Decision: Unfiltered Required Checks with In-Job Skip Detection](008-required-checks-in-job-skip.md)
- [Decision: Layered Testing: pgTAP, Vitest, Deno, promptfoo](../../backend/context/decisions/011-testing-strategy.md)
  — the backend mesh's record of moving pgTAP onto the pool
- [Pattern: Self-Hosted Workflow Skeleton](../knowledge/patterns/self-hosted-workflow-skeleton.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
