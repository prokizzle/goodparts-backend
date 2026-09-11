#!/usr/bin/env node
/**
 * Fails when the repo and the linked database disagree about migrations, in EITHER
 * direction. Unattended: meant for a schedule, not for a person mid-deploy.
 *
 * There is already a gate for one direction at one moment —
 * `scripts/check-migrations-applied.mjs`, which `worker/deploy.sh` runs so code cannot
 * ship ahead of its schema. It closed GOO-343/344. It does not close GOO-347, for two
 * reasons:
 *
 *   1. **It only runs when someone deploys.** Two of the four migrations that drifted
 *      were security fixes in SQL-only PRs — nothing about them changes the worker
 *      image, so no deploy happens, so no gate fires. They sat unapplied while their
 *      tickets read as done on the strength of green CI.
 *
 *   2. **It deliberately ignores the other direction.** A database ahead of the
 *      checkout is normal on a feature branch, so it prints a note and passes. On
 *      master that reasoning inverts: a migration in production that master does not
 *      contain means production is running SQL no checkout has, and rebuilding from
 *      migrations would silently lack it. That is a real defect and this fails on it.
 *
 * So: same underlying question, different vantage point. That one asks "is it safe to
 * deploy right now?"; this one asks "did anything drift while nobody was deploying?"
 *
 * Credentials: needs SUPABASE_ACCESS_TOKEN (a personal access token) and a linked
 * project. Read-only — it runs `supabase migration list`, never `db push`. CI is never
 * given permission to change production schema.
 *
 * Usage:
 *   node scripts/check-migration-drift.mjs
 *
 * Exit codes: 0 in sync, 1 drift or the check could not run. There is no third state:
 * a check that could not reach the database has not verified anything, and reporting
 * that as success is the failure mode this whole family of scripts exists to prevent.
 */

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { extractJson, hasMigrationList, MIGRATION_LIST_ARGS } from './check-migrations-applied.mjs';

const MIGRATIONS_DIR = 'supabase/migrations';

/** The 14-digit version prefix, or null. Mirrors check-migration-hygiene's parser. */
export function versionOf(filename) {
  const match = /^(\d{14})_/.exec(filename);
  return match ? match[1] : null;
}

/**
 * Versions the repo has. Sorted, deduplicated — duplicate and malformed names are
 * check-migration-hygiene's job, and this must not fail twice for one cause.
 */
export function repoVersions(filenames) {
  const versions = filenames
    .filter((name) => name.endsWith('.sql'))
    .map(versionOf)
    .filter((v) => v !== null);
  return [...new Set(versions)].sort();
}

/**
 * Versions the database reports as applied.
 *
 * `supabase migration list` returns a row per version with `local` and `remote`
 * fields; a non-empty `remote` is the database's own record that it ran.
 */
export function remoteVersions(payload) {
  const rows = payload?.migrations ?? [];
  return rows
    .filter((m) => typeof m.remote === 'string' && m.remote.length > 0)
    .map((m) => m.remote)
    .sort();
}

/**
 * The two-directional diff.
 *
 * `missingFromDatabase` — the repo has it, production does not. This is GOO-343/344:
 * code merged against a schema that was never migrated.
 *
 * `missingFromRepo` — production has it, the repo does not. This is a migration
 * applied by hand (dashboard, MCP `apply_migration`) whose file was never committed.
 * Production works; a rebuild from the repo would not.
 */
export function diffVersions(repo, remote) {
  const remoteSet = new Set(remote);
  const repoSet = new Set(repo);
  return {
    missingFromDatabase: repo.filter((v) => !remoteSet.has(v)),
    missingFromRepo: remote.filter((v) => !repoSet.has(v)),
  };
}

/** Whether the two sides agree. Separated so the exit decision is one readable line. */
export function isInSync(diff) {
  return diff.missingFromDatabase.length === 0 && diff.missingFromRepo.length === 0;
}

function fail(headline, detail) {
  console.error(headline);
  if (detail) console.error(String(detail).trim().split('\n').slice(0, 6).join('\n'));
  process.exit(1);
}

function main() {
  if (!process.env.SUPABASE_ACCESS_TOKEN) {
    fail(
      'SUPABASE_ACCESS_TOKEN is not set — the schema was NOT verified.\n' +
        'This check reads production and cannot run without it. See docs/ci-migration-drift.md.',
    );
  }

  let filenames;
  try {
    filenames = readdirSync(MIGRATIONS_DIR);
  } catch (err) {
    fail(`Could not read ${MIGRATIONS_DIR} — the schema was NOT verified.`, err.message ?? err);
  }

  let stdout;
  try {
    stdout = execFileSync('supabase', MIGRATION_LIST_ARGS, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    fail(
      'Could not list migrations — the schema was NOT verified.',
      (err.stderr || err.stdout || err.message || '').toString(),
    );
  }

  const payload = extractJson(stdout);
  if (!payload || !hasMigrationList(payload)) {
    fail('`supabase migration list` returned nothing usable — the schema was NOT verified.', stdout);
  }

  const repo = repoVersions(filenames);
  const remote = remoteVersions(payload);
  const diff = diffVersions(repo, remote);

  if (isInSync(diff)) {
    console.log(`Repo and production agree — ${repo.length} migration(s) applied.`);
    return;
  }

  console.error('\nMigration drift between this checkout and production.\n');

  if (diff.missingFromDatabase.length > 0) {
    console.error(`Production is MISSING ${diff.missingFromDatabase.length} migration(s) the repo has:`);
    for (const v of diff.missingFromDatabase) console.error(`  - ${v}`);
    console.error('\n  Code merged against a schema that was never migrated — GOO-343/344 exactly.');
    console.error('  Apply them:  supabase db push --linked');
    console.error('  If that reports LegacyDbPushMissingRemoteError, one of them predates the');
    console.error('  remote tip and NOTHING was applied. That is GOO-347; see docs/ci-migration-drift.md.\n');
  }

  if (diff.missingFromRepo.length > 0) {
    console.error(`Production HAS ${diff.missingFromRepo.length} migration(s) no file in this repo defines:`);
    for (const v of diff.missingFromRepo) console.error(`  - ${v}`);
    console.error('\n  Applied by hand (dashboard, MCP apply_migration) and never committed.');
    console.error('  Production works; rebuilding from this repo would silently lack it.');
    console.error('  Recover the SQL and commit it — do NOT drop it from production to match.\n');
  }

  process.exit(1);
}

// Direct-invocation guard: see the same note in check-migrations-applied.mjs. A gate
// that silently exits 0 because a path comparison failed is the failure these prevent.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
