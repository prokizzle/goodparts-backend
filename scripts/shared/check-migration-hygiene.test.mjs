import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findDuplicateVersions,
  findMalformed,
  findOutOfOrder,
  findUntracked,
  parseBackfilledVersions,
  parseVersion,
} from './check-migration-hygiene.mjs';

// The four real filenames from the GOO-347 drift, so the cases below are the ones that
// actually happened rather than invented ones.
const TIP = '20260731000001_insight_entries.sql';
const BEHIND_TIP = '20260729140001_idempotent_replay_re_admit_failed.sql';
const ALSO_BEHIND = '20260730000001_cache_entity_embeddings.sql';
const AHEAD = '20260804000001_revoke_client_update_on_parts.sql';

test('parseVersion reads the 14-digit prefix', () => {
  assert.equal(parseVersion(TIP), '20260731000001');
});

test('parseVersion rejects a name that merely contains a timestamp', () => {
  // This sorts by its full string, so it would order nowhere near where its author
  // expected — which is exactly the kind of surprise the anchoring exists to stop.
  assert.equal(parseVersion('copy_of_20260101000000_x.sql'), null);
});

test('parseVersion rejects short, long, and non-numeric prefixes', () => {
  assert.equal(parseVersion('2026073100_short.sql'), null);
  assert.equal(parseVersion('202607310000011_long.sql'), null);
  assert.equal(parseVersion('2026073100000x_bad.sql'), null);
});

test('parseVersion rejects a version with no name', () => {
  assert.equal(parseVersion('20260731000001.sql'), null);
  assert.equal(parseVersion('20260731000001_.sql'), null);
});

test('findMalformed reports every bad name at once', () => {
  const bad = findMalformed([TIP, 'notes.sql', '123_x.sql']);
  assert.deepEqual(bad, ['notes.sql', '123_x.sql']);
});

test('findMalformed passes a clean set', () => {
  assert.deepEqual(findMalformed([TIP, AHEAD]), []);
});

test('findDuplicateVersions catches two files claiming one version', () => {
  const dupes = findDuplicateVersions([
    '20260731000001_insight_entries.sql',
    '20260731000001_insight_entries_v2.sql',
    AHEAD,
  ]);
  assert.equal(dupes.length, 1);
  assert.equal(dupes[0].version, '20260731000001');
  assert.deepEqual(dupes[0].files, [
    '20260731000001_insight_entries.sql',
    '20260731000001_insight_entries_v2.sql',
  ]);
});

test('findDuplicateVersions ignores files it cannot parse', () => {
  // Two unparseable names are the malformed check's problem, not a version collision.
  assert.deepEqual(findDuplicateVersions(['notes.sql', 'other.sql']), []);
});

test('findOutOfOrder flags a migration added before the base tip', () => {
  // The exact GOO-347 case: both of these predate the remote tip, so `db push`
  // refused and applied NOTHING — including the two later ones that were fine.
  const out = findOutOfOrder([TIP], [BEHIND_TIP, ALSO_BEHIND]);
  assert.deepEqual(
    out.map((m) => m.name),
    [BEHIND_TIP, ALSO_BEHIND],
  );
  assert.equal(out[0].tip, '20260731000001');
});

test('findOutOfOrder allows a migration added after the base tip', () => {
  assert.deepEqual(findOutOfOrder([TIP], [AHEAD]), []);
});

test('findOutOfOrder treats a tie with the base tip as out of order', () => {
  // The database cannot hold two rows for one version, so a tie is not "in order".
  const out = findOutOfOrder([TIP], ['20260731000001_something_else.sql']);
  assert.equal(out.length, 1);
});

test('findOutOfOrder passes when the base has no migrations', () => {
  // The first migration in a repo has nothing to be out of order with.
  assert.deepEqual(findOutOfOrder([], [TIP]), []);
});

test('findOutOfOrder compares against the NEWEST base migration, not the last listed', () => {
  // Directory order is not version order, so the tip has to be derived by sorting.
  assert.deepEqual(findOutOfOrder([AHEAD, TIP], [BEHIND_TIP]).length, 1);
  assert.deepEqual(findOutOfOrder([AHEAD, TIP], ['20260805000001_x.sql']), []);
});

test('findOutOfOrder ignores base files it cannot parse', () => {
  // A stray file must not become the tip and reject every legitimate migration.
  assert.deepEqual(findOutOfOrder(['README.sql', TIP], [AHEAD]), []);
});

test('findUntracked reports a migration git does not know about', () => {
  // The live case at the time this was written: 20260805000003_search_entries was
  // applied to production and its file was never committed.
  const untracked = findUntracked([TIP, '20260805000003_search_entries.sql'], [TIP]);
  assert.deepEqual(untracked, ['20260805000003_search_entries.sql']);
});

test('findUntracked passes when every file is tracked', () => {
  assert.deepEqual(findUntracked([TIP, AHEAD], [AHEAD, TIP]), []);
});

test('findUntracked does not care that git tracks a file no longer on disk', () => {
  // A deleted-but-still-tracked migration is a different problem (and migrations are
  // append-only by decision 006). This check is about the disk-ahead direction only.
  assert.deepEqual(findUntracked([TIP], [TIP, AHEAD]), []);
});

// --- the backfill escape ------------------------------------------------------------
// A migration production already applied is not pending, so `db push` will not refuse
// it — but this script has no production access and cannot tell. The escape is an
// explicit assertion rather than a silent exemption, because the alternative fix
// (renaming) is the one thing that must not happen: a rename makes an applied
// migration look pending and the next push re-runs it.

test('parseBackfilledVersions reads bare versions and ignores comments', () => {
  const text = [
    '# a comment',
    '',
    '20260805000003',
    '20260101000000  # trailing comment',
    '   ',
  ].join('\n');
  assert.deepEqual([...parseBackfilledVersions(text)].sort(), ['20260101000000', '20260805000003']);
});

test('parseBackfilledVersions ignores anything that is not a bare version', () => {
  // Ignored rather than guessed at: a filename or a partial version must not silently
  // exempt something adjacent to what its author meant.
  const text = ['20260805000003_search_entries.sql', '2026080500000', 'nonsense', '#20260101000000'].join('\n');
  assert.deepEqual([...parseBackfilledVersions(text)], []);
});

test('parseBackfilledVersions on an empty file asserts nothing', () => {
  assert.equal(parseBackfilledVersions('').size, 0);
});

test('findOutOfOrder skips a version asserted as already applied', () => {
  // The live case: search_entries was applied to production on 2026-08-05 and committed
  // after claim_anonymous_data (20260806000001) had already merged.
  const backfilled = new Set(['20260805000003']);
  assert.deepEqual(
    findOutOfOrder(['20260806000001_claim_anonymous_data.sql'], ['20260805000003_search_entries.sql'], backfilled),
    [],
  );
});

test('findOutOfOrder still flags an unasserted migration alongside an asserted one', () => {
  // The assertion is per-version and must not become a blanket amnesty.
  const backfilled = new Set(['20260805000003']);
  const out = findOutOfOrder(
    ['20260806000001_x.sql'],
    ['20260805000003_search_entries.sql', '20260805000004_other.sql'],
    backfilled,
  );
  assert.deepEqual(out.map((m) => m.name), ['20260805000004_other.sql']);
});

test('findOutOfOrder defaults to asserting nothing', () => {
  // Callers that pass no set get the strict behaviour, not an accidental bypass.
  assert.equal(findOutOfOrder(['20260806000001_x.sql'], ['20260805000003_y.sql']).length, 1);
});
