import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * The mobile app keeps its own copy of the admit-rejection manifest, because its Jest suite
 * runs from `apps/goodparts` and cannot rely on reading the backend directory. Nothing used to
 * compare the two: the hygiene check validates only the backend file, and the app's test only
 * its copy. The copy had already drifted before the monorepo fold — in prose, not in
 * classification — and a future rejection added to one file but not the other would change
 * whether the app deletes an uploaded recording without any check failing.
 *
 * So this compares exactly the fields that decide behaviour, and deliberately not the prose.
 * The `why` text, `fields` and `definitionsFrom` are documentation and may be worded
 * differently; the code set and each code's classification may not.
 */

const BACKEND = new URL('../supabase/manifests/admit-rejection-codes.json', import.meta.url);
const APP = new URL('../../apps/goodparts/src/services/admit-rejection-codes.json', import.meta.url);

/** The behavioural fields of one code. Prose is excluded on purpose; see above. */
// `recoverable` is here because it is load-bearing, not descriptive: the app whitelists a code
// for audio cleanup only when it proves no entry row AND is not recoverable, so a copy that
// drifted on this field would delete a recording the user could still have resubmitted (GOO-594).
const CLASSIFICATION = ['sqlstate', 'raisedIn', 'provesNoEntryRow', 'recoverable', 'noEntryRowProof'];

const load = (url) => JSON.parse(readFileSync(url, 'utf8'));

export function classificationOf(manifest) {
  return Object.fromEntries(
    Object.entries(manifest.codes)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, meta]) => [code, Object.fromEntries(CLASSIFICATION.map((f) => [f, meta[f]]))]),
  );
}

test('the app copy lists exactly the codes the backend manifest lists', () => {
  assert.deepEqual(Object.keys(load(APP).codes).sort(), Object.keys(load(BACKEND).codes).sort());
});

test('the app copy classifies every code the same way as the backend manifest', () => {
  assert.deepEqual(classificationOf(load(APP)), classificationOf(load(BACKEND)));
});

test('classificationOf ignores prose and notices a behavioural change', () => {
  const base = {
    codes: {
      x: { sqlstate: '28000', raisedIn: ['f'], provesNoEntryRow: false, noEntryRowProof: 'none', why: 'a' },
    },
  };
  const reworded = { codes: { x: { ...base.codes.x, why: 'b' } } };
  const reclassified = { codes: { x: { ...base.codes.x, provesNoEntryRow: true } } };

  // Rewording is allowed to differ between the copies.
  assert.deepEqual(classificationOf(reworded), classificationOf(base));
  // A classification change is exactly what this file exists to catch.
  assert.notDeepEqual(classificationOf(reclassified), classificationOf(base));
});
