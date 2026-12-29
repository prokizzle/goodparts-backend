# Migration drift: what checks it, and what to do when one fires

Four checks answer four different versions of "does production have what the repo has".
They overlap on purpose — the one that would have caught GOO-347 is not the one that
caught GOO-343/344.

| Check | When it runs | Needs production access | Catches |
| -- | -- | -- | -- |
| `check-migration-hygiene.mjs` | PRs and pushes to main that touch `backend-scripts.yml`'s paths (`backend/supabase/**`, `backend/scripts/**`, and the other inputs listed in that workflow's header); by hand | no | out-of-order additions, duplicate/malformed versions, uncommitted migration files |
| `check-migrations-applied.mjs` | `./worker/deploy.sh` | yes | code about to ship ahead of its schema |
| `check-migration-drift.mjs` | daily (`backend-migration-drift.yml`), manual | yes | drift in either direction while nobody deployed |
| `supabase db push` | `./worker/deploy.sh` | yes | refuses to apply an out-of-order migration |

## Why the deploy gate was not enough

`worker/deploy.sh` applies migrations, verifies they landed, and only then deploys. That
closes GOO-343/344 completely: code can no longer reach production ahead of the schema
it reads.

It cannot close GOO-347, for two reasons.

**It only runs when someone deploys.** Two of the four migrations that drifted were
security fixes in SQL-only PRs. Nothing in them changes the worker image, so no deploy
happens, so no gate fires. They sat unapplied for days while their tickets read as done
on the strength of green CI.

**It ignores the other direction on purpose.** A database ahead of the checkout is the
normal state of a feature branch that has not rebased, so the gate prints a note and
passes. On `main` that same condition means production is running SQL no checkout
contains — real, and worth failing on. The daily check is the one that reads it that way.

## Setup — the one thing this needs

`backend-migration-drift.yml` needs a Supabase personal access token. A **read-only** token
is enough, and is what the secret should hold: every check in the job reads, and CI is never
given permission to apply DDL.

`check-migration-drift.mjs` selects `version` from `supabase_migrations.schema_migrations`
through the Management API's read-only query endpoint
(`POST /v1/projects/{ref}/database/query/read-only`), the same call and helper as the grant drift
check below. It runs as `supabase_read_only_user` inside a read-only transaction. It does not use
the Supabase CLI and needs no linked project (GOO-923). It used to run `supabase migration list`,
which first creates a temporary login role through the Management API, a write. A read-only token
refuses that, and the step failed with `Could not list migrations — the schema was NOT verified.
Initialising login role...`. The token is sent in one `Authorization` header and never printed.

Run it by hand from `backend/`:

```bash
SUPABASE_ACCESS_TOKEN=... node scripts/check-migration-drift.mjs --project-ref leedktubqleobkmejral
```

```bash
# 1. Create a token at https://supabase.com/dashboard/account/tokens
# 2. Add it to the repo (or the org, if other repos will want it)
gh secret set SUPABASE_ACCESS_TOKEN --repo prokizzle/goodparts-backend
# 3. Prove it works before waiting a day for the schedule
gh workflow run backend-migration-drift.yml
```

Until the secret exists the scheduled run fails with `SUPABASE_ACCESS_TOKEN is not set —
the schema was NOT verified.` If the token cannot read production (expired, revoked, wrong
project) it fails with `Could not read applied migrations — the schema was NOT verified.` and
the HTTP status. That is deliberate. The alternative — skipping quietly when
unconfigured — is a check that reports success having verified nothing, which is the
exact shape of the failure this whole family of scripts is written to prevent.

## When a check fires

### "Production is MISSING N migration(s) the repo has"

Someone merged a migration and nobody applied it. Apply it:

```bash
supabase db push --linked
```

If that reports `LegacyDbPushMissingRemoteError: Found local migration files to be
inserted before the last migration on remote database`, **nothing was applied** — not
even the migrations that were in order. One of the pending files predates the remote
tip. This is precisely how GOO-347 persisted: the guard fired, did its job, and there
was nothing upstream that noticed the push had done nothing.

`check-migration-hygiene.mjs` now fails on that at review time, so it should not reach
production again. For a file already merged in that state, see below.

### "Production HAS N migration(s) no file in this repo defines"

A migration was applied by hand — the Supabase dashboard, or an MCP `apply_migration`
call — and its file was never committed. Production works. A rebuild from this repo
would silently lack it, and so would every local stack and every pgTAP run.

Recover the SQL and commit it. Do **not** reverse it out of production to make the
check pass.

### "DRIFT: <surface>" (grant and policy drift, GOO-658)

`scripts/check-grant-drift.mjs` runs after the migration check, in the same daily job. It reads
`supabase/tests/client_grant_surface_test.sql` -- the pgTAP file that asserts the exact client
grant surface and every policy on a stack built from migrations -- runs that file's own queries
against production through the Management API's **read-only** endpoint, and diffs the result
against the file's expected rows. One source of truth: the pgTAP rows are what production is
expected to hold.

Sequences too (GOO-1001): the file's section 3b view, `client_sequence_grants`, lists every grant
to `PUBLIC`, `anon`, `authenticated` or `service_role` on a sequence in `public` (extension-owned
ones excluded), and the test expects it empty. The script runs that view's query against
production with the view inlined, and any row back is reported as drift with the sequence, the
role and the privilege. A sequence a role truly needs goes in the view's ALLOWLIST, with its
reason; the script reads it from there and honours it.

It runs as `supabase_read_only_user` inside a read-only transaction, so it cannot change
production even if the script is wrong (a write is refused with `25006`).

- **"in production, not in the migrations"** -- something was created out of band. That is how
  GOO-656 happened: four FOR ALL owner policies existed in production and in no migration, and
  one of them turned a latent grant into a live quota reset. **Find out how it got there before
  removing it**, or it will come back. Then either remove it with a migration, or, if it is
  genuinely wanted, add it to a migration and to the pgTAP file's expected rows.
- **"in the migrations, missing from production"** -- a migration did not apply, or someone
  reverted its effect by hand. Check the migration drift result above first.
- **A platform object** (Supabase creates a few in `public`, like `rls_auto_enable()`): add it to
  `PLATFORM_ROWS` in the script *with the reason*, never to the pgTAP expected rows. The pgTAP
  file describes what the migrations produce; the platform list describes what Supabase adds.

**Why the logs cannot answer "who created it".** GOO-658 tried: the project logs DDL
statement-by-statement and retains it back to at least June, but the pipeline drops some
statements -- the DO block that created `meditation_reflections_owner_all` on 2026-09-14 is absent
while the statements on either side of it are present to the millisecond. So a log search can
confirm a creation it finds, and cannot rule out one it does not. This check exists because
the logs are not a record.

### "FAIL undocumented drift" / "FAIL stale manifest entry" (auth config drift, GOO-922)

`scripts/check-auth-drift.mjs` reads production's Auth config (GET only) and compares it with
`supabase/config.toml` `[auth]` plus `supabase/manifests/auth-config-drift.json`, which lists
every intentional local-vs-prod difference with its reason. Each line names the TOML key, the
API field and both values (secret-named fields print as `<redacted>`).

- **undocumented drift**: production and config.toml differ on a key the manifest does not
  list. Someone changed production auth in the dashboard, or a PR changed config.toml. Find
  out which and whether it was meant. If it was, add an entry with the local value, the prod
  value and a reason you can point to (code, an ADR, an issue; write "unknown — confirm with
  owner" rather than guess). If it was not, revert the side that moved. In production that
  is a dashboard change made by a person; never by CI and never with `supabase config push`.
- **stale manifest entry**: an entry no longer describes reality: its prod or local value moved,
  or the two now agree. Update or delete the entry in the same PR as the decision. An entry
  whose prod value moved is a production change to explain first, as above.
- **production follows git branch "x"** / **default branch is project "x"**: the GitHub
  integration has been repointed. That decides what deploys to production on merge, so treat it
  as a production change: confirm it in Project Settings → Integrations before anything merges.

Never fix this by adding a `[remotes]` block to config.toml. That is what would make the
integration push config.toml's local `[auth]` to production, and `check-no-remotes.mjs` fails the
required `ci` check on any. Run the check by hand from `backend/` with
`SUPABASE_ACCESS_TOKEN=... node scripts/check-auth-drift.mjs`.

### "Migrations added out of order"

The remedy depends on whether production has already run that SQL. The drift check
(`node scripts/check-migration-drift.mjs`) reads only the versions production has recorded
in `supabase_migrations.schema_migrations`:

- **Not applied anywhere** — rename the file to a version after the base tip. Free at
  review time.
- **Recorded in production** (absent from the drift check's MISSING list) — do *not*
  rename. A rename makes an applied migration look pending, and the next `db push` re-runs
  it. Add the version to `supabase/backfilled-versions.txt` instead. The hygiene check has
  no production access, so that file is the only thing that clears it.
- **Run in production but not recorded** (SQL applied by hand, no row) — the drift check
  lists it as MISSING, so confirm the objects against production directly first (for
  example `pg_get_functiondef`, or the catalog). Only if they are there, tell the CLI the
  truth with `supabase migration repair --status applied <version>`, then add the version
  to `supabase/backfilled-versions.txt`. If they are absent, it is the first case: rename.

The check's own failure text (`scripts/check-migration-hygiene.mjs`) still folds the last two
cases into one and prints the `repair` command for both. Follow this list instead.

### "Migration files that git does not track"

The working-tree half of the previous case, caught before it becomes drift. Commit them.

This one is only meaningful where there is a working tree, and nothing runs it there
automatically now. `backend/.githooks/pre-push` used to, but that hook is not wired up in the
monorepo. Run `node scripts/check-migration-hygiene.mjs` from `backend/` before pushing a
migration. A fresh CI clone has no untracked files by construction.
