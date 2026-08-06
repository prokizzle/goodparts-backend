#!/usr/bin/env node
/**
 * The migration checks that need no production access.
 *
 * `scripts/check-migrations-applied.mjs` answers "does the database have what this
 * checkout has?" and needs to reach the database to do it. This file answers the
 * questions that can be settled from the repo alone, and therefore can run on every
 * PR without trusting CI with any credential:
 *
 *   1. Every migration file on disk is tracked by git.
 *   2. No two migrations share a version.
 *   3. Every filename parses as `<version>_<name>.sql`.
 *   4. No migration is being ADDED with a version older than one already on the
 *      base branch.
 *
 * Check 4 is the one GOO-347 is really about. `supabase db push` refuses an
 * out-of-order migration outright:
 *
 *     LegacyDbPushMissingRemoteError: Found local migration files to be inserted
 *     before the last migration on remote database.
 *
 * Two migrations merged in that state in July, the push that would have applied them
 * failed and did nothing, and production sat four migrations behind for five days —
 * long enough for `20260730000001_cache_entity_embeddings` to break duplicate
 * detection on every entry. The guard worked; there was simply nothing upstream of it
 * that would notice. This is that upstream thing, and it fires at review time, when
 * renaming the file is free, rather than at deploy time, when someone is already
 * mid-deploy and reading an error about a "legacy" push.
 *
 * Check 1 is the other half of how the repo and production come apart. A migration
 * applied straight to the database (the Supabase dashboard, an MCP `apply_migration`)
 * leaves a file that is easy not to commit — production then runs SQL that no
 * checkout contains, and a rebuild from migrations would silently lack it. Only the
 * working tree can see that, so it earns its keep in the pre-push hook rather than in
 * CI, where a fresh clone has no untracked files by construction.
 *
 * Usage:
 *   node scripts/check-migration-hygiene.mjs [base-ref]     # default: origin/master
 *
 * Exit codes: 0 clean, 1 a problem was found (or the repo could not be inspected —
 * an unverifiable tree must never read as a verified one).
 */

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MIGRATIONS_DIR = 'supabase/migrations';
const BACKFILLED_FILE = 'supabase/backfilled-versions.txt';

/**
 * `<14-digit version>_<name>.sql`, which is what the Supabase CLI generates and what
 * its ordering assumes. Anchored at both ends: a filename that merely CONTAINS a
 * timestamp sorts by its full string, so `copy_of_20260101000000_x.sql` would order
 * nowhere near where its author expected.
 */
const FILENAME = /^(\d{14})_[A-Za-z0-9][A-Za-z0-9_-]*\.sql$/;

/** The version prefix, or null when the name is not a migration filename at all. */
export function parseVersion(filename) {
  const match = FILENAME.exec(filename);
  return match ? match[1] : null;
}

/** Filenames that do not parse. Returned rather than thrown so all are reported at once. */
export function findMalformed(filenames) {
  return filenames.filter((name) => parseVersion(name) === null);
}

/**
 * Versions claimed by more than one file.
 *
 * Two files with one version is not a cosmetic problem: `supabase migration list`
 * keys on the version, so the second is indistinguishable from the first once
 * applied, and whichever ran is unknowable afterwards.
 */
export function findDuplicateVersions(filenames) {
  const seen = new Map();
  for (const name of filenames) {
    const version = parseVersion(name);
    if (version === null) continue;
    seen.set(version, [...(seen.get(version) ?? []), name]);
  }
  return [...seen.entries()]
    .filter(([, files]) => files.length > 1)
    .map(([version, files]) => ({ version, files: [...files].sort() }));
}

/**
 * Versions a human has asserted are already applied to production.
 *
 * The out-of-order check asks "will `supabase db push` refuse this?", and push refuses
 * a PENDING migration older than the remote tip. A migration production has already run
 * is not pending, so pushing it is a no-op and the answer is no — but this script has no
 * production access, by design, so it cannot tell the two apart.
 *
 * That gap is not hypothetical. Recovering SQL that was applied by hand (the Supabase
 * dashboard, an MCP `apply_migration`) means committing a file with the version
 * production recorded, which is by definition older than master's tip. Renaming it to
 * satisfy the check is the ONE thing that must not happen: production would then see a
 * pending migration and re-run it.
 *
 * So the escape is an explicit, reviewable assertion rather than a silent exemption.
 * Lines are versions; `#` starts a comment. Anything that is not a bare 14-digit version
 * is ignored rather than guessed at.
 */
export function parseBackfilledVersions(text) {
  const versions = new Set();
  for (const line of String(text).split('\n')) {
    const bare = line.split('#')[0].trim();
    if (/^\d{14}$/.test(bare)) versions.add(bare);
  }
  return versions;
}

/**
 * Added migrations that sort at or before the newest migration already on the base.
 *
 * "At or before", not "before": an added file that ties the base tip is the duplicate
 * case from the database's point of view, and `db push` treats it the same way.
 *
 * An empty base is not a failure — the first migration in a repo has nothing to be
 * out of order with. Neither is a version listed in `backfilled`; see
 * {@link parseBackfilledVersions} for why that escape exists and why renaming is not it.
 */
export function findOutOfOrder(baseFilenames, addedFilenames, backfilled = new Set()) {
  const baseVersions = baseFilenames
    .map(parseVersion)
    .filter((v) => v !== null)
    .sort();
  const tip = baseVersions[baseVersions.length - 1];
  if (tip === undefined) return [];
  return addedFilenames
    .map((name) => ({ name, version: parseVersion(name) }))
    .filter((m) => m.version !== null && m.version <= tip && !backfilled.has(m.version))
    .map((m) => ({ ...m, tip }));
}

/** Migration files present on disk that git does not track. */
export function findUntracked(onDisk, tracked) {
  const known = new Set(tracked);
  return onDisk.filter((name) => !known.has(name));
}

/** Basenames only — every comparison here is by filename, never by path. */
function basenames(paths) {
  return paths
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => p.slice(p.lastIndexOf('/') + 1));
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * The migrations the base ref has, or null when the base cannot be resolved.
 *
 * null is NOT "no migrations". A shallow clone or an unfetched ref both produce a
 * missing base, and reading that as an empty list would make every added migration
 * look like the first one in the repo — the out-of-order check would pass on every
 * PR forever, which is worse than not having it.
 */
function baseMigrations(baseRef) {
  let mergeBase;
  try {
    mergeBase = git(['merge-base', baseRef, 'HEAD']).trim();
  } catch {
    return null;
  }
  try {
    return basenames(git(['ls-tree', '-r', '--name-only', mergeBase, MIGRATIONS_DIR]).split('\n'));
  } catch {
    return null;
  }
}

function report(title, lines) {
  console.error(`\n${title}`);
  for (const line of lines) console.error(`  - ${line}`);
}

function main(argv = process.argv.slice(2)) {
  const baseRef = argv[0] ?? 'origin/master';
  let failed = false;

  let onDisk;
  try {
    onDisk = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'));
  } catch (err) {
    console.error(`Could not read ${MIGRATIONS_DIR} — the migrations were NOT checked.`);
    console.error(String(err.message ?? err));
    process.exit(1);
  }

  let tracked;
  try {
    tracked = basenames(git(['ls-files', `${MIGRATIONS_DIR}/*.sql`]).split('\n'));
  } catch (err) {
    console.error('Could not list tracked migrations — the migrations were NOT checked.');
    console.error(String(err.message ?? err));
    process.exit(1);
  }

  const malformed = findMalformed(onDisk);
  if (malformed.length > 0) {
    failed = true;
    report('Migration filenames that do not parse as <14-digit version>_<name>.sql:', malformed);
    console.error('  The CLI orders migrations by this prefix; a name it cannot read sorts arbitrarily.');
  }

  const duplicates = findDuplicateVersions(onDisk);
  if (duplicates.length > 0) {
    failed = true;
    report(
      'Migration versions claimed by more than one file:',
      duplicates.map((d) => `${d.version}: ${d.files.join(', ')}`),
    );
    console.error('  `supabase migration list` keys on the version, so only one of each pair can ever be recorded.');
  }

  const untracked = findUntracked(onDisk, tracked);
  if (untracked.length > 0) {
    failed = true;
    report('Migration files that git does not track:', untracked);
    console.error('  A migration applied straight to the database (dashboard, MCP apply_migration) leaves');
    console.error('  exactly this. Production runs SQL no checkout contains, and a rebuild would lack it.');
    console.error('  Commit them:  git add supabase/migrations');
  }

  // Absent is the normal case and means "nothing has been asserted", not an error —
  // most repos never need this file. A read failure for any OTHER reason is also
  // treated as empty, which is the strict direction: the check stays on.
  let backfilled = new Set();
  try {
    backfilled = parseBackfilledVersions(readFileSync(BACKFILLED_FILE, 'utf8'));
  } catch {
    /* no assertions on file */
  }

  const base = baseMigrations(baseRef);
  if (base === null) {
    failed = true;
    console.error(`\nCould not resolve a merge base against ${baseRef} — order was NOT checked.`);
    console.error('  Fetch it first (a shallow clone cannot answer this):  git fetch origin master');
  } else {
    const added = onDisk.filter((name) => !base.includes(name));
    const outOfOrder = findOutOfOrder(base, added, backfilled);
    if (outOfOrder.length > 0) {
      failed = true;
      report(
        `Migrations added out of order (the newest on ${baseRef} is ${outOfOrder[0].tip}):`,
        outOfOrder.map((m) => m.name),
      );
      console.error('\n  `supabase db push` REFUSES this and applies nothing:');
      console.error('      LegacyDbPushMissingRemoteError: Found local migration files to be');
      console.error('      inserted before the last migration on remote database.');
      console.error('  That is what left production four migrations behind for five days (GOO-347).');
      console.error('\n  Which fix depends on whether the database has already recorded this version:');
      console.error('    not applied anywhere  -> rename the file to a version after the base tip.');
      console.error('    already in production -> do NOT rename. A rename makes an applied migration');
      console.error('                             look pending, and the next push re-runs it. Record');
      console.error('                             it instead:  supabase migration repair --status applied');
      console.error('  `node scripts/check-migration-drift.mjs` answers which case this is.');
      console.error(`  For the second case, record the assertion in ${BACKFILLED_FILE} so this`);
      console.error('  check stops asking and the reason is on the record.');
    }
  }

  if (failed) process.exit(1);
  console.log(`Migrations look consistent — ${onDisk.length} file(s), all tracked and in order.`);
}

// Only run when invoked directly, so the pure helpers above can be imported by the test
// without the check firing. pathToFileURL, not a `file://` template: the naive form
// compares an encoded URL against a raw path, so a repo path containing a space makes
// the comparison false, main() never runs, and the check silently exits 0. Same reasoning
// as check-migrations-applied.mjs — a gate that quietly reports success is the failure
// these files exist to prevent.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
