import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Generated, byte-for-byte: prose and migration provenance must not drift either.
test('the app admission manifest is generated from the backend authority', () => {
  const backend = new URL('../supabase/manifests/admit-rejection-codes.json', import.meta.url);
  const app = new URL('../../apps/goodparts/src/services/admit-rejection-codes.json', import.meta.url);
  assert.equal(readFileSync(app, 'utf8'), readFileSync(backend, 'utf8'),
    'Run node scripts/generate-app-contracts.mjs from the repository root');
});
