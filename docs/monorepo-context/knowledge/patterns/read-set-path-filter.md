# Pattern: Path Filter Covers the Read Set

## Description

Every optional workflow is path-filtered on both `pull_request` and `push`, and its filter
lists every file the workflow's jobs and tests read, not only the directory the workflow is
named after. A test in one surface that reads a file in another surface puts that file in the
filter, with a comment naming the test that reads it. The two trigger lists are kept
identical.

## When to Use

- Adding or changing any workflow that is not a required check.
- Adding a test that reads a file outside its own surface: add the path to that workflow's
  filters, on both triggers, in the same change.

Never use it on a required check (`ci`, `deps`, `actionlint`); those use the in-job change
detector instead.

## Pattern

1. List the workflow's own directory and the workflow file itself.
2. For each test or script that reads another path, add that path, with a comment naming the
   reader.
3. Copy the list to the other trigger unchanged.
4. Put a header comment on the workflow saying it is path-filtered because it is not
   required, and what to do if it ever becomes required (drop the filter first).

## Example

From `.github/workflows/goodparts-web.yml`:

```yaml
# Path-filtered because it is not a required check. A skipped required check never reports
# and blocks the merge; a skipped optional one costs nothing. If this is ever made required,
# drop the filter first (see the header of ci.yml).
on:
  pull_request:
    paths:
      - "apps/goodparts-web/**"
      # The Context Mesh is documentation; nothing this workflow runs reads it.
      - "!apps/goodparts-web/context/**"
      # src/lib/mcp-disclosure.test.ts reads the migration that declares the connector's daily
      # transcript-read limit, so /chatgpt cannot state a number the database does not enforce.
      # A filter has to cover every file its workflow reads, not just its own directory.
      - "backend/supabase/migrations/**/*.sql"
      - ".github/workflows/goodparts-web.yml"
```

From `.github/workflows/backend-scripts.yml`:

```yaml
# `backend/supabase/**` is deliberately broad. A test that starts reading a new path outside this
# list must add it here, on both triggers, or it stops running on the PRs that can break it.
on:
  pull_request:
    paths:
      - "backend/scripts/**"
      - "backend/supabase/**"
      - "apps/goodparts/package.json"
      - "apps/goodparts/package-lock.json"
      - "backend/worker/package.json"
      - "backend/worker/package-lock.json"
      - "apps/goodparts/src/services/admit-rejection-codes.json"
      # expected-caller-contract.test.mjs reads the app's half of the header contract.
      - "apps/goodparts/src/supabase/expectedCaller.ts"
      # ...
```

## Files Using This Pattern

- `.github/workflows/backend-scripts.yml` — reads the app's package files, its copy of the
  admit manifest and its `expectedCaller.ts`, the worker's gateway and `service.yaml`, and two
  GoodParts Web files.
- `.github/workflows/goodparts-web.yml` — reads the backend migrations.
- `.github/workflows/backend-worker.yml` — reads the edge functions, the crisis-signal package
  and its sync script, plus the mobile generated crisis-signal copies.
- `.github/workflows/backend-worker-integration.yml` — reads the crisis-signal package and its
  sync script, plus the mobile generated crisis-signal copies.
- `.github/workflows/becomingone.yml` — reads the root notice and license scripts and their
  sweep data.
- `.github/workflows/backend-pgtap.yml` — reads `backend/supabase/config.toml`, which
  `supabase db start` uses.

## Related

- [Decision: Unfiltered Required Checks with In-Job Skip Detection](../../decisions/008-required-checks-in-job-skip.md)
- [Pattern: In-Job Change Detector](in-job-change-detector.md)
- [Pattern: Self-Hosted Workflow Skeleton](self-hosted-workflow-skeleton.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
