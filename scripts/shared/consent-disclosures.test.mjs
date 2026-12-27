import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

/**
 * The consent-disclosure registry is written down twice (GOO-893): the manifest the app's copy is
 * generated from, and the migration seeds of public.consent_disclosures that grant_consent checks
 * against. The SQL cannot import the manifest, so compare from source: every manifest row must be
 * seeded by some migration with the same key, hash and publication time, or the app would send a
 * hash the server refuses as disclosure_mismatch (or, worse, a server would accept a grant of
 * text the app never shipped).
 */
const manifest = JSON.parse(
  readFileSync(new URL('../../supabase/manifests/consent-disclosures.json', import.meta.url), 'utf8'),
);
// A version is opaque text ("2026-10-08.2", GOO-918): match it literally, never as a pattern.
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const migrationsDir = new URL('../../supabase/migrations/', import.meta.url);
const seeds = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .map((name) => readFileSync(new URL(name, migrationsDir), 'utf8'))
  .filter((sql) => /insert\s+into\s+public\.consent_disclosures/i.test(sql))
  .join('\n');

test('the manifest lists at least the GoodParts cloud disclosure', () => {
  assert.ok(Array.isArray(manifest.disclosures));
  assert.ok(manifest.disclosures.some((d) => d.kind === 'collection' && d.app === 'goodparts'));
});

for (const d of manifest.disclosures) {
  test(`${d.kind}/${d.app}/${d.version} is seeded with its manifest hash and publication time`, () => {
    assert.match(d.textSha256, /^[0-9a-f]{64}$/);
    const row = new RegExp(
      `\\('${d.kind}',\\s*'${d.app}',\\s*'${escapeRegExp(d.version)}',\\s*'${d.textSha256}',\\s*'${d.publishedAt.replace(/[+]/g, '\\+')}'\\)`,
    );
    assert.match(seeds, row, 'no migration seeds this row exactly; add one, never edit a landed one');
  });
}
