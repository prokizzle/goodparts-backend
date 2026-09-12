import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CONFIG_URL = new URL('../supabase/config.toml', import.meta.url);

/**
 * The byte cap `20260724000002_entry_audio_bucket.sql` gives the `entry-audio` bucket:
 * 60 MiB, annotated "(~30 min @ 16 kHz mono 16-bit is ~57 MB)".
 *
 * config.toml cannot spell that exactly. Supabase Branching rejects `MiB` — the suffix that
 * started this — so the committed value has to be a decimal one at least as large. `63MB` is
 * the smallest such spelling.
 */
const MIGRATION_BYTE_CAP = 60 * 1024 * 1024; // 62,914,560

/** Decimal multipliers, matching the units the storage API's own hint names: 20GB / 20MB / 30KB / 3B. */
const DECIMAL_UNITS = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9 };

/**
 * A minimal TOML section reader: enough of the grammar to answer "which assignments and
 * table headers are ACTIVE in this file", and nothing more.
 *
 * Two hand-rolled line regexes used to do this — one for `file_size_limit`, one for
 * `[storage.buckets.<name>]` — and both only recognised the bare-key spelling. TOML also
 * allows quoted key segments and a trailing inline comment, so
 * `[storage.buckets."entry-audio"]` or `[storage.buckets.entry-audio] # live bucket`
 * redeclares the bucket while a guard keyed on the bare spelling still passes. A guard that
 * a valid rewrite of the same config walks straight past is worse than no guard: it reports
 * green for a file it never actually read.
 *
 * Parsing the whole of TOML would mean a dependency; these scripts deliberately run on bare
 * `node:test` with none. This covers the shape config.toml is actually written in: line
 * comments, table headers, and single-line key/value assignments.
 */

/**
 * Drops an inline `#` comment, ignoring a `#` that sits inside a quoted string.
 *
 * `allowed_mime_types = ["audio/wav"]` has no `#`, but a value legitimately can, and cutting
 * at the first one regardless would silently truncate the line rather than fail loudly.
 */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Splits a dotted TOML key into its segments, unquoting each one.
 *
 * `storage.buckets."entry-audio"` and `storage . buckets . entry-audio` are the same key as
 * `storage.buckets.entry-audio`, so all three must normalise to the same segments.
 */
function splitDottedKey(key) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < key.length; i += 1) {
    const ch = key[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      segments.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  segments.push(current.trim());
  return segments;
}

/**
 * Active table headers and assignments, in file order.
 *
 * Returns `{ tables, assignments }`: `tables` is one entry per `[header]` with its normalised
 * key segments, `assignments` one per `key = value` with the segments of its full path and
 * the inner text of a quoted value (`''` when the value is not a quoted string).
 */
function parseToml(text) {
  const tables = [];
  const assignments = [];
  let currentTable = [];

  text.split('\n').forEach((raw, index) => {
    const line = stripComment(raw).trim();
    if (line === '') return;

    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      currentTable = splitDottedKey(header[1]);
      tables.push({ line: index + 1, segments: currentTable });
      return;
    }

    const assignment = /^(.+?)\s*=\s*(.*)$/.exec(line);
    if (!assignment) return;
    assignments.push({
      line: index + 1,
      segments: [...currentTable, ...splitDottedKey(assignment[1])],
      value: assignment[2].match(/^"([^"]*)"/)?.[1] ?? '',
    });
  });

  return { tables, assignments };
}

/**
 * Active (uncommented) `file_size_limit` assignments, with their line numbers.
 *
 * The comment stripping is load-bearing: config.toml carries a commented-out
 * `# file_size_limit = "50MiB"` example, and counting it would fail this file forever on a
 * line that configures nothing.
 */
export function storageFileSizeLimitLines(text) {
  return parseToml(text)
    .assignments.filter(({ segments }) => segments.at(-1) === 'file_size_limit')
    .map(({ line, value }) => ({ line, value }));
}

/** Names of the buckets config.toml declares itself, i.e. every `[storage.buckets.<name>]`. */
export function activeStorageBucketNames(text) {
  return parseToml(text)
    .tables.filter(({ segments }) => segments.length === 3 && segments[0] === 'storage' && segments[1] === 'buckets')
    .map(({ segments }) => segments[2]);
}

/** Bytes for a decimal size literal, or null when the suffix is not one Branching accepts. */
export function decimalSizeToBytes(value) {
  const match = /^(\d+)(B|KB|MB|GB)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * DECIMAL_UNITS[match[2]];
}

test('storage file_size_limit values use Supabase Branching decimal units', () => {
  // Supabase Preview reports MiB-formatted limits as EntityTooLarge during branch setup.
  // The storage API hint names decimal units: 20GB / 20MB / 30KB / 3B.
  const invalids = storageFileSizeLimitLines(readFileSync(CONFIG_URL, 'utf8')).filter(
    ({ value }) => decimalSizeToBytes(value) === null,
  );

  assert.deepEqual(invalids, []);
});

test('storage file_size_limit values stay at or above the migration byte cap', () => {
  // The suffix check above is necessary and not sufficient. `60MB` is a perfectly valid
  // decimal spelling and 60,000,000 bytes — BELOW the migration's 62,914,560 — so the bucket
  // apply fails exactly as it did with MiB, while the regression test that was added to catch
  // it passes. The value is what breaks; the suffix was only how it broke this time.
  const limits = storageFileSizeLimitLines(readFileSync(CONFIG_URL, 'utf8'));

  // A config with no active limit inherits a platform default that is not this one, so an
  // empty set must fail rather than vacuously pass.
  assert.ok(limits.length > 0, 'expected at least one active file_size_limit in config.toml');

  const tooSmall = limits
    .map(({ line, value }) => ({ line, value, bytes: decimalSizeToBytes(value) }))
    .filter(({ bytes }) => bytes !== null && bytes < MIGRATION_BYTE_CAP);

  assert.deepEqual(
    tooSmall,
    [],
    `every committed limit must be >= ${MIGRATION_BYTE_CAP} bytes (60 MiB, per 20260724000002_entry_audio_bucket.sql)`,
  );
});

test('entry-audio is owned by its migration, not config.toml bucket sync', () => {
  // The production branch has live Storage objects; letting Branching re-apply the bucket
  // from config.toml can fail with EntityTooLarge if it parses or lowers the cap. The SQL
  // migration already owns this bucket and keeps preview branches reproducible.
  assert.ok(
    !activeStorageBucketNames(readFileSync(CONFIG_URL, 'utf8')).includes('entry-audio'),
    'entry-audio is created by 20260724000002_entry_audio_bucket.sql and must not be redeclared in config.toml',
  );
});

test('decimalSizeToBytes reads the units the storage API accepts, and rejects the rest', () => {
  assert.equal(decimalSizeToBytes('63MB'), 63_000_000);
  assert.equal(decimalSizeToBytes('3B'), 3);
  assert.equal(decimalSizeToBytes('30KB'), 30_000);
  assert.equal(decimalSizeToBytes('20GB'), 20_000_000_000);

  // The suffix that caused the EntityTooLarge, plus the other binary spellings near it.
  assert.equal(decimalSizeToBytes('60MiB'), null);
  assert.equal(decimalSizeToBytes('50KiB'), null);
  assert.equal(decimalSizeToBytes(''), null);

  // 63MB clears the cap; 60MB is the trap this file exists to catch.
  assert.ok(decimalSizeToBytes('63MB') >= MIGRATION_BYTE_CAP);
  assert.ok(decimalSizeToBytes('60MB') < MIGRATION_BYTE_CAP);
});

test('the config reader sees every valid TOML spelling of a bucket declaration', () => {
  // Each of these redeclares entry-audio. A guard keyed on the bare spelling walks past all
  // three, which is the failure mode this reader exists to remove: the file stays green
  // while the bucket it is meant to keep out of config.toml is back in it.
  assert.deepEqual(activeStorageBucketNames('[storage.buckets."entry-audio"]'), ['entry-audio']);
  assert.deepEqual(activeStorageBucketNames("[storage.buckets.'entry-audio']"), ['entry-audio']);
  assert.deepEqual(activeStorageBucketNames('[ storage . buckets . entry-audio ]'), ['entry-audio']);
  assert.deepEqual(
    activeStorageBucketNames('[storage.buckets.entry-audio] # the live bucket'),
    ['entry-audio'],
  );

  // A commented-out declaration configures nothing, and the shipped config.toml carries one
  // as an example — counting it would fail this file forever.
  assert.deepEqual(activeStorageBucketNames('# [storage.buckets.images]'), []);

  // Only [storage.buckets.<name>] is a bucket. Neither the parent table nor a table nested
  // one level deeper declares one.
  assert.deepEqual(activeStorageBucketNames('[storage]\n[storage.buckets]'), []);
  assert.deepEqual(activeStorageBucketNames('[storage.buckets.entry-audio.nested]'), []);
});

test('the config reader sees every valid TOML spelling of a size limit', () => {
  assert.deepEqual(storageFileSizeLimitLines('file_size_limit = "63MB"'), [
    { line: 1, value: '63MB' },
  ]);
  assert.deepEqual(storageFileSizeLimitLines('"file_size_limit" = "63MB"'), [
    { line: 1, value: '63MB' },
  ]);
  assert.deepEqual(storageFileSizeLimitLines('file_size_limit = "63MB" # above the cap'), [
    { line: 1, value: '63MB' },
  ]);

  // Dotted-key form: the assignment names the bucket inline rather than under a header.
  assert.deepEqual(storageFileSizeLimitLines('[storage]\nbuckets.entry-audio.file_size_limit = "60MB"'), [
    { line: 2, value: '60MB' },
  ]);

  assert.deepEqual(storageFileSizeLimitLines('# file_size_limit = "50MiB"'), []);

  // A `#` inside a quoted value is part of the value, not the start of a comment; cutting at
  // it would silently truncate the line instead of failing on it.
  assert.deepEqual(storageFileSizeLimitLines('file_size_limit = "63MB#x"'), [
    { line: 1, value: '63MB#x' },
  ]);
});
