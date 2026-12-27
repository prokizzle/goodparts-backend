import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { appUrl, skipUnlessApps } from './paths.mjs';

/**
 * /privacy must say what purge_expired_rights_records does (GOO-933).
 *
 * The periods are Nick's decision (GOO-933, 2026-10-07) and /privacy publishes them before the
 * purge is ever scheduled. Each is written twice: once in SQL, as the two window functions and
 * the cutoff each table's selection uses, and once in RETAINED_RECORDS on the policy page. This
 * file reads both and fails when they disagree, so a migration that changes a window, or moves a
 * table to the other cutoff, fails here until the policy says the same.
 *
 *   window functions == the periods named   this file
 *   each table's cutoff == its copy line     this file
 *   the rows each rule touches               retention_purge_test.sql (pgTAP)
 */

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
// /privacy lives in the goodparts-web repo (paths.mjs). Without that checkout the copy checks
// skip and only the SQL-side checks run.
const SKIP_WEB = skipUnlessApps('goodparts-web');
const PRIVACY = SKIP_WEB ? '' : readFileSync(appUrl('goodparts-web', 'src/app/(marketing)/privacy/page.tsx'), 'utf8');

const migrationFiles = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

/** The body of the newest migration's `create or replace function public.<name>(`. */
export function latestDefinition(name) {
  let found = null;
  for (const file of migrationFiles) {
    const sql = readFileSync(new URL(file, MIGRATIONS), 'utf8');
    const start = sql.lastIndexOf(`create or replace function public.${name}(`);
    if (start === -1) continue;
    const open = sql.indexOf('$$', start);
    const close = sql.indexOf('$$', open + 2);
    found = { file, body: sql.slice(open + 2, close) };
  }
  assert.ok(found, `no migration defines public.${name}`);
  return found;
}

/** '24 months' -> '24 months'; '5 years' -> '5 years'. The interval literal a window returns. */
export function windowInterval(name) {
  const { body } = latestDefinition(name);
  const match = body.match(/select interval '(\d+ (?:months|years))'/);
  assert.ok(match, `public.${name} does not return a plain interval literal`);
  return match[1];
}

const RETAINED = SKIP_WEB ? [] : (() => {
  const start = PRIVACY.indexOf('const RETAINED_RECORDS');
  assert.notEqual(start, -1, '/privacy has no RETAINED_RECORDS');
  const block = PRIVACY.slice(start, PRIVACY.indexOf('];', start));
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
})();

const line = (subject) => {
  const found = RETAINED.find((item) => item.startsWith(subject));
  assert.ok(found, `RETAINED_RECORDS has no line starting "${subject}"`);
  return found;
};

const IDENT = windowInterval('retention_identifier_window');
const PROOF = windowInterval('retention_proof_window');
const PURGE = latestDefinition('purge_expired_rights_records').body;

test('the windows are the approved periods', () => {
  assert.equal(IDENT, '24 months');
  assert.equal(PROOF, '5 years');
});

test('/privacy publishes the records kept after deletion and renders them', { skip: SKIP_WEB }, () => {
  assert.equal(RETAINED.length, 5);
  assert.match(PRIVACY, /<Bullets items=\{RETAINED_RECORDS\} \/>/);
});

test('requests: identifiers go at the identifier window, the row at the proof window, both from closure', { skip: SKIP_WEB }, () => {
  const copy = line('Privacy requests');
  assert.ok(copy.includes(`${IDENT} after the request is closed`), copy);
  assert.ok(copy.includes(`until ${PROOF} after it was closed`), copy);
  assert.ok(copy.includes('remove the account reference, our notes and our email correspondence'), copy);
  const closedAt = 'greatest(r.responded_at, r.appeal_decided_at)';
  assert.ok(PURGE.includes(`${closedAt} < v_ident_cutoff`), 'de-identify uses the identifier cutoff');
  assert.ok(PURGE.includes(`${closedAt} < v_proof_cutoff`), 'delete uses the proof cutoff');
  assert.match(PURGE, /set account_uid = null,\s+note = null,\s+handled_by = null/);
});

test('consents and withdrawals: the proof window after the account is deleted', { skip: SKIP_WEB }, () => {
  const copy = line('The consents you gave');
  assert.ok(copy.includes(`${PROOF} after your account is deleted`), copy);
  assert.ok(PURGE.includes('h.account_deleted_at < v_proof_cutoff'), 'withdrawal history');
  assert.ok(PURGE.includes('c.account_deleted_at < v_proof_cutoff'), 'consents');
});

test('deletion records: the proof window after the account is deleted, kept while a provider owes', { skip: SKIP_WEB }, () => {
  const copy = line('Records of what we deleted and where');
  assert.ok(copy.includes(`${PROOF} after your account is deleted`), copy);
  assert.ok(copy.includes('we keep the record until it does'), copy);
  assert.match(PURGE, /coalesce\(d\.account_deleted_at,[\s\S]*?then d\.recorded_at end\) < v_proof_cutoff/);
  assert.match(PURGE, /v_register := array\([\s\S]*?and \(d\.erased_at is not null or d\.settled_as is not null\)/);
});

test('security notice acknowledgements: the proof window after the account is deleted', { skip: SKIP_WEB }, () => {
  const copy = line('Your acknowledgement of a security notice');
  assert.ok(copy.includes(`${PROOF} after your account is deleted`), copy);
  assert.ok(PURGE.includes('a.account_deleted_at < v_proof_cutoff'), 'security_notice_acks');
});

test('sweep logs: rows naming an account at the identifier window, counts at the proof window', { skip: SKIP_WEB }, () => {
  const copy = line('Logs of our automatic deletion');
  assert.ok(copy.includes(`entries that name an account, ${IDENT}`), copy);
  assert.ok(copy.includes(`totals that name no account, ${PROOF}`), copy);
  assert.match(PURGE, /from public\.account_retention_sweep_accounts a[\s\S]*?where s\.started_at < v_ident_cutoff/);
  assert.match(PURGE, /from public\.account_retention_sweep_runs s\s+where s\.started_at < v_proof_cutoff/);
});

test('no migration schedules the purge: that waits for this copy to be live', () => {
  for (const file of migrationFiles) {
    const sql = readFileSync(new URL(file, MIGRATIONS), 'utf8');
    assert.doesNotMatch(sql, /cron\.schedule\([^)]*purge_expired_rights_records/s, file);
  }
});
