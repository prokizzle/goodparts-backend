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
 * HOW IT READS PRODUCTION (GOO-923). It selects the applied versions from
 * supabase_migrations.schema_migrations through the Management API's read-only query
 * endpoint, the same call check-grant-drift.mjs makes. It used to run `supabase migration
 * list`, which first creates a temporary login role through the Management API: a write.
 * A read-only token rightly refuses that, so the check failed having verified nothing. The
 * read-only endpoint runs as supabase_read_only_user inside a read-only transaction, so
 * this cannot change production even if the script were wrong. It spawns no CLI and needs
 * no linked project.
 *
 * Credentials: SUPABASE_ACCESS_TOKEN (a personal access token; read-only is enough) and
 * --project-ref. The token goes in one Authorization header and is never printed.
 *
 * Usage:
 *   node scripts/check-migration-drift.mjs --project-ref <ref>
 *
 * Exit codes: 0 in sync, 1 drift or the check could not run. There is no third state:
 * a check that could not reach the database has not verified anything, and reporting
 * that as success is the failure mode this whole family of scripts exists to prevent.
 */

import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readOnlyQuery } from './check-grant-drift.mjs';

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

/** What production has recorded as applied. One column, nothing else. */
export const APPLIED_VERSIONS_QUERY = 'select version from supabase_migrations.schema_migrations order by version';

/**
 * Versions the database reports as applied, from APPLIED_VERSIONS_QUERY's rows.
 *
 * Throws on anything it cannot read rather than skipping it: a skipped row would either
 * invent a pending migration or hide one production has, and both are unverified.
 */
export function remoteVersions(rows) {
  if (!Array.isArray(rows)) throw new Error('schema_migrations answer is not a list of rows');
  const versions = rows.map((row) => {
    const version = row?.version;
    if (typeof version !== 'string' || !/^\d{14}$/.test(version)) {
      throw new Error(`unexpected row from schema_migrations: ${JSON.stringify(row).slice(0, 120)}`);
    }
    return version;
  });
  return [...new Set(versions)].sort();
}

/** Production's applied versions, through the read-only endpoint only. */
export async function fetchRemoteVersions(ref, token, fetchImpl = fetch) {
  return remoteVersions(await readOnlyQuery(ref, token, APPLIED_VERSIONS_QUERY, fetchImpl));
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

/** The first lines of an error's detail, for a log that stays readable. */
function excerpt(detail) {
  return String(detail).trim().split('\n').slice(0, 6).join('\n');
}

function reportDrift(diff, error) {
  error('\nMigration drift between this checkout and production.\n');

  if (diff.missingFromDatabase.length > 0) {
    error(`Production is MISSING ${diff.missingFromDatabase.length} migration(s) the repo has:`);
    for (const v of diff.missingFromDatabase) error(`  - ${v}`);
    error('\n  Code merged against a schema that was never migrated — GOO-343/344 exactly.');
    error('  Apply them:  supabase db push --linked');
    error('  If that reports LegacyDbPushMissingRemoteError, one of them predates the');
    error('  remote tip and NOTHING was applied. That is GOO-347; see docs/ci-migration-drift.md.\n');
  }

  if (diff.missingFromRepo.length > 0) {
    error(`Production HAS ${diff.missingFromRepo.length} migration(s) no file in this repo defines:`);
    for (const v of diff.missingFromRepo) error(`  - ${v}`);
    error('\n  Applied by hand (dashboard, MCP apply_migration) and never committed.');
    error('  Production works; rebuilding from this repo would silently lack it.');
    error('  Recover the SQL and commit it — do NOT drop it from production to match.\n');
  }
}

/**
 * The whole check, with its inputs passed in so a test can run it on fixtures.
 * `filenames` is the migrations directory listing, or the Error reading it threw.
 * Returns the exit code.
 */
export async function runDriftCheck({ ref, token, filenames, fetchImpl = fetch, log = console.log, error = console.error }) {
  if (!token) {
    error(
      'SUPABASE_ACCESS_TOKEN is not set — the schema was NOT verified.\n' +
        'This check reads production and cannot run without it. See docs/ci-migration-drift.md.',
    );
    return 1;
  }
  if (!ref) {
    error('--project-ref is not set — the schema was NOT verified.\n' + 'usage: check-migration-drift.mjs --project-ref <ref>');
    return 1;
  }
  if (filenames instanceof Error) {
    error(`Could not read ${MIGRATIONS_DIR} — the schema was NOT verified.`);
    error(excerpt(filenames.message ?? filenames));
    return 1;
  }

  let remote;
  try {
    remote = await fetchRemoteVersions(ref, token, fetchImpl);
  } catch (err) {
    error('Could not read applied migrations — the schema was NOT verified.');
    error(excerpt(err.message ?? err));
    return 1;
  }

  const repo = repoVersions(filenames);
  const diff = diffVersions(repo, remote);
  if (isInSync(diff)) {
    log(`Repo and production agree — ${repo.length} migration(s) applied.`);
    return 0;
  }
  reportDrift(diff, error);
  return 1;
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function listMigrations() {
  try {
    return readdirSync(MIGRATIONS_DIR);
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

async function main(argv) {
  const code = await runDriftCheck({
    ref: arg(argv, 'project-ref'),
    token: process.env.SUPABASE_ACCESS_TOKEN,
    filenames: listMigrations(),
  });
  process.exit(code);
}

// Direct-invocation guard: see the same note in check-migrations-applied.mjs. A gate
// that silently exits 0 because a path comparison failed is the failure these prevent.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
