import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  diffVersions,
  isInSync,
  remoteVersions,
  repoVersions,
  versionOf,
} from './check-migration-drift.mjs';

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

test('remoteVersions counts only rows the database reports as applied', () => {
  const payload = {
    migrations: [
      { local: '20260731000001', remote: '20260731000001' },
      { local: '20260804000001', remote: '' }, // local only — pending
      { local: '', remote: '20260805000003' }, // remote only — applied by hand
    ],
  };
  assert.deepEqual(remoteVersions(payload), ['20260731000001', '20260805000003']);
});

test('remoteVersions treats a missing migrations key as empty', () => {
  // The CALLER decides that an absent list is unverifiable; this helper stays total.
  assert.deepEqual(remoteVersions({}), []);
  assert.deepEqual(remoteVersions(null), []);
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
