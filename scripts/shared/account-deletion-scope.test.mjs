import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { APP_REPOS, appUrl, appsRootUrl, skipUnlessApps } from './paths.mjs';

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
 *   app migrations == this manifest    this file: every <app>/supabase/migrations FK in the
 *                                      sibling app checkouts (scripts/shared/paths.mjs)
 *   manifest names == dialog copy      the goodparts app's deleteAccountCopy test
 *   app keys == the app registry       this file: the consent_disclosures app CHECK
 *   per-app assignment == this file    this file: delete_app_data_covers_every_account_table_test
 *                                      (pgTAP) holds it to the schema and delete_app_data (GOO-835)
 *
 * A new app's table therefore fails pgTAP until it is in GOO-827's lists, then fails here until it
 * is placed under an app, and the app test then fails until the dialog names that app.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const scope = JSON.parse(read('../../supabase/manifests/account-deletion-scope.json'));
const COVERAGE = read('../../supabase/tests/claim_covers_every_account_fk_test.sql');
const CASCADE = read('../../supabase/tests/delete_account_cascades_every_account_fk_test.sql');
const PER_APP = read('../../supabase/tests/delete_app_data_covers_every_account_table_test.sql');
const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);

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

// The apps were under apps/ in the monorepo and are sibling checkouts now (paths.mjs). Only the
// ones checked out are scanned, so without them this finds no app-owned migration directory.
/** Every app-owned migration directory: <app>/supabase/migrations under the apps root. */
const appMigrationDirs = APP_REPOS
  .map((app) => `${app}/supabase/migrations`)
  .filter((dir) => existsSync(new URL(dir, appsRootUrl)));

// A file named like one of this repository's migrations is a reference copy of it (the
// shanks-awareness repository keeps such copies), and pgTAP already covers it here.
const BACKEND_MIGRATIONS = new Set(readdirSync(MIGRATIONS));

function migrationFkColumns(dir) {
  const url = new URL(`${dir}/`, appsRootUrl);
  return readdirSync(url).filter((file) => file.endsWith('.sql') && !BACKEND_MIGRATIONS.has(file)).sort()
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
    'Add the new column to supabase/manifests/account-deletion-scope.json under the app '
    + 'whose data it holds, then run node scripts/generate-app-contracts.mjs');
});

test('the migration parser finds each column that references auth.users', () => {
  const sql = 'create table if not exists s.t (\n  id int,\n  user_id uuid references auth.users(id)\n);\n';
  assert.deepEqual(authUserFkColumns(sql), ['s.t.user_id']);
  assert.throws(() => authUserFkColumns(
    'alter table s.t add column owner uuid references auth.users(id);'));
});

test('every app-owned migration key is placed under the app whose directory holds it', () => {
  // An app schema created outside backend migrations cascades from auth.users in production; it
  // must fail here until the manifest places it. None exists today (GOO-848 adopted Simple Rituals').
  for (const app of inAppMigrations) {
    assert.ok(appMigrationDirs.includes(app.schemaInAppMigrations),
      `${app.app}: ${app.schemaInAppMigrations} is not an app migration directory`);
    assert.deepEqual(migrationFkColumns(app.schemaInAppMigrations).sort(), [...app.columns].sort());
  }
  const allAppKeys = appMigrationDirs.flatMap(migrationFkColumns);
  assert.deepEqual(allAppKeys.sort(), [...outsideBackend].sort(),
    'Place the new column in supabase/manifests/account-deletion-scope.json under the app '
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

// An app with no account table (The Roster, goodparts-uxd) is in the manifest because it is in the
// app registry, but delete_account erases nothing of it. The public pages describe what the delete
// erases, so they need not name it.
// Both column lists count: nonFkColumns are app data on the server too.
const erasesSomething = (app) => app.columns.length > 0 || (app.nonFkColumns ?? []).length > 0;

test('every app names what it holds and at least one table, unless it keeps everything on the phone', () => {
  assert.ok(scope.apps.length > 0);
  for (const app of scope.apps) {
    assert.ok(app.app.trim(), 'app name');
    assert.equal(app.holds.length > 0, erasesSomething(app),
      `${app.app}: holds and columns must both be empty or both be listed`);
    if (erasesSomething(app)) continue;
    // Holding nothing is allowed only for an app that keeps its data on the phone, is left out of
    // the GoodParts dialog, and says why.
    assert.equal(app.keepsDataOnDeviceOnly, true, `${app.app} has no columns but is not on-device only`);
    assert.equal(app.inGoodPartsDialog, false, `${app.app} has no columns but the dialog names it`);
    assert.ok(app.keepsDataElsewhere?.trim(), `${app.app} has no columns and does not say where its data is`);
  }
  assert.ok(scope.apps.filter(erasesSomething).length > 1, 'the manifest places account tables');
});

const WEB = appUrl('goodparts-web', 'src/app/(marketing)/').href;
// The public pages live in the goodparts-web repo; without that checkout these tests skip.
const SKIP_WEB = skipUnlessApps('goodparts-web');
const PAGES = [
  `${WEB}privacy/page.tsx`,
  `${WEB}consumer-health-privacy/page.tsx`,
];
// /your-data and the account help article went with the closed site (goodparts-suaz).

test('each public page that describes account deletion names every other app it erases', { skip: SKIP_WEB }, () => {
  // GoodParts is the pages' own subject, often through an APP_NAME constant; the understatement
  // GOO-849 fixed was leaving the other apps out.
  assert.ok(scope.apps.some(({ app }) => app === 'GoodParts'), 'GoodParts is listed');
  const others = scope.apps.filter((app) => app.app !== 'GoodParts' && erasesSomething(app));
  for (const page of PAGES) {
    // JSX wraps long lines, so a name can be split across two.
    const source = read(page).replace(/\s+/g, ' ');
    for (const { app } of others) {
      assert.ok(source.includes(app), `${page} does not name ${app}`);
    }
  }
});

test('each page claims another app only for what was saved to this account', { skip: SKIP_WEB }, () => {
  // The shipped BecomingOne and Simple Rituals builds keep their data in Firebase, which
  // delete_account never reaches. Overstating the delete is as deceptive as understating it.
  for (const page of PAGES) {
    const source = read(page).replace(/\s+/g, ' ');
    assert.ok(source.includes('saved to this account'), `${page} does not qualify the other apps`);
    assert.ok(source.includes('own storage'), `${page} does not carve out data an app keeps elsewhere`);
    assert.ok(source.includes('privacy@feelingmindful.com'), `${page} does not say how to delete it`);
  }
});

test('each page says where an on-device app keeps its data (SAT-135)', { skip: SKIP_WEB }, () => {
  // Shanks never writes reflections or meditation history to the account, so a page that claims
  // the delete or export reaches them overstates what the server holds.
  // An on-device app with no account table is not one the pages name (see erasesSomething).
  const onDevice = scope.apps.filter((app) => app.keepsDataOnDeviceOnly && erasesSomething(app));
  assert.deepEqual(onDevice.map(({ app }) => app), ['BecomingOne', 'Shanks Awareness Training']);
  for (const page of PAGES) {
    const source = read(page).replace(/\s+/g, ' ');
    for (const { app } of onDevice) {
      // The app is named before "keeps" in the same sentence: since BOI-42 the pages name BecomingOne
      // and Shanks together ("BecomingOne and Shanks Awareness Training … keep your reflections …").
      const keepsOnPhone = new RegExp(`${app}[^.]*\\bkeeps? your reflections and meditation history only on your phone`);
      assert.match(source, keepsOnPhone, `${page} does not say ${app} keeps its data on the phone`);
    }
  }
});

test('a withdrawal for every app does not claim to reach an on-device app\'s data (SAT-129)', { skip: SKIP_WEB }, () => {
  // Shanks keeps practice data only on the phone, which no request to us can reach.
  const source = read(`${WEB}consumer-health-privacy/page.tsx`).replace(/\s+/g, ' ');
  assert.ok(!source.includes('applied to all of them, including data an app keeps in its own storage'),
    'the withdrawal paragraph claims a request reaches every app\'s own storage');
  // The whole approved sentence (Nick, SAT-129), so dropping its scope or its instruction fails.
  const approved = 'a request that does not name an app is applied to all of them, including data '
    + 'BecomingOne or Simple Rituals keeps in its own storage. Shanks Awareness Training keeps its '
    + 'practice data only on your phone, where no request to us can reach it; delete it in that '
    + 'app’s Settings, or by deleting the app.';
  assert.ok(source.includes(approved), 'the withdrawal paragraph lost part of the approved Shanks sentence');
});

test('the GoodParts dialog leaves out only apps that keep nothing in the account, each with its reason (GOO-1100)', () => {
  // BecomingOne and Shanks are anonymous-only (BOI-42, SAT-139): no GoodParts account can be theirs.
  // The Roster can share the account but keeps its journal on the phone and saves nothing to it
  // (goodparts-uxd). So the dialog names none of them. delete_account still clears their tables, so
  // they stay here. An app the dialog leaves out must keep its data on the phone; otherwise the
  // dialog understates.
  const unnamed = scope.apps.filter((app) => app.inGoodPartsDialog === false);
  assert.deepEqual(unnamed.map(({ app }) => app), ['BecomingOne', 'Shanks Awareness Training', 'The Roster']);
  for (const app of unnamed) {
    assert.ok(app.keepsDataOnDeviceOnly, `${app.app} is left out of the dialog but keeps data in the account`);
    assert.ok(app.notInGoodPartsDialogBecause?.trim(), `${app.app} has no reason for being left out`);
  }
  for (const app of scope.apps) {
    assert.ok(app.inGoodPartsDialog === undefined || app.inGoodPartsDialog === false,
      `${app.app}: inGoodPartsDialog is only ever false; leave it out to name the app`);
  }
});

// ---- delete_app_data (GOO-835, ADR 021 D2) ----------------------------------------------------

/** The (column, app) pairs of `insert into _assigned values ... );` in the per-app guard. */
export function assignedColumns(sql) {
  const start = sql.indexOf('insert into _assigned values');
  assert.notEqual(start, -1, 'no insert into _assigned');
  const body = sql.slice(start, sql.indexOf(');\n', start) + 1);
  return [...body.matchAll(/\('([a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+)',\s*'([a-z]+)'\)/g)]
    .map(([, column, app]) => ({ column, app }));
}

const assigned = assignedColumns(PER_APP);
const assignedTo = (app) => assigned.filter((row) => row.app === app).map((row) => row.column).sort();

/**
 * The literals of the consent_disclosures app CHECK, the one app registry the schema has, read
 * from the NEWEST migration that defines the constraint, as latestDefinition reads functions: a
 * later migration that adds an app must not leave this test holding the manifest to a stale list.
 */
function registryApps() {
  const pattern = /constraint consent_disclosures_app_check\s+check \(app in \(([^)]*)\)\)/;
  const files = readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort().reverse();
  for (const file of files) {
    const check = readFileSync(new URL(file, MIGRATIONS), 'utf8').match(pattern);
    if (check) return [...check[1].matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
  }
  return assert.fail('consent_disclosures_app_check not found');
}

/** The latest migration that defines `function public.<name>(`, newest file first. */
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

test('the per-app guard parses into assignments', () => {
  assert.ok(assigned.length > 30);
  assert.ok(assigned.some(({ column, app }) => column === 'public.llm_calls.user_id' && app === 'goodparts'));
});

test('every app has a registry key, and the keys are exactly the registry', () => {
  for (const app of scope.apps) assert.match(app.key ?? '', /^[a-z]+$/, `${app.app} has no key`);
  assert.deepEqual(scope.apps.map((app) => app.key).sort(), registryApps().sort());
});

test('each app\'s per-app assignment is its columns plus its non-FK columns', () => {
  for (const app of scope.apps) {
    const expected = app.schemaInAppMigrations ? [] : [...app.columns, ...(app.nonFkColumns ?? [])];
    assert.deepEqual(assignedTo(app.key), expected.sort(),
      `${app.app}: delete_app_data_covers_every_account_table_test.sql's ${app.key} rows differ from `
      + 'the manifest. Assign the column in both.');
  }
});

test('the account and retained columns are what a per-app delete never touches', () => {
  assert.deepEqual(assignedTo('account'),
    [...scope.account.columns, ...scope.account.nonFkColumns].sort());
  assert.deepEqual(assignedTo('retained'), scope.retained.map((entry) => entry.column).sort());
  const apps = new Set([...scope.apps.map((app) => app.key), 'account', 'retained']);
  for (const { column, app } of assigned) assert.ok(apps.has(app), `${column}: unknown app ${app}`);
});

test('an app whose schema is in its own migrations has a delete for each of its columns', () => {
  // An app whose schema only its own migrations create is outside pgTAP, so its function is read
  // from the migration. None exists today.
  for (const app of inAppMigrations) {
    const source = latestDefinition(`delete_app_data_${app.key}`);
    for (const column of app.columns) {
      const [schema, table, name] = column.split('.');
      assert.match(source, new RegExp(`'delete from ${schema}\\.${table} where ${name} = \\$1'`),
        `delete_app_data_${app.key} does not delete ${column}`);
    }
  }
});
