# Decision: Additive, Never-Edited Ordered Migrations

## Context

The database is the system of record for this product: schema, row-level security,
grants and the security-definer RPCs that clients call all live in
`supabase/migrations/`. `AGENTS.md` states the position directly:

> - Add schema or policy changes as a new ordered migration in `supabase/migrations/`.
> - Treat migrations as the source of truth. Do not patch generated local database state manually.

That makes the migration directory the only description of what production looks like.
It also means a migration that has already been applied somewhere cannot be
retroactively corrected — the deployed database has already run the old text. Several
of the RPCs in this repo have needed correcting after landing: a security fix, an
idempotency fix, a race-condition fix. Each of those had to be expressible without
touching the file that shipped the bug.

## Decision

Migrations are named `YYYYMMDDNNNNNN_name.sql`, applied in filename order, and are
never modified once landed. A correction or refinement ships as a **new** migration
later in the ordering that redefines the object, and its header comment names the
previous live definition it supersedes. `CLAUDE.md` records the rule:

> Migrations are strictly ordered and additive — `YYYYMMDDNNNNNN_name.sql`, never edited after landing (see the `submit_audio_entry` / `reconcile` chains, each refinement a new file). Squawk runs with `assume_in_transaction = true` and `prefer-bigint-over-int` excluded.

Three chains in the repository are the worked examples.

**`submit_audio_entry` — `20260724000003` → `000006` → `000008`.**
`supabase/migrations/20260724000003_submit_audio_entry.sql` introduced the audio-first
admit path. Its own header already illustrates the convention, because it had to
reconstruct the then-current definition of the sibling `submit_entry` RPC by reading
its chain:

```sql
-- submit_audio_entry: the audio-first admit path for long recordings. Same gates as
-- the LIVE submit_entry (SECURITY DEFINER) — that function has been redefined twice
-- since its original 20260621000002 migration: 20260626000001 hardened the
-- subscription gate to also check subscription_expires_at, and 20260627000001 added
-- p_prompt_id + prompt-answer linkage. This mirrors the definition installed by
-- 20260627000001 (the current live one), not the stale original.
```

`20260724000006_submit_audio_entry_path_ownership.sql` then fixed an IDOR in it:

```sql
-- Security fix (IDOR): submit_audio_entry (20260724000003) accepted an arbitrary
-- p_storage_path and stored it in entries.audio_path without verifying the path
-- belongs to the calling user.
```

and `20260724000008_submit_audio_entry_idempotent_retry.sql` fixed duplicate admission
on top of that, again naming the live definition it replaces:

```sql
-- Duplicate-admission fix: submit_audio_entry (live definition
-- 20260724000006_submit_audio_entry_path_ownership.sql) admitted an audio entry with a
-- plain `insert into public.entries (...) returning id into v_entry_id` and no
-- constraint tying an entry to the Storage object it was admitted with.
```

**`reconcile_stuck_transcriptions` — `20260724000004` → `000007` → `000009`.**
`20260724000004_transcription_reconcile.sql` added the scheduled backstop for missed
transcription webhooks. `20260724000007_reconcile_require_provider_submitted.sql`
narrowed it:

```sql
-- Fix: reconcile_stuck_transcriptions (20260724000004) fails EVERY entry sitting in
-- 'transcribing' past the timeout, regardless of whether the worker has actually
-- submitted it to AssemblyAI yet.
```

and `20260724000009_reconcile_fails_pipeline_job.sql` made its failure path consistent
with the rest of the codebase:

```sql
-- Consistency fix: reconcile_stuck_transcriptions (live definition
-- 20260724000007_reconcile_require_provider_submitted.sql) times out a stuck audio
-- entry by setting entries.status = 'failed', but left the entry's pipeline_jobs row
-- exactly as processTranscription claimed it: status = 'running'.
```

**`rename_part` — `20260704000001` → `000002`.**
`20260704000001_rename_part_unique_violation.sql` backported a `unique_violation`
handler from the sibling `rename_person` RPC, and
`20260704000002_rename_part_retry.sql` closed the remaining edge in that handler:

```sql
-- rename_part — close the vanished-collider edge in the unique_violation handler
-- (GOO-304, from the Seer review on GOO-299/#31).
--
-- The prior handler (20260704000001) caught a 23505 from the rename UPDATE and
-- re-read the colliding part to return its id. But if the concurrent tx that
-- caused the 23505 also DELETES the collider before that re-SELECT, the id came
-- back null and the RPC returned collision = true with a null collision_part_id —
```

Migrations are linted by Squawk, configured repo-wide in `.squawk.toml`:

```toml
pg_version = "17.0"
assume_in_transaction = true
excluded_rules = [
  # Counter and duration columns are intentionally bounded for this schema.
  "prefer-bigint-over-int",
]
```

CI runs that lint over **changed migrations only**.
`.github/workflows/migration-lint.yml` is path-filtered to
`supabase/migrations/**/*.sql`, `.github/workflows/migration-lint.yml` and
`.squawk.toml`, installs `squawk-cli@2.57.0`, and diffs the base against the head
commit to build its file list:

```yaml
          git diff --name-only --diff-filter=AM "$BASE_SHA" "$HEAD_SHA" -- "supabase/migrations" \
            | grep -E '\.sql$' > changed-migrations.txt || true

          if [ ! -s changed-migrations.txt ]; then
            echo "No changed migrations to lint."
            exit 0
          fi

          printf 'Linting migrations:\n'
          sed 's/^/ - /' changed-migrations.txt
          xargs squawk --config .squawk.toml < changed-migrations.txt
```

It also short-circuits when there is no previous revision to diff against
(`if [[ "$BASE_SHA" =~ ^0+$ ]]`). `AGENTS.md` documents the same command for local
use: `npx --yes squawk-cli --config .squawk.toml supabase/migrations/<migration>.sql`.

This excerpt is the pre-fold `migration-lint.yml`. The workflow is now
`.github/workflows/backend-migration-lint.yml` at the monorepo root; it runs from `backend/`,
hence `git diff --relative`, and how it chooses the lint base for a merge push is under
Outcomes, 2026-09-11.

## Rationale

The convention itself is recorded (`CLAUDE.md`, `AGENTS.md`), but the underlying
"why never edit" is not written down as such. Rationale not documented in the existing
codebase; inferred from implementation. The inference the code supports: immutability
of applied migrations is what makes "the migration directory is the source of truth" a
true statement rather than an aspiration — because an already-applied file has already
executed against production, the only way to change behaviour is a later file, and the
chains above show the practice being followed even for security fixes, which is exactly
the pressure that would tempt an in-place edit.

The chain headers carry a second, load-bearing benefit that the code demonstrates:
when a function has been redefined several times, the *live* definition is the last
file in its chain, not the first. `20260724000003_submit_audio_entry.sql` had to state
that it "mirrors the definition installed by 20260627000001 (the current live one),
not the stale original" precisely because reading only the earliest file would have
reproduced a stale, less-hardened function. Naming the superseded file in every
refinement header is what keeps that discoverable.

The Squawk configuration is explained by its own comment: `prefer-bigint-over-int` is
excluded because "Counter and duration columns are intentionally bounded for this
schema." `assume_in_transaction = true` matches how the Supabase CLI applies migration
files, and `pg_version = "17.0"` pins the linter to the Postgres major this schema
targets.

Linting only changed migrations follows from immutability: files that already landed
cannot be modified in response to a new lint finding, so re-linting the whole directory
on every pull request would produce failures nobody is permitted to fix.

## Alternatives Considered

Alternatives not documented in the existing codebase.

## Outcomes
Outcomes to be documented as the project evolves.

**2026-08-13 — squawk 2.57.0 → 2.62.0 (GOO-409).** The pin above reflects the version
current when this decision was written; the live pin is in `backend-migration-lint.yml`.
The bump's triage found zero new findings across all 61 migrations: 2.60.0 split
`require-timeout-settings` into `require-lock-timeout` + `require-statement-timeout`
(name-only for this repo — no ignore comment referenced the old name), and 2.62.0's new
`ban-duplicate-column-assignments` fires nowhere. The 10 files both versions flag are
the pre-2026-07 migrations that predate the timeout convention — applied production
history, never edited per this decision, and never re-linted because CI lints changed
files only. Every convention-era migration lints clean under 2.62.0.

**2026-09-11 — monorepo import push lint baseline.** The first `main` push after folding the
backend into `backend/` made GitHub compare the merge commit against the frontend-only first
parent, so Squawk saw every imported historical migration as newly added and failed on the
known pre-2026-07 timeout findings above. `backend-migration-lint.yml` now uses a push merge
commit's second parent as the lint base, linting only migration edits made by merge
resolution. Pull-request runs still diff base-to-head, and non-merge pushes still diff
`github.event.before` to `github.sha`.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Journal Entry Capture](../intent/feature-journal-entry-capture.md)
- [Feature: Parts Directory](../intent/feature-parts-directory.md)
- [Pattern: Additive Migration Refinement Chain](../knowledge/patterns/additive-migration-refinement-chain.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
