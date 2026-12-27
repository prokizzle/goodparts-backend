import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

/**
 * The GOO-1023 contract migration and its pgTAP test must run the same SQL.
 *
 * embedding_1536_contract_test.sql cannot exercise the migration's own statements: on a fresh
 * `supabase db reset` no merge history exists when the scrub runs, and the guard runs before the
 * columns it checks are gone. So the test runs copies of both, against fixtures built for them.
 * This file holds each copy to the migration's text (whitespace ignored), so the two cannot drift
 * apart while the pgTAP suite stays green.
 *
 *   the copies match the migration          this file
 *   what the scrub and the guard do         embedding_1536_contract_test.sql (pgTAP)
 *
 * The migration is found by suffix: its version slot is renumbered at push.
 */

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
const SUFFIX = '_embedding_1536_contract.sql';
const PGTAP = new URL('../../supabase/tests/embedding_1536_contract_test.sql', import.meta.url);
const REPO_ROOT = new URL('../../', import.meta.url);

const squash = (sql) => sql.replace(/\s+/g, ' ').trim();

function migration() {
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(SUFFIX));
  assert.equal(files.length, 1, `expected exactly one *${SUFFIX} migration, found ${files.length}`);
  return readFileSync(new URL(files[0], MIGRATIONS), 'utf8');
}

/** The `update public.part_merge_history ... ;` statement, semicolon included. */
export function scrubStatement(sql) {
  const match = sql.match(/update public\.part_merge_history\b[^;]*;/);
  assert.ok(match, 'no `update public.part_merge_history` statement found');
  return match[0];
}

/** The first anonymous `do $$ ... $$` block (the guard), without its trailing semicolon. */
export function guardBlock(sql) {
  const start = sql.search(/^do \$\$/m);
  assert.ok(start !== -1, 'no `do $$` block found');
  const close = sql.indexOf('$$', sql.indexOf('$$', start) + 2);
  assert.ok(close !== -1, 'the `do $$` block is not closed');
  return sql.slice(start, close + 2);
}

test('scrubStatement and guardBlock pull the statements out of a migration', () => {
  const sql = [
    '-- header',
    'do $$',
    'begin',
    "  raise exception 'x';",
    'end',
    '$$;',
    'drop function if exists public.f(integer);',
    'update public.part_merge_history',
    "   set snapshot = snapshot #- '{primary,embedding}'",
    ' where true;',
    'reset lock_timeout;',
  ].join('\n');
  assert.equal(guardBlock(sql), "do $$\nbegin\n  raise exception 'x';\nend\n$$");
  assert.equal(
    scrubStatement(sql),
    "update public.part_merge_history\n   set snapshot = snapshot #- '{primary,embedding}'\n where true;",
  );
});

test('the pgTAP test runs the migration scrub verbatim', () => {
  const copy = squash(readFileSync(PGTAP, 'utf8'));
  assert.ok(
    copy.includes(squash(scrubStatement(migration()))),
    'embedding_1536_contract_test.sql no longer contains the migration scrub; copy it again',
  );
});

test('the pgTAP test runs the migration guard verbatim', () => {
  const copy = squash(readFileSync(PGTAP, 'utf8'));
  assert.ok(
    copy.includes(squash(guardBlock(migration()))),
    'embedding_1536_contract_test.sql no longer contains the migration guard; copy it again',
  );
});

test('the guard names no repository file that does not exist', () => {
  const guard = guardBlock(migration());
  const paths = guard.match(/\b(?:backend\/)?(?:worker|supabase|scripts)\/[\w./-]+\.(?:ts|mjs|sql)\b/g) ?? [];
  for (const path of paths) {
    // The guard still spells paths as the monorepo did (backend/...); this repository is that root.
    const resolved = path.startsWith('backend/') ? path.slice('backend/'.length) : path;
    assert.ok(existsSync(new URL(resolved, REPO_ROOT)), `the guard names ${path}, which does not exist`);
  }
});
