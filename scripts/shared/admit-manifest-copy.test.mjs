import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appUrl, skipUnlessApps } from './paths.mjs';

// Generated, byte-for-byte: prose and migration provenance must not drift either.
test('the app admission manifest is generated from the backend authority', { skip: skipUnlessApps('goodparts') }, () => {
  const backend = new URL('../../supabase/manifests/admit-rejection-codes.json', import.meta.url);
  const app = appUrl('goodparts', 'src/services/admit-rejection-codes.json');
  assert.equal(readFileSync(app, 'utf8'), readFileSync(backend, 'utf8'),
    'Run node scripts/generate-app-contracts.mjs from the repository root');
});
