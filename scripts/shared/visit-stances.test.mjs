import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newestCheckValues, newestFunctionBody, quoted, readMigrations } from './sql-definitions.mjs';
import { appUrl, skipUnlessApps } from './paths.mjs';

// A part Visit's stance is checked twice in SQL (the part_visits column CHECK and create_visit's
// own check, GOO-607) and offered by the app from PART_STANCES (GOO-609). SQL cannot read the app,
// so the five words are restated. This fails if they drift: a word the app offers but the
// database refuses would fail every save as invalid_visit_stance, which the app treats as
// terminal, and a word the database accepts but the app never offers could not be picked.

const migrations = readMigrations(new URL('../../supabase/migrations/', import.meta.url));

function createVisitStances() {
  // GOO-1121 11b-3: create_visit's body is create_visit_sealed; the twin only delegates to it.
  const check = /p_stance\s+not\s+in\s*\(([^)]*)\)/i.exec(newestFunctionBody(migrations, 'create_visit_sealed'));
  assert.ok(check, 'create_visit_sealed no longer checks p_stance against a list');
  return quoted(check[1]);
}

// The column CHECK as created, or as a later migration re-adds it with `alter table`.
function tableCheckStances() {
  return newestCheckValues(migrations, 'part_visits', 'stance');
}

function appStances() {
  const source = readFileSync(appUrl('goodparts', 'src/data/partStances.ts'), 'utf8');
  const match = /export const PART_STANCES = \[([^\]]*)\] as const/.exec(source);
  assert.ok(match, 'no PART_STANCES list found in partStances.ts');
  return quoted(match[1]);
}

test('create_visit accepts exactly the stances the part_visits CHECK allows', () => {
  assert.deepEqual(createVisitStances(), tableCheckStances());
});

test('the app offers exactly the stances create_visit accepts', { skip: skipUnlessApps('goodparts') }, () => {
  const stances = appStances();
  assert.equal(stances.length, 5);
  assert.deepEqual(stances, createVisitStances());
});
