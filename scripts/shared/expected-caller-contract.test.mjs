import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appUrl, skipUnlessApps } from './paths.mjs';

/**
 * The expected-caller contract is written down in three places, and all three have to agree or
 * the protection silently stops working rather than failing:
 *
 *   * the app states the account it means to act for in a request header
 *     (`src/supabase/expectedCaller.ts` in the goodparts app repo),
 *   * `assert_expected_caller()` refuses a mismatching RPC with `session_mismatch`
 *     (`20260913000001_rpcs_reject_unexpected_caller.sql`, GOO-557),
 *   * the transcribe edge function refuses a mismatching request the same way
 *     (`supabase/functions/transcribe/handler.ts`, GOO-678).
 *
 * The edge function cannot import from the app, and the SQL cannot import anything at all, so the
 * header name and the error code are duplicated by necessity. A one-sided rename would leave the
 * server reading a header nobody sends: no error, no test failure, and audio could again be sent
 * under another account's session — which is the whole thing GOO-678 closed. So compare the
 * literals directly, from source.
 */

const APP = appUrl('goodparts', 'src/supabase/expectedCaller.ts');
// The app is a sibling checkout (see paths.mjs); without it the comparisons skip.
const SKIP_APP = skipUnlessApps('goodparts');
const EDGE = new URL('../../supabase/functions/transcribe/handler.ts', import.meta.url);
const SQL = new URL(
  '../../supabase/migrations/20260913000001_rpcs_reject_unexpected_caller.sql',
  import.meta.url,
);

/** The single-quoted value of `export const <name> = '...'`. */
function constant(source, name) {
  const match = source.match(new RegExp(`export const ${name} = '([^']+)'`));
  assert.ok(match, `${name} is not an exported single-quoted constant`);
  return match[1];
}

const app = SKIP_APP ? '' : readFileSync(APP, 'utf8');
const edge = readFileSync(EDGE, 'utf8');
const sql = readFileSync(SQL, 'utf8');

test('the app and the transcribe function name the same header', { skip: SKIP_APP }, () => {
  assert.equal(constant(edge, 'EXPECTED_CALLER_HEADER'), constant(app, 'EXPECTED_CALLER_HEADER'));
});

test('the app and the transcribe function name the same refusal code', { skip: SKIP_APP }, () => {
  assert.equal(constant(edge, 'SESSION_MISMATCH'), constant(app, 'SESSION_MISMATCH'));
});

test('assert_expected_caller reads that header and raises that code', { skip: SKIP_APP }, () => {
  const header = constant(app, 'EXPECTED_CALLER_HEADER');
  const code = constant(app, 'SESSION_MISMATCH');
  // PostgREST lower-cases header names, and the SQL reads it out of request.headers as JSON.
  assert.ok(
    sql.includes(`'${header}'`),
    `the migration does not read the header ${header}; a rename left the RPC path unguarded`,
  );
  assert.ok(
    sql.includes(`raise exception '${code}'`),
    `the migration does not raise ${code}; the client's isSessionMismatch would stop matching`,
  );
});
