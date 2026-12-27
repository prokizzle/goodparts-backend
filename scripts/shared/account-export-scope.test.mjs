import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { APP_REPOS, appsRootUrl } from './paths.mjs';

/**
 * The account export reads every app-owned table (GOO-892).
 *
 * export_covers_every_account_table_test.sql (pgTAP) holds export_account_data() to every account
 * table the local schema has. An app's own migrations (<app>/supabase/migrations in
 * each sibling app checkout, see paths.mjs) would run
 * in production only, so pgTAP would never see their tables. None exists today: Simple Rituals'
 * app_simplerituals was the case until 20261007000020 adopted it (GOO-848). This file covers that
 * gap from the source, should an app directory return:
 *
 *   every table an app migration creates with a key to auth.users
 *     is read by the latest export_account_data_<schema without app_> function, by that key
 *     is listed in the pgTAP guard's _exported
 *
 * A new table in an app-owned schema, or a new app-owned schema, fails here until the export
 * reads it.
 */

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
const GUARD = readFileSync(
  new URL('../../supabase/tests/export_covers_every_account_table_test.sql', import.meta.url), 'utf8');

/** schema.table.column of every `references auth.users` inside a `create table` of a SQL file. */
export function authUserKeys(sql) {
  const found = [];
  const table = /create table (?:if not exists )?([a-z0-9_]+)\.([a-z0-9_]+)\s*\(([\s\S]*?)\n\);/gi;
  for (const [, schema, name, body] of sql.matchAll(table)) {
    for (const line of body.split('\n')) {
      const column = line.match(/^\s*([a-z0-9_]+)\s[^\n]*references auth\.users\b/i);
      if (column) found.push(`${schema}.${name}.${column[1]}`);
    }
  }
  const references = sql.match(/references auth\.users\b/gi)?.length ?? 0;
  assert.equal(found.length, references, 'a reference to auth.users outside a create table');
  return found;
}

// Only the sibling app checkouts present are scanned; without them there are no app keys.
const appKeys = APP_REPOS
  .map((app) => new URL(`${app}/supabase/migrations/`, appsRootUrl))
  .filter((dir) => existsSync(dir))
  // A file named like one of this repository's migrations is a reference copy (shanks-awareness
  // keeps such copies) that pgTAP already covers here.
  .flatMap((dir) => readdirSync(dir).filter((file) => file.endsWith('.sql') && !readdirSync(MIGRATIONS).includes(file)).sort()
    .flatMap((file) => authUserKeys(readFileSync(new URL(file, dir), 'utf8'))));

/** The body of the newest backend migration's definition of public.<name>. */
function latestDefinition(name) {
  const files = readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort().reverse();
  for (const file of files) {
    const sql = readFileSync(new URL(file, MIGRATIONS), 'utf8');
    // Only a CREATE counts: a later grant or revoke also names `function public.<name>(` (GOO-926).
    const start = sql.search(new RegExp(`create\\s+(?:or\\s+replace\\s+)?function\\s+public\\.${name}\\(`, 'i'));
    if (start !== -1) return sql.slice(start, sql.indexOf('\n$$;', start));
  }
  return assert.fail(`no migration defines public.${name}`);
}

test('the parser finds the keys a create table references auth.users by', () => {
  // With no app-owned migration directory the checks below hold vacuously; they stay as a guard.
  assert.deepEqual(
    authUserKeys('create table if not exists s.t (\n  id int,\n  user_id uuid references auth.users(id)\n);\n'),
    ['s.t.user_id']);
});

test('every app-owned account table is read by the export, by its key', () => {
  for (const key of appKeys) {
    const [schema, table, column] = key.split('.');
    const source = latestDefinition(`export_account_data_${schema.replace(/^app_/, '')}`);
    assert.match(source, new RegExp(`from ${schema}\\.${table} t where t\\.${column} = \\$1`),
      `export_account_data_${schema.replace(/^app_/, '')} does not read ${key}`);
  }
});

test('the export calls each app-owned reader', () => {
  const main = latestDefinition('export_account_data');
  for (const schema of new Set(appKeys.map((key) => key.split('.')[0]))) {
    assert.match(main, new RegExp(`public\\.export_account_data_${schema.replace(/^app_/, '')}\\(v_uid\\)`));
  }
});

test('the pgTAP guard lists every app-owned account table as exported', () => {
  const exported = GUARD.slice(GUARD.indexOf('insert into _exported values'),
    GUARD.indexOf('create temporary table _excluded'));
  for (const key of appKeys) {
    const [schema, table] = key.split('.');
    assert.ok(exported.includes(`'${schema}.${table}'`), `${schema}.${table} is not in _exported`);
  }
});
