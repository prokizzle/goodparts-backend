import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

/**
 * The account-deletion scope manifest must describe what delete_account() actually erases (GOO-849).
 *
 * delete_account deletes the auth user and every app's rows cascade with it. The GoodParts dialog
 * said only GoodParts' journal went, which is a promise that did not match the behaviour. The
 * dialog is now generated from account-deletion-scope.json, so the manifest has to stay exact:
 *
 *   live schema == GOO-827's lists     claim_covers_every_account_fk_test.sql (pgTAP)
 *   every key cascades but retained    delete_account_cascades_every_account_fk_test.sql (pgTAP)
 *   GOO-827's lists == this manifest   this file
 *   app migrations == this manifest    this file: every apps/<app>/supabase/migrations FK
 *   manifest names == dialog copy      apps/goodparts deleteAccountCopy test
 *
 * A new app's table therefore fails pgTAP until it is in GOO-827's lists, then fails here until it
 * is placed under an app, and the app test then fails until the dialog names that app.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const scope = JSON.parse(read('../supabase/manifests/account-deletion-scope.json'));
const COVERAGE = read('../supabase/tests/claim_covers_every_account_fk_test.sql');
const CASCADE = read('../supabase/tests/delete_account_cascades_every_account_fk_test.sql');

const COLUMN = /'([a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+)'/g;

/**
 * The schema.table.column literals inside `insert into <table> values ... );` of a pgTAP file.
 * Ends at `);` + newline rather than the first `;`, because the reasons contain semicolons.
 */
export function listedColumns(sql, table) {
  const start = sql.indexOf(`insert into ${table} values`);
  assert.notEqual(start, -1, `no insert into ${table}`);
  const body = sql.slice(start, sql.indexOf(');\n', start));
  return [...body.matchAll(COLUMN)].map((match) => match[1]);
}

const accountFkColumns = ['_moved', '_handled', '_excluded']
  .flatMap((table) => listedColumns(COVERAGE, table));

const appColumns = scope.apps.flatMap((app) => app.columns);
const manifestColumns = [
  ...appColumns,
  ...scope.account.columns,
  ...scope.retained.map((entry) => entry.column),
];
const inAppMigrations = scope.apps.filter((app) => app.schemaInAppMigrations);

/**
 * The schema.table.column of every `references auth.users` inside a `create table` of a SQL
 * file. Throws when a reference sits anywhere else (an `alter table ... add`), so a key the
 * parser cannot place fails loudly instead of being skipped.
 */
export function authUserFkColumns(sql) {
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

const APPS_DIR = new URL('../../apps/', import.meta.url);

/** Every app-owned migration directory: apps/<app>/supabase/migrations. */
const appMigrationDirs = readdirSync(APPS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => `apps/${entry.name}/supabase/migrations`)
  .filter((dir) => existsSync(new URL(`../../${dir}`, import.meta.url)));

function migrationFkColumns(dir) {
  const url = new URL(`../../${dir}/`, import.meta.url);
  return readdirSync(url).filter((file) => file.endsWith('.sql')).sort()
    .flatMap((file) => authUserFkColumns(readFileSync(new URL(file, url), 'utf8')));
}

const outsideBackend = new Set(inAppMigrations.flatMap((app) => app.columns));

test('the pgTAP lists parse into foreign-key columns', () => {
  // Guards the parser: a silently empty list would make every comparison below vacuous.
  assert.ok(accountFkColumns.length > 20);
  assert.ok(accountFkColumns.includes('public.shanks_reflections.user_id'));
});

test('no column is placed twice', () => {
  assert.equal(new Set(manifestColumns).size, manifestColumns.length);
});

test('the manifest places exactly the columns GOO-827 lists, plus the app-owned migrations', () => {
  const inMigrations = manifestColumns.filter((column) => !outsideBackend.has(column));
  assert.deepEqual([...inMigrations].sort(), [...accountFkColumns].sort(),
    'Add the new column to backend/supabase/manifests/account-deletion-scope.json under the app '
    + 'whose data it holds, then run node scripts/generate-app-contracts.mjs');
});

test('the migration parser finds each column that references auth.users', () => {
  const sql = 'create table if not exists s.t (\n  id int,\n  user_id uuid references auth.users(id)\n);\n';
  assert.deepEqual(authUserFkColumns(sql), ['s.t.user_id']);
  assert.throws(() => authUserFkColumns(
    'alter table s.t add column owner uuid references auth.users(id);'));
});

test('every app-owned migration key is placed under the app whose directory holds it', () => {
  // A new table in app_simplerituals, or another app's schema created outside backend migrations,
  // cascades from auth.users in production; it must fail here until the manifest places it.
  assert.ok(appMigrationDirs.includes('apps/simplerituals/supabase/migrations'));
  for (const app of inAppMigrations) {
    assert.ok(appMigrationDirs.includes(app.schemaInAppMigrations),
      `${app.app}: ${app.schemaInAppMigrations} is not an app migration directory`);
    assert.deepEqual(migrationFkColumns(app.schemaInAppMigrations).sort(), [...app.columns].sort());
  }
  const allAppKeys = appMigrationDirs.flatMap(migrationFkColumns);
  assert.deepEqual(allAppKeys.sort(), [...outsideBackend].sort(),
    'Place the new column in backend/supabase/manifests/account-deletion-scope.json under the app '
    + 'whose migrations create it, with schemaInAppMigrations naming that directory');
});

test('the app-owned schema is not also in the backend migrations', () => {
  // Once a backend migration creates it, pgTAP covers it and schemaInAppMigrations must go.
  for (const column of outsideBackend) {
    assert.ok(!accountFkColumns.includes(column), `${column} is in the backend migrations now`);
  }
});

test('retained columns match the pgTAP exception list', () => {
  assert.deepEqual(scope.retained.map((entry) => entry.column).sort(),
    listedColumns(CASCADE, '_retained').sort());
});

test('every app names what it holds and at least one table', () => {
  assert.ok(scope.apps.length > 0);
  for (const app of scope.apps) {
    assert.ok(app.app.trim(), 'app name');
    assert.ok(app.holds.length > 0, `${app.app} holds nothing`);
    assert.ok(app.columns.length > 0, `${app.app} has no columns`);
  }
});

const WEB = '../../apps/goodparts-web/src/app/(marketing)/';
const PAGES = [
  `${WEB}privacy/page.tsx`,
  `${WEB}consumer-health-privacy/page.tsx`,
  `${WEB}your-data/page.tsx`,
  `${WEB}help/account-and-devices/page.tsx`,
];

test('each public page that describes account deletion names every other app it erases', () => {
  // GoodParts is the pages' own subject, often through an APP_NAME constant; the understatement
  // GOO-849 fixed was leaving the other apps out.
  const others = scope.apps.filter(({ app }) => app !== 'GoodParts');
  assert.equal(others.length, scope.apps.length - 1, 'GoodParts is listed');
  for (const page of PAGES) {
    const source = read(page);
    for (const { app } of others) {
      assert.ok(source.includes(app), `${page} does not name ${app}`);
    }
  }
});

test('each page claims another app only for what was saved to this account', () => {
  // The shipped BecomingOne and Simple Rituals builds keep their data in Firebase, which
  // delete_account never reaches. Overstating the delete is as deceptive as understating it.
  for (const page of PAGES) {
    const source = read(page).replace(/\s+/g, ' ');
    assert.ok(source.includes('saved to this account'), `${page} does not qualify the other apps`);
    assert.ok(source.includes('own storage'), `${page} does not carve out data an app keeps elsewhere`);
    assert.ok(source.includes('privacy@feelingmindful.com'), `${page} does not say how to delete it`);
  }
});
