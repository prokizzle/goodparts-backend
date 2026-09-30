# Pattern: Self-Hosted Workflow Skeleton

## Description

Every GitHub Actions workflow in the repository shares one skeleton: each job runs on
`[self-hosted, linux]` with read-only contents permission and an explicit timeout;
workflows triggered by pull requests key their concurrency group on the pull request number
and cancel superseded runs; and every `actions/setup-node` step turns the Actions npm cache
off. Each element carries a comment somewhere in the workflows explaining the failure it
prevents.

Two of those reasons are measured or specific. `ci.yml` records the cache choice with
measurements from 2026-09-11 to 2026-09-14: pod caches were 4.4 to 4.7 GB whatever the
lockfile, a cache hit spent a median of about 8 minutes restoring, 22% of restores and 35% of
saves failed, and `npm ci` took about 10 to 12 seconds either way. "Re-measure before adding
`cache:` back." `ci.yml` and `lint-workflows.yml` record the concurrency key:
`github.head_ref` is only a branch name, so two PRs with the same branch name "would share a
group and cancel each other, and a cancelled required check blocks the merge".

## When to Use

Every new workflow or job, whether required or optional. The two workflows that pull
requests do not trigger differ only in concurrency: the scheduled drift check uses a fixed
group and does not cancel an in-progress run, and the dispatch-only Copilot runner file sets
no group.

## Pattern

1. `runs-on: [self-hosted, linux]`. Never `ubuntu-latest`, which bills the capped hosted
   budget, and never bare `self-hosted`, which also matches the organization's macOS runner.
2. `permissions: contents: read`, at workflow or job level.
3. `timeout-minutes` on every job, sized to the job's real length on a contended pod.
4. `concurrency.group: <name>-${{ github.event.pull_request.number || github.ref }}` with
   `cancel-in-progress: true`, never keyed on `github.head_ref`.
5. `package-manager-cache: false` on `actions/setup-node`, and no `cache:` input.

## Example

From `.github/workflows/lint-workflows.yml`:

```yaml
# Keyed on the PR number rather than `github.head_ref`, which is only a branch NAME and so
# is shared by any two pull requests that happen to have picked the same one — a fork and a
# dependabot branch most realistically. Those two PRs would land in one concurrency group and
# cancel each other, and a cancelled run reports as a non-success check, so once this gate is
# required that collision blocks a PR with nothing wrong with it. ci.yml keys on the PR number
# too (GOO-583).
#
# Stays on the self-hosted pool rather than `ubuntu-latest`: this is a required check, and the
# org's GitHub-hosted Actions budget is a hard cap, so on a hosted runner it would fail to start,
# and block every merge, once that budget ran out.
concurrency:
  group: goodparts-lint-workflows-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  actionlint:
    runs-on: [self-hosted, linux]
    timeout-minutes: 10
    permissions:
      contents: read
```

From `.github/workflows/goodparts-web.yml`:

```yaml
      - name: Setup Node.js
        uses: actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e # v6.4.0
        with:
          node-version: "22.23.2"
          # No Actions npm cache, on purpose: see the `ci` job's Setup Node.js step in ci.yml.
          package-manager-cache: false
```

## Files Using This Pattern

- `.github/workflows/ci.yml` — the source of the cache and concurrency reasoning.
- `.github/workflows/lint-workflows.yml` — `actionlint`.
- `.github/workflows/goodparts-web.yml` — GoodParts Web.
- `.github/workflows/becomingone.yml` — the meditation apps (BecomingOne and Shanks Awareness).
- `.github/workflows/simplerituals.yml` — Simple Rituals.
- `.github/workflows/backend-edge-functions.yml`, `backend-firebase.yml`,
  `backend-migration-lint.yml`, `backend-pgtap.yml`, `backend-scripts.yml`,
  `backend-worker.yml`, `backend-worker-integration.yml` — the backend workflows.
- `.github/workflows/backend-migration-drift.yml` — the scheduled drift check, with a fixed
  concurrency group.
- `.github/workflows/copilot-code-review.yml` — dispatch-only; GitHub reads only its
  `runs-on` to place Copilot code review on the pool.

## Related

- [Decision: Self-Hosted Linux Runner Pool](../../decisions/009-self-hosted-runner-pool.md)
- [Decision: Unfiltered Required Checks with In-Job Skip Detection](../../decisions/008-required-checks-in-job-skip.md)
- [Pattern: In-Job Change Detector](in-job-change-detector.md)
- [Pattern: Path Filter Covers the Read Set](read-set-path-filter.md)
- [Anti-pattern: Secrets Context in a Step Condition](../anti-patterns/secrets-in-step-condition.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
