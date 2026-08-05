import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractJson,
  hasMigrationList,
  pendingMigrations,
  unknownMigrations,
} from './check-migrations-applied.mjs';

// Shaped exactly like `supabase migration list --linked` output (CLI 2.111.0):
// progress lines on stdout before a single-line JSON payload.
const REAL_OUTPUT = [
  'Initialising login role...',
  'Connecting to remote database...',
  JSON.stringify({
    migrations: [
      { local: '20260621000001', remote: '20260621000001', time: '2026-06-21 00:00:01' },
      { local: '20260730000001', remote: '20260730000001', time: '2026-07-30 00:00:01' },
    ],
    message: 'Migrations listed',
  }),
].join('\n');

test('extractJson finds the payload after the CLI progress lines', () => {
  const payload = extractJson(REAL_OUTPUT);
  assert.equal(payload.message, 'Migrations listed');
  assert.equal(payload.migrations.length, 2);
});

test('extractJson returns null when there is no JSON at all', () => {
  assert.equal(extractJson('Connecting to remote database...\nfailed\n'), null);
});

test('extractJson skips a non-JSON line that merely starts with a brace', () => {
  const payload = extractJson(`{not json\n${JSON.stringify({ migrations: [], message: 'ok' })}`);
  assert.equal(payload.message, 'ok');
});

test('extractJson tolerates empty output', () => {
  assert.equal(extractJson(''), null);
});

test('pendingMigrations is empty when every local migration is applied', () => {
  assert.deepEqual(pendingMigrations(extractJson(REAL_OUTPUT)), []);
});

test('pendingMigrations reports a local migration the database has not applied', () => {
  // The GOO-343/344 shape: the migration exists in the checkout, not in the DB.
  const payload = {
    migrations: [
      { local: '20260729000001', remote: '20260729000001', time: '' },
      { local: '20260730000001', remote: '', time: '' },
    ],
  };
  assert.deepEqual(pendingMigrations(payload), ['20260730000001']);
});

test('pendingMigrations treats a missing remote key as unapplied', () => {
  const payload = { migrations: [{ local: '20260730000001', time: '' }] };
  assert.deepEqual(pendingMigrations(payload), ['20260730000001']);
});

test('pendingMigrations ignores rows that exist only remotely', () => {
  const payload = { migrations: [{ local: '', remote: '20260101000001', time: '' }] };
  assert.deepEqual(pendingMigrations(payload), []);
});

test('pendingMigrations tolerates a payload with no migrations key', () => {
  assert.deepEqual(pendingMigrations({}), []);
  assert.deepEqual(pendingMigrations(null), []);
});

test('unknownMigrations reports a remote migration absent from the checkout', () => {
  const payload = {
    migrations: [
      { local: '20260729000001', remote: '20260729000001', time: '' },
      { local: '', remote: '20260805000009', time: '' },
    ],
  };
  assert.deepEqual(unknownMigrations(payload), ['20260805000009']);
});

test('unknownMigrations is empty when the checkout matches the database', () => {
  assert.deepEqual(unknownMigrations(extractJson(REAL_OUTPUT)), []);
});

test('hasMigrationList accepts a real payload', () => {
  assert.equal(hasMigrationList(extractJson(REAL_OUTPUT)), true);
});

test('hasMigrationList accepts an explicitly empty list', () => {
  // A repo with no migrations really is in sync — that is not the same as a
  // response we could not read.
  assert.equal(hasMigrationList({ migrations: [] }), true);
});

test('hasMigrationList rejects valid JSON carrying no migration list', () => {
  // Without this the script would read "no key" as "zero pending" and wave the
  // deploy through having verified nothing at all.
  assert.equal(hasMigrationList({ message: 'Migrations listed' }), false);
});

test('hasMigrationList rejects a non-array migrations value', () => {
  assert.equal(hasMigrationList({ migrations: 'none' }), false);
});

test('hasMigrationList rejects null and undefined', () => {
  assert.equal(hasMigrationList(null), false);
  assert.equal(hasMigrationList(undefined), false);
});
