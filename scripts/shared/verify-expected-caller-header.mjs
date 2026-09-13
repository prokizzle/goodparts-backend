#!/usr/bin/env node
/**
 * REST-level check that the expected-caller guard (GOO-557) actually works on a deployed project.
 *
 * pgTAP proves assert_expected_caller() behaves correctly when `request.headers` is set inside
 * Postgres. It cannot prove that the project's API gateway forwards `x-goodparts-expected-uid`
 * to PostgREST at all — and because a MISSING header is deliberately a no-op, a gateway that
 * stripped it would silently put every client back on the cross-account race while every test
 * stayed green. This script sends the header over HTTP, the way the app does.
 *
 * It calls claim_anonymous_data with the nil uuid as the claim token, because that call changes
 * nothing whether or not the guard is live: no claim has that token, so a call that reaches the
 * function just raises claim_not_found. That matters for a verification script: if the guard is
 * NOT live, the check must fail without having mutated the account it ran as, so it can simply be
 * run again once the problem is fixed. It expects:
 *   mismatched header -> HTTP 403, message `session_mismatch`   (the guard fired)
 *   matching header   -> message `claim_not_found`             (the call reached the function)
 * It stops before the matching call if the mismatched one was not rejected.
 *
 * Usage:
 *   SUPABASE_URL=https://<ref>.supabase.co \
 *   SUPABASE_ANON_KEY=<anon key> \
 *   USER_ACCESS_TOKEN=<JWT for a test user> \
 *   node scripts/verify-expected-caller-header.mjs
 *
 * Exit codes: 0 the guard is live; 1 it is not (or the check could not run) — an unverifiable
 * result must never read as a verified one.
 */

const url = process.env.SUPABASE_URL;
const anonKey = process.env.SUPABASE_ANON_KEY;
const token = process.env.USER_ACCESS_TOKEN;

if (!url || !anonKey || !token) {
  console.error('Set SUPABASE_URL, SUPABASE_ANON_KEY and USER_ACCESS_TOKEN.');
  process.exit(1);
}

/** The uid inside the JWT, so the matching call names the account the token really is. */
function subjectOf(jwt) {
  const payload = jwt.split('.')[1];
  if (!payload) throw new Error('USER_ACCESS_TOKEN is not a JWT');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).sub;
}

/** No claim has this token, so claim_anonymous_data cannot move anything with it. */
const NIL_TOKEN = '00000000-0000-0000-0000-000000000000';

async function callClaim(expectedUid) {
  const res = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/claim_anonymous_data`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-goodparts-expected-uid': expectedUid,
    },
    body: JSON.stringify({ p_token: NIL_TOKEN }),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const uid = subjectOf(token);
// A uid no real account has, so a mismatch is guaranteed whoever the token belongs to.
const stranger = '00000000-0000-0000-0000-0000000fa11e';

const mismatch = await callClaim(stranger);
console.log(`mismatched header -> ${mismatch.status} ${JSON.stringify(mismatch.body)}`);
const guardFires = mismatch.status === 403 && mismatch.body?.message === 'session_mismatch';
if (!guardFires) {
  // Stop here rather than make the second call: there is nothing more to learn, and a
  // verification that fails should leave the account exactly as it found it.
  console.error(
    'FAIL: a mismatched x-goodparts-expected-uid was not rejected. Either the migration is not ' +
      'deployed, or the gateway is not forwarding the header — in which case the guard is a no-op.',
  );
  process.exit(1);
}

const match = await callClaim(uid);
console.log(`matching header   -> ${match.status} ${JSON.stringify(match.body)}`);
// claim_not_found is success here: it proves the matching call passed the guard and ran the
// function's own lookup, which found no claim for the nil token.
if (match.body?.message !== 'claim_not_found') {
  console.error('FAIL: a matching header did not reach the function; the guard would block legitimate calls.');
  process.exit(1);
}
console.log('OK: the expected-caller guard is live on this project.');
