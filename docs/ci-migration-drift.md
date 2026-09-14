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

`backend-migration-drift.yml` needs a Supabase personal access token. It is used only for
`supabase migration list`, which reads; CI is never given permission to apply DDL.

```bash
# 1. Create a token at https://supabase.com/dashboard/account/tokens
# 2. Add it to the repo (or the org, if other repos will want it)
gh secret set SUPABASE_ACCESS_TOKEN --repo feeling-mindful/goodparts
# 3. Prove it works before waiting a day for the schedule
gh workflow run backend-migration-drift.yml
```

Until the secret exists the scheduled run fails with `SUPABASE_ACCESS_TOKEN is not set —
the schema was NOT verified.` That is deliberate. The alternative — skipping quietly when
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

### "Migrations added out of order"

The remedy depends on whether the database has already recorded that version, which the
drift check answers:

- **Not applied anywhere** — rename the file to a version after the base tip. Free at
  review time.
- **Already applied to production** — do *not* rename. A rename makes an applied
  migration look pending, and the next `db push` re-runs it. Tell the CLI the truth
  instead: `supabase migration repair --status applied <version>`.

### "Migration files that git does not track"

The working-tree half of the previous case, caught before it becomes drift. Commit them.

This one is only meaningful where there is a working tree, and nothing runs it there
automatically now. `backend/.githooks/pre-push` used to, but that hook is not wired up in the
monorepo. Run `node scripts/check-migration-hygiene.mjs` from `backend/` before pushing a
migration. A fresh CI clone has no untracked files by construction.
