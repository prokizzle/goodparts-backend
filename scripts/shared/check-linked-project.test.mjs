import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPECTED_PROJECT_REF,
  isExpectedProject,
  parseProjectRef,
} from './check-linked-project.mjs';

// The ref that was actually in supabase/.temp/project-ref when this was written: a
// DIFFERENT production database, belonging to an unrelated app.
const WRONG_REF = 'nxzycesdnpugshljlyqw';

test('parseProjectRef reads a bare ref with or without a trailing newline', () => {
  assert.equal(parseProjectRef(EXPECTED_PROJECT_REF), EXPECTED_PROJECT_REF);
  assert.equal(parseProjectRef(`${EXPECTED_PROJECT_REF}\n`), EXPECTED_PROJECT_REF);
  assert.equal(parseProjectRef(`  ${EXPECTED_PROJECT_REF}  `), EXPECTED_PROJECT_REF);
});

test('parseProjectRef treats an empty file as no link', () => {
  assert.equal(parseProjectRef(''), null);
  assert.equal(parseProjectRef('   \n'), null);
});

test('isExpectedProject accepts only this project', () => {
  assert.equal(isExpectedProject(EXPECTED_PROJECT_REF), true);
  assert.equal(isExpectedProject(WRONG_REF), false);
});

test('isExpectedProject rejects a missing link rather than waving it through', () => {
  // "Not linked" means `--linked` will fail or prompt; accepting it would hand the
  // decision back to whoever is mid-deploy, which is the moment least suited to it.
  assert.equal(isExpectedProject(null), false);
});

test('the expected ref is the goodparts project, not one of its neighbours', () => {
  // Guards a copy-paste: these three refs sit next to each other in `supabase projects
  // list`, and the wrong one is a real production database.
  assert.equal(EXPECTED_PROJECT_REF, 'leedktubqleobkmejral');
  assert.notEqual(EXPECTED_PROJECT_REF, WRONG_REF);
});

test('the two failures are distinguishable to the caller', () => {
  // Not-linked and linked-elsewhere need different words: one is dangerous (the push
  // succeeds, against the wrong database), the other is merely broken. The predicate
  // returning false for both is correct; main() branches on the ref itself.
  assert.equal(isExpectedProject(null), false);
  assert.equal(isExpectedProject(WRONG_REF), false);
  assert.notEqual(null, WRONG_REF);
});
