#!/usr/bin/env node
/**
 * Fails when the linked database is missing a migration this checkout contains.
 *
 * This exists because of GOO-343/GOO-344. PR #72 added `parts.embedding` and
 * `persons.embedding` in `20260730000001_cache_entity_embeddings.sql` AND the
 * worker code that selects those columns, in one commit. The worker is deployed
 * by hand (`gcloud run deploy`) and migrations are applied by hand, so only the
 * code went out. For five days every entry's post-enrichment run died on
 *
 *     PostgresError: column "embedding" does not exist
 *
 * in two stages at once, and the embedding cache the PR was written to add never
 * populated a single row. Nothing failed at deploy time — the deploy had no idea
 * the schema was behind, because nothing ever compared them.
 *
 * That is the same failure the goodparts repo's `check-postgrest-embeds.mjs`
 * documents for outage #205: a migration living in a different repo from the code
 * that needs it, with no gate in between. This is the gate for this direction.
 *
 * Deploy ordering is the fix; this is the assertion that the ordering held.
 * `worker/deploy.sh` runs `supabase db push` and then this, so a pending migration
 * stops the deploy instead of reaching production as a runtime error.
 *
 * Usage:
 *   node scripts/check-migrations-applied.mjs
 *
 * Exit codes: 0 in sync, 1 drift (or the check could not run — an unverifiable
 * schema must never read as a verified one).
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * The exact argv for reading the remote migration list.
 *
 * `--output-format json` is NOT optional and its absence is silent: without it the CLI
 * prints a human-readable table, `extractJson` finds no payload, and the check exits 1
 * reporting "could not parse". That fails CLOSED, so nothing unsafe shipped — but it
 * also meant `worker/deploy.sh` could not complete a deploy at all, and the failure
 * read like a broken CLI rather than a missing flag.
 *
 * Exported so its test can assert the flag. check-migration-drift.mjs no longer shares it:
 * it reads schema_migrations through the read-only endpoint instead (GOO-923).
 */
export const MIGRATION_LIST_ARGS = ['migration', 'list', '--linked', '--output-format', 'json'];

/**
 * Pull the JSON payload out of the CLI's stdout.
 *
 * `supabase migration list` prints progress lines ("Initialising login role...",
 * "Connecting to remote database...") before the JSON, so the output is not
 * parseable as a whole. Returns null when there is no JSON object at all, which
 * the caller must treat as a failed check rather than an empty one.
 */
export function extractJson(stdout) {
  for (const line of String(stdout).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      // Not the payload — a progress line that merely begins with a brace.
    }
  }
  return null;
}

/**
 * Whether the payload actually carries a migration list.
 *
 * A valid JSON object with NO `migrations` key is not "zero migrations" — it is a
 * response this script does not understand, and treating it as an empty list
 * would report "in sync, 0 applied" and wave the deploy through on no evidence.
 * An explicit empty array is different and legitimate: a repo with no migrations
 * really is in sync.
 */
export function hasMigrationList(payload) {
  return Array.isArray(payload?.migrations);
}

/** A migration is applied when the remote reports the same version as the local file. */
function isApplied(entry) {
  return typeof entry.remote === 'string' && entry.remote.length > 0;
}

/**
 * Migrations this checkout has that the database does not — the code is ahead of
 * the schema. Deploying into this is exactly GOO-343/344.
 */
export function pendingMigrations(payload) {
  const rows = payload?.migrations ?? [];
  return rows
    .filter((m) => typeof m.local === 'string' && m.local.length > 0 && !isApplied(m))
    .map((m) => m.local);
}

/**
 * Migrations the database has that this checkout does not — the schema is ahead
 * of the code.
 *
 * Reported, but NOT a failure. It is the normal state of a branch that has not
 * rebased onto a colleague's merged migration, and blocking on it would make the
 * deploy gate fire on a condition the deployer usually cannot act on. It is worth
 * printing because it also describes a rollback, where it matters a great deal.
 */
export function unknownMigrations(payload) {
  const rows = payload?.migrations ?? [];
  return rows
    .filter((m) => isApplied(m) && !(typeof m.local === 'string' && m.local.length > 0))
    .map((m) => m.remote);
}

function main() {
  let stdout;
  try {
    stdout = execFileSync('supabase', MIGRATION_LIST_ARGS, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // A CLI that could not reach the project tells us nothing about the schema.
    // Exiting 0 here would let the deploy proceed on no evidence at all.
    console.error('Could not list migrations — the schema was NOT verified.');
    console.error((err.stderr || err.stdout || err.message || '').toString().trim().split('\n').slice(0, 6).join('\n'));
    process.exit(1);
  }

  const payload = extractJson(stdout);
  if (!payload) {
    console.error('Could not parse `supabase migration list` output — the schema was NOT verified.');
    console.error(stdout.trim().split('\n').slice(0, 6).join('\n'));
    process.exit(1);
  }
  if (!hasMigrationList(payload)) {
    console.error('`supabase migration list` returned no migration list — the schema was NOT verified.');
    console.error(JSON.stringify(payload).slice(0, 300));
    process.exit(1);
  }

  const ahead = unknownMigrations(payload);
  if (ahead.length > 0) {
    console.error(`Note: the database has ${ahead.length} migration(s) this checkout does not: ${ahead.join(', ')}`);
    console.error('That is normal on a branch behind master. It matters only if you are rolling back.');
  }

  const pending = pendingMigrations(payload);
  if (pending.length === 0) {
    console.log(`Schema is in sync — ${payload.migrations?.length ?? 0} migration(s) applied.`);
    return;
  }

  console.error(`\n${pending.length} migration(s) in this checkout are NOT applied to the linked database:`);
  for (const version of pending) console.error(`  - ${version}`);
  console.error('\nDeploying now ships code whose schema does not exist yet (GOO-343/GOO-344).');
  console.error('Apply them first:  supabase db push --linked');
  process.exit(1);
}

// Only run when invoked directly, so the pure helpers above can be imported by the
// test without the check firing.
//
// pathToFileURL, not a `file://` template. The naive form compares an encoded URL
// against a raw path, so any repo path containing a space (or any other character
// a URL escapes) makes the comparison false — main() never runs, the script exits
// 0, and the deploy gate silently passes. A gate that quietly reports success is
// the exact failure this file exists to prevent, so it must not have one of its own.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
