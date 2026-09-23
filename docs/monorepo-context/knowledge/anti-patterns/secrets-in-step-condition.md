# Anti-Pattern: Secrets Context in a Step Condition

## Description

Naming `secrets.*` in a step's `if:` to skip the step when a secret is absent. GitHub Actions
does not allow the `secrets` context in a step condition, and the mistake is a parse error
rather than a runtime one, so the whole workflow file is rejected: no jobs run, no log is
written, and the run shows a 0-second red X.

The incident is recorded in `lint-workflows.yml`, which cites commit `a0779ef`: it put
`${{ secrets.* }}` in a step `if:` and "took `ci` and `deps` both off the branch at once with
nothing to read". That commit (`a0779efa`, 2026-08-04) added the PostgREST embed check to
`ci.yml`. It is a branch commit and not in `main`'s history; the version that merged,
`e4ce04f0`, already used the step-output form below.

## Why It Is Wrong

- `ci` and `deps` are required checks. A workflow file that does not parse reports neither,
  so every open pull request is blocked with no failing step to read.
- A lint step inside the broken file cannot catch it, because the file it would report on is
  the one that stopped it from running.
- The obvious workaround does not work either: a step's own `env:` is not in scope for that
  step's `if:`, and a job-level `env:` would put `EXPO_PUBLIC_*` values in scope for
  `expo export`, which inlines anything so named into the bundle.

## Pattern

Detect presence in an earlier step that maps the secrets into its own `env:`, export a
boolean through a step output, and condition the real step on that output. Treat a
half-configured pair as an error rather than as absent. Workflow files are linted from a
separate workflow file, `lint-workflows.yml`, which still parses when another file does not.

## Example

The recorded mistake, from `.github/workflows/ci.yml` at `a0779efa` (lines 83–88):

```yaml
      - name: Check PostgREST embeds resolve against the live schema
        if: ${{ secrets.EXPO_PUBLIC_SUPABASE_URL != '' }}
        env:
          EXPO_PUBLIC_SUPABASE_URL: ${{ secrets.EXPO_PUBLIC_SUPABASE_URL }}
          EXPO_PUBLIC_SUPABASE_ANON_KEY: ${{ secrets.EXPO_PUBLIC_SUPABASE_ANON_KEY }}
        run: node scripts/check-postgrest-embeds.mjs
```

The replacement, from `.github/workflows/ci.yml` at HEAD:

```yaml
      - name: Detect Supabase credentials
        if: steps.changes.outputs.run != 'false'
        id: supabase-credentials
        env:
          URL: ${{ secrets.EXPO_PUBLIC_SUPABASE_URL }}
          KEY: ${{ secrets.EXPO_PUBLIC_SUPABASE_ANON_KEY }}
        run: |
          if [ -n "$URL" ] && [ -n "$KEY" ]; then
            echo "present=yes" >> "$GITHUB_OUTPUT"
          elif [ -z "$URL" ] && [ -z "$KEY" ]; then
            echo "present=no" >> "$GITHUB_OUTPUT"
            echo "::notice::EXPO_PUBLIC_SUPABASE_URL / _ANON_KEY are not set; skipping the PostgREST embed check."
          else
            echo "::error::Exactly one of EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY is set. The embed check needs both, or neither."
            exit 1
          fi

      - name: Check PostgREST embeds resolve against the live schema
        if: steps.supabase-credentials.outputs.present == 'yes'
```

## Files Using This Pattern

- `.github/workflows/ci.yml` — the step-output round trip, with the explanation above the
  detection step.
- `.github/workflows/lint-workflows.yml` — `actionlint` in its own file, whose header
  records the incident.

## Related

- [Decision: Unfiltered Required Checks with In-Job Skip Detection](../../decisions/008-required-checks-in-job-skip.md)
- [Pattern: Self-Hosted Workflow Skeleton](../patterns/self-hosted-workflow-skeleton.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
