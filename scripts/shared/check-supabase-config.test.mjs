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
 * Active (uncommented) `file_size_limit` assignments, with their line numbers.
 *
 * The leading-`#` exclusion is load-bearing: config.toml carries a commented-out
 * `# file_size_limit = "50MiB"` example, and counting it would fail this file forever on a
 * line that configures nothing.
 */
function storageFileSizeLimitLines(text) {
  return text
    .split('\n')
    .map((line, number) => ({ line, number: number + 1 }))
    .filter(({ line }) => /^\s*file_size_limit\s*=/.test(line))
    .map(({ line, number }) => ({ line: number, value: line.match(/=\s*"([^"]+)"/)?.[1] ?? '' }));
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
