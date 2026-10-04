# Pattern: In-Job Change Detector

## Description

A job that must always start, because it is a required check or shares a workflow with other
jobs, decides for itself whether its work is needed. Its first step after checkout diffs the
change, writes `run=true` or `run=false` to a step output, and every later step is guarded by
`if: steps.changes.outputs.run != 'false'`. A skipped job still reports success, so branch
protection sees a result, and the job costs a checkout rather than a full run. Every
uncertain case sets `run=true`.

## When to Use

- A required check whose inputs are a subset of the repository (`ci` and `deps` in
  `ci.yml`). A trigger `paths:` filter cannot be used there, because a required check that
  never starts never reports.
- A path-filtered workflow that holds several jobs with different inputs, where the filter is
  the union and each job narrows further (the Meditation apps workflow).

Prefer a plain trigger `paths:` filter for an optional workflow with one set of inputs; a
skipped optional workflow costs nothing.

## Pattern

1. Check out with enough history for the merge commit's first parent: `fetch-depth: 2`, or
   the full history when the job also reads the base commit, as `deps` does.
2. Diff with `git diff --no-renames --name-only HEAD^1 HEAD`, writing the list to a file under
   `$RUNNER_TEMP`, and grep that file rather than piping, so `pipefail` cannot turn a
   `SIGPIPE` into "no match".
3. Set `run=true` when the diff fails, when the event is not a pull request into `main` (for
   the required checks), and when any listed input matches.
4. Match with an ignore list when the inputs are broad and unlisted paths should run the job
   (`ci`); match with an include list when the inputs are few and known (`deps`, the
   meditation and worker jobs).
5. Guard every later step, including `actions/setup-node`, with the output. Leave unguarded
   any step that must run on every change (the `ci` job's name denylist, license gate and
   contract test).
6. Keep the detection a step, not a separate job the work job `needs`.

## Example

From `.github/workflows/becomingone.yml`, the meditation matrix job (BecomingOne and Shanks):

```yaml
      - name: Detect meditation app changes
        id: changes
        run: |
          set -euo pipefail
          list="$RUNNER_TEMP/changed-paths.txt"
          if ! git diff --no-renames --name-only HEAD^1 HEAD > "$list"; then
            echo "::warning::Could not diff this change; running the meditation apps."
            echo "run=true" >> "$GITHUB_OUTPUT"
            exit 0
          fi
          own='^(apps/(becomingone|shanks-awareness)/|scripts/(mobile-|withMobileNotices|generate-notices|check-licenses|check-ios-notices)|scripts/.*-sweep\.json|\.github/workflows/becomingone\.yml$)'
          if [[ "$(grep -cE "$own" "$list" || true)" != "0" ]]; then
            echo "run=true" >> "$GITHUB_OUTPUT"
          else
            echo "No meditation app inputs changed; skipping."
            echo "run=false" >> "$GITHUB_OUTPUT"
          fi

      - name: Setup Node.js
        if: steps.changes.outputs.run != 'false'
        # ...
```

From `.github/workflows/ci.yml`, the reason detection is a step rather than a job:

```yaml
# The detection is a step inside each job rather than a separate job they `need`, on purpose. A
# job skipped by a job-level `if:` also reports success, but it drags in the `needs` chain's
# cancellation and dispatch semantics: a superseded run can leave a skipped required check on the
# same head SHA, and every `if:` has to remember to fail closed when the detector fails. A
# skipped step inside a job that always runs has neither problem, for the price of a checkout.
```

## Files Using This Pattern

- `.github/workflows/ci.yml` — `ci` (ignore list, with migrations and contract authorities
  re-admitted) and `deps` (include list); both required.
- `.github/workflows/becomingone.yml` — the `ci` matrix for BecomingOne and Shanks Awareness
  Training, with an include list inside the workflow's filter (which also admits the root
  notice scripts). Simple Rituals used to be a second job here; it moved to its own
  `simplerituals.yml` with a plain path filter, because a job that only skips itself still
  takes a runner slot and its queue wait.
- `.github/workflows/backend-worker.yml` — the worker job, inside its own path filter.

## Related

- [Decision: Unfiltered Required Checks with In-Job Skip Detection](../../decisions/008-required-checks-in-job-skip.md)
- [Feature: GoodParts Voice Journal](../../intent/feature-goodparts-journal.md)
- [Pattern: Path Filter Covers the Read Set](read-set-path-filter.md)
- [Pattern: Self-Hosted Workflow Skeleton](self-hosted-workflow-skeleton.md)
- [Pattern: Generated Copy with a Check Mode](generated-copy-with-check.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
