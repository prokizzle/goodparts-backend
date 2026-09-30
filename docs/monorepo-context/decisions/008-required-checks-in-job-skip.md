# Decision: Unfiltered Required Checks with In-Job Skip Detection

## Context

Branch protection on `main` requires three checks: `ci` and `deps` from `ci.yml`, and
`actionlint` from `lint-workflows.yml` (`CLAUDE.md`, and the headers of the six
path-filtered backend workflows). GitHub counts a required check that never reported as
pending. A workflow skipped by a trigger `paths:` filter never reports, so a path-filtered
required check would leave every PR it skipped unmergeable. Before GOO-583, running
everything on every PR meant a backend-only or web-only PR ran the whole app suite (7 to 20
minutes on a pod), and every PR ran a base-lockfile `npm ci` for the dependency gate, which
"drained the runner pool when several branches pushed at once" (`ci.yml`).

## Decision

- **Required checks start on every PR.** `ci.yml` and `lint-workflows.yml` trigger on every
  `pull_request` and on pushes to `main`, with no `paths:` filter.
- **Their first step decides whether to do the work.** In `ci` and `deps`, a step right after
  checkout diffs the PR's merge commit against its first parent. When nothing the job reads
  changed, every later step is skipped and the job still reports success. `actionlint` always
  runs in full.
- **The detectors fail toward running.** `ci` uses an ignore list, so any unlisted path runs
  the suite. It ignores the sibling apps, `backend/` except migrations, the other workflows by
  name, `dependabot.yml`, top-level Markdown, `LICENSE`, the Context Mesh folders (root
  `context/` and `apps/goodparts/context/`), and the Vale and agent-tooling folders, and it
  re-admits the generated-contract authorities. `deps` uses a short include
  list of its known inputs. Both run in full for a PR whose base is not `main` and when the
  diff cannot be computed. `ci` also runs in full on a push to `main`; `deps` runs only on pull
  requests.
- **Some steps ignore the detector.** The license gate, the generated-contract test and the
  `supabase-js` pin check (since 2026-09-30) in `ci` carry no skip condition, so they run on
  every PR whatever changed. Each reads files with plain Node and needs no install.
- **Detection is a step, not a separate job.** The `ci.yml` header explains that a job skipped
  through `needs` and a job-level `if:` drags in cancellation semantics and needs every `if:` to
  fail closed; a skipped step inside a job that always runs has neither problem.
- **Every other workflow is path-filtered, scheduled or dispatch-only.** A filter lists every
  file its workflow reads, not only its own directory (the read-set pattern). The backend
  mesh's testing decision records how the backend workflows reached that state.
- **Optional jobs stay off the bare required names.** GoodParts Web's job is `web` rather
  than `ci`, because a second job named `ci` left branch protection free to count its result
  toward the required check (GOO-583). The Meditation apps workflow's matrix job is also
  called `ci`; its checks report with the matrix value appended (`ci (becomingone)`,
  `ci (shanks-awareness)`).

A PR that touches only this mesh, or only `apps/goodparts/context/`, skips the suite: the
Context Mesh folders are documentation no step reads (GOO-734). The other meshes already sit in
folders `ci` ignores, and the path-filtered Meditation apps and GoodParts Web workflows exclude
`apps/*/context/**`.

## Rationale

The records state it in several places. `ci.yml`: "a required check whose workflow a trigger
filter skipped never reports, so the PR would sit unmergeable forever rather than green."
`lint-workflows.yml`: "GitHub counts never-reported as pending, so a path-filtered gate would
block every PR that does not touch a workflow." `CLAUDE.md`: "a skipped optional check costs
nothing". The ignore list is chosen "so it fails toward running: a path nobody listed ... runs
the suite" (`ci.yml`).

## Alternatives Considered

- **Path-filtered required checks.** Rejected for the reason above.
- **Running the full suite on every PR.** The state before GOO-583; the fold commit accepted it
  at first ("Backend PRs will run the app suite; that is the accepted cost"), and GOO-583
  replaced it because of the runner-pool cost.
- **A detector job that the work job `needs`.** Rejected in the `ci.yml` header.
- **Unfiltered optional workflows with their own detect steps.** The backend workflows ran this
  way until GOO-583; the backend mesh's testing decision records why they moved to path
  filters. At the root, detect steps survive only to narrow work inside a path-filtered
  workflow: the Meditation apps workflow's filter is the union of its jobs' inputs, and each
  job skips itself when its own inputs did not change.

## Outcomes

The backend mesh's testing decision records the switch in detail under "Required and optional
checks after the monorepo fold (2026-09-14, GOO-583)".

On 2026-09-23 (GOO-734, #557) the Context Mesh folders joined `ci`'s ignore list, and
`becomingone.yml` and `goodparts-web.yml` began excluding `apps/*/context/**`, so a
documentation-only mesh change no longer runs any app suite.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](005-generated-cross-surface-copies.md)
- [Decision: Self-Hosted Linux Runner Pool](009-self-hosted-runner-pool.md)
- [Decision: Repository-Wide License Allowlist Gate](010-license-allowlist-gate.md)
- [Decision: Layered Testing: pgTAP, Vitest, Deno, promptfoo](../../backend/context/decisions/011-testing-strategy.md)
  — the backend mesh's record of GOO-583
- [Decision: Testing Strategy](../../apps/becomingone/context/decisions/011-testing-strategy.md)
  — the BecomingOne mesh
- [Decision: Testing and CI](../../apps/shanks-awareness/context/decisions/012-testing-and-ci.md)
  — the Shanks Awareness Training mesh
- [CLAUDE.md](../../CLAUDE.md) — "CI"
- [Pattern: In-Job Change Detector](../knowledge/patterns/in-job-change-detector.md)
- [Pattern: Path Filter Covers the Read Set](../knowledge/patterns/read-set-path-filter.md)
- [Pattern: Self-Hosted Workflow Skeleton](../knowledge/patterns/self-hosted-workflow-skeleton.md)
- [Anti-pattern: Secrets Context in a Step Condition](../knowledge/anti-patterns/secrets-in-step-condition.md)
- [Decision: Testing Strategy: 100% on Pure `.ts`, No Render Tests](../../apps/goodparts/context/decisions/011-testing-strategy.md)
  — the GoodParts app mesh: the app side of GOO-583

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
