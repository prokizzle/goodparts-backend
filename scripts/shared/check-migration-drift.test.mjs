import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  APPLIED_VERSIONS_QUERY,
  diffVersions,
  fetchRemoteVersions,
  isInSync,
  remoteVersions,
  repoVersions,
  runDriftCheck,
  versionOf,
} from './check-migration-drift.mjs';

const REF = 'leedktubqleobkmejral';
const TOKEN = 'sbp_SECRET_TOKEN_never_printed';
const READ_ONLY_URL = `https://api.supabase.com/v1/projects/${REF}/database/query/read-only`;

/** A fetch that records every call and answers with `body` and `status`. */
function fakeFetch(body, status = 200) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  return { calls, impl };
}

/** Collects what the check would print, so a test can assert on it and on the token's absence. */
function sink() {
  const out = [];
  const err = [];
  return { out, err, log: (line) => out.push(line), error: (line) => err.push(line) };
}

// The GOO-347 drift as it actually stood: production's tip was 20260731000001 and the
// repo had four migrations past or behind it that never landed.
const REPO_AT_DRIFT = [
  '20260729000001_submit_entry_idempotent_key.sql',
  '20260729140001_idempotent_replay_re_admit_failed.sql',
  '20260730000001_cache_entity_embeddings.sql',
  '20260731000001_insight_entries.sql',
  '20260804000001_revoke_client_update_on_parts.sql',
  '20260805000001_revoke_client_insert_on_parts_persons.sql',
];
const REMOTE_AT_DRIFT = ['20260729000001', '20260731000001'];

test('versionOf reads the prefix and rejects anything else', () => {
  assert.equal(versionOf('20260731000001_insight_entries.sql'), '20260731000001');
  assert.equal(versionOf('insight_entries.sql'), null);
  assert.equal(versionOf('2026073100_short.sql'), null);
});

test('repoVersions ignores non-SQL files in the migrations directory', () => {
  // A stray README or .DS_Store must not read as a migration production is missing.
  const versions = repoVersions(['20260731000001_x.sql', 'README.md', '.DS_Store']);
  assert.deepEqual(versions, ['20260731000001']);
});

test('repoVersions deduplicates and sorts', () => {
  // Two files on one version is check-migration-hygiene's failure to report; this must
  // not ALSO fail for it, or one mistake produces two unrelated-looking red checks.
  const versions = repoVersions([
    '20260804000001_b.sql',
    '20260731000001_a.sql',
    '20260731000001_a_again.sql',
  ]);
  assert.deepEqual(versions, ['20260731000001', '20260804000001']);
});

test('remoteVersions reads schema_migrations rows, sorted and deduplicated', () => {
  // Shaped like the read-only endpoint's answer to APPLIED_VERSIONS_QUERY.
  const rows = [{ version: '20260805000003' }, { version: '20260731000001' }, { version: '20260731000001' }];
  assert.deepEqual(remoteVersions(rows), ['20260731000001', '20260805000003']);
});

test('remoteVersions refuses rows it cannot read rather than dropping them', () => {
  // A dropped row would read as "production lacks this migration" or hide one it has.
  // Either way the result is unverified, so it must throw, not shrink.
  assert.throws(() => remoteVersions([{ version: '20260731000001' }, { name: 'x' }]), /unexpected row/);
  assert.throws(() => remoteVersions([{ version: 20260731000001 }]), /unexpected row/);
  assert.throws(() => remoteVersions([{ version: '2026' }]), /unexpected row/);
  assert.throws(() => remoteVersions({ migrations: [] }), /not a list/);
  assert.throws(() => remoteVersions(null), /not a list/);
});

test('remoteVersions accepts an empty table as an empty list', () => {
  // Empty is a real answer; diffVersions then reports every repo migration as missing.
  assert.deepEqual(remoteVersions([]), []);
});

test('APPLIED_VERSIONS_QUERY reads schema_migrations and nothing else', () => {
  assert.match(APPLIED_VERSIONS_QUERY, /^select version from supabase_migrations\.schema_migrations\b/i);
  assert.doesNotMatch(APPLIED_VERSIONS_QUERY, /\b(insert|update|delete|create|drop|alter|grant|truncate)\b/i);
});

test('fetchRemoteVersions calls only the read-only query endpoint, once', async () => {
  const { calls, impl } = fakeFetch([{ version: '20260731000001' }]);
  const versions = await fetchRemoteVersions(REF, TOKEN, impl);
  assert.deepEqual(versions, ['20260731000001']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, READ_ONLY_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { query: APPLIED_VERSIONS_QUERY });
});

test('fetchRemoteVersions failure reports the status but never the token', async () => {
  const { impl } = fakeFetch('{"message":"Forbidden resource"}', 403);
  await assert.rejects(fetchRemoteVersions(REF, TOKEN, impl), (error) => {
    assert.match(error.message, /HTTP 403/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
});

test('the script has no write path: no CLI, no other endpoint, no other method', () => {
  // GOO-923: `supabase migration list` creates a temporary login role through the
  // Management API, which is a write. The read-only token refused it, which is right.
  // Nothing in this script may spawn the CLI or reach any endpoint but read-only query.
  const source = readFileSync(new URL('./check-migration-drift.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /child_process|execFile|execSync|spawn(Sync)?\(/);
  assert.doesNotMatch(source, /https?:\/\//, 'every URL comes from the shared read-only helper');
  assert.doesNotMatch(source, /method:/, 'the shared read-only helper is the only caller of fetch');
  assert.match(source, /import \{ readOnlyQuery \} from '\.\/check-grant-drift\.mjs'/);
  const helper = readFileSync(new URL('./check-grant-drift.mjs', import.meta.url), 'utf8');
  const urls = [...helper.matchAll(/fetchImpl\(`([^`]*)`/g)].map((m) => m[1]);
  assert.deepEqual(urls, ['${API}/${ref}/database/query/read-only']);
});

test('runDriftCheck passes when production and the repo agree', async () => {
  const { impl } = fakeFetch([{ version: '20260101000000' }, { version: '20260102000000' }]);
  const io = sink();
  const code = await runDriftCheck({
    ref: REF,
    token: TOKEN,
    filenames: ['20260101000000_a.sql', '20260102000000_b.sql'],
    fetchImpl: impl,
    ...io,
  });
  assert.equal(code, 0);
  assert.deepEqual(io.out, ['Repo and production agree — 2 migration(s) applied.']);
  assert.ok(![...io.out, ...io.err].join('\n').includes(TOKEN));
});

test('runDriftCheck reports local-only as pending and remote-only as drift, and fails', async () => {
  const { impl } = fakeFetch([{ version: '20260102000000' }, { version: '20260103000000' }]);
  const io = sink();
  const code = await runDriftCheck({
    ref: REF,
    token: TOKEN,
    filenames: ['20260101000000_a.sql', '20260102000000_b.sql'],
    fetchImpl: impl,
    ...io,
  });
  assert.equal(code, 1);
  const text = io.err.join('\n');
  assert.match(text, /Production is MISSING 1 migration\(s\) the repo has:\n {2}- 20260101000000/);
  assert.match(text, /Production HAS 1 migration\(s\) no file in this repo defines:\n {2}- 20260103000000/);
  assert.ok(!text.includes(TOKEN));
});

test('runDriftCheck fails without a token or a ref, before any request', async () => {
  const never = async () => assert.fail('must not fetch');
  for (const [ref, token] of [[REF, ''], ['', TOKEN], [undefined, TOKEN]]) {
    const io = sink();
    const code = await runDriftCheck({ ref, token, filenames: [], fetchImpl: never, ...io });
    assert.equal(code, 1);
    assert.match(io.err.join('\n'), /NOT verified/);
  }
});

test('runDriftCheck fails when production cannot be read, and never prints the token', async () => {
  const { impl } = fakeFetch('{"message":"Unauthorized"}', 401);
  const io = sink();
  const code = await runDriftCheck({ ref: REF, token: TOKEN, filenames: ['20260101000000_a.sql'], fetchImpl: impl, ...io });
  assert.equal(code, 1);
  const text = io.err.join('\n');
  assert.match(text, /Could not read applied migrations — the schema was NOT verified\./);
  assert.match(text, /HTTP 401/);
  assert.ok(![...io.out, ...io.err].join('\n').includes(TOKEN));
});

test('runDriftCheck fails when the migrations directory could not be read', async () => {
  const io = sink();
  const code = await runDriftCheck({
    ref: REF,
    token: TOKEN,
    filenames: new Error('ENOENT'),
    fetchImpl: async () => assert.fail('must not fetch'),
    ...io,
  });
  assert.equal(code, 1);
  assert.match(io.err.join('\n'), /Could not read supabase\/migrations — the schema was NOT verified\./);
});

test('diffVersions reproduces the GOO-347 drift', () => {
  const diff = diffVersions(repoVersions(REPO_AT_DRIFT), REMOTE_AT_DRIFT);
  assert.deepEqual(diff.missingFromDatabase, [
    '20260729140001',
    '20260730000001',
    '20260804000001',
    '20260805000001',
  ]);
  assert.deepEqual(diff.missingFromRepo, []);
  assert.equal(isInSync(diff), false);
});

test('diffVersions catches production being AHEAD of the repo', () => {
  // The live case when this was written: 20260805000003_search_entries was applied to
  // production and its file was never committed. The deploy gate prints this as a note
  // and passes; on master it is a defect.
  const diff = diffVersions(['20260806000001'], ['20260805000003', '20260806000001']);
  assert.deepEqual(diff.missingFromRepo, ['20260805000003']);
  assert.deepEqual(diff.missingFromDatabase, []);
  assert.equal(isInSync(diff), false);
});

test('diffVersions reports both directions at once', () => {
  const diff = diffVersions(['20260101000000', '20260102000000'], ['20260102000000', '20260103000000']);
  assert.deepEqual(diff.missingFromDatabase, ['20260101000000']);
  assert.deepEqual(diff.missingFromRepo, ['20260103000000']);
});

test('isInSync is true only when both directions are empty', () => {
  assert.equal(isInSync(diffVersions(['20260101000000'], ['20260101000000'])), true);
  assert.equal(isInSync(diffVersions([], [])), true);
});

test('an empty repo and a populated database is drift, not a fresh start', () => {
  // Reading "no local migrations" as "nothing to compare" would make the check pass on
  // a checkout where the directory failed to read — silence must not look like success.
  assert.equal(isInSync(diffVersions([], ['20260101000000'])), false);
});
