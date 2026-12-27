#!/usr/bin/env node
/**
 * Fails if `supabase/config.toml` declares any `[remotes]` configuration (GOO-922).
 *
 * WHY. Production is the Supabase GitHub integration's default branch, which follows git `main`.
 * On merge the integration deploys migrations, the Edge Functions and the Storage buckets that
 * config.toml declares; "all other configurations, including API, Auth, and seed files, are
 * ignored by default" (docs: deployment/branching/github-integration). Config merging only
 * applies to a remote declared in a `[remotes.<name>]` block with that project's id
 * (docs: deployment/branching/configuration). This file's `[auth]` is written for the local
 * stack and differs from production in a dozen documented places
 * (`supabase/manifests/auth-config-drift.json`): a remote pointed at production would turn off
 * Apple sign-in, anonymous sign-in and the OAuth server there. So no remote is allowed at all,
 * not just one with production's id: a project id can be changed in a one-line follow-up.
 *
 * Any spelling counts: a `[remotes]` or `[remotes.<name>...]` table (quoted, spaced or an array
 * of tables), a dotted `remotes.<...>` key, or an inline `remotes = { ... }` table. The match is
 * case-insensitive because the CLI reads config keys case-insensitively. Lines inside comments
 * and multi-line strings are not declarations (see `toml-config.mjs`).
 *
 * Run in CI by the required `ci` job (unguarded, next to check-auth-config) and by the optional
 * backend-scripts.yml, both through `check-no-remotes.test.mjs` and this CLI.
 *
 * USAGE
 *   node scripts/check-no-remotes.mjs           # checks supabase/config.toml
 *   node scripts/check-no-remotes.mjs <path>    # checks another file
 *   node scripts/check-no-remotes.mjs -         # checks stdin
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseToml } from './toml-config.mjs';

const DEFAULT_CONFIG = fileURLToPath(new URL('../../supabase/config.toml', import.meta.url));

const isRemotes = (segments) => segments[0]?.toLowerCase() === 'remotes';

/** Human-readable violations, one per remotes table or top-level remotes key; empty when clean. */
export function remotesViolations(text) {
  const { tables, assignments } = parseToml(text);
  const fromTables = tables
    .filter(({ segments }) => isRemotes(segments))
    .map(({ segments, line }) => `[${segments.join('.')}] table declared (line ${line})`);
  // A key under a [remotes...] table is already reported by its table header.
  const fromKeys = assignments
    .filter(({ segments, line }) => isRemotes(segments) && !underRemotesTable(tables, line))
    .map(({ segments, line }) => `${segments.join('.')} key set (line ${line})`);
  return [...fromTables, ...fromKeys];
}

/** Whether the nearest table header above `line` is a remotes table. */
function underRemotesTable(tables, line) {
  const header = tables.filter((table) => table.line < line).at(-1);
  return header ? isRemotes(header.segments) : false;
}

function main(argv) {
  const source = argv[0] ?? DEFAULT_CONFIG;
  const text = source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8');
  const violations = remotesViolations(text);
  if (violations.length === 0) {
    console.log(`ok: no [remotes] configuration in ${source}`);
    return 0;
  }
  console.error(`[remotes] guard failed for ${source} (GOO-922):`);
  for (const violation of violations) console.error(`  - ${violation}`);
  console.error(
    'A [remotes] block makes the Supabase GitHub integration apply this local config to that ' +
      'project on merge. Change production auth in the dashboard and record it in ' +
      'supabase/manifests/auth-config-drift.json instead.',
  );
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
