import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { HEADER, SOURCE, TARGETS, body, reachableTargets, syncTestLabDevice } from './sync-test-lab-device.mjs';
import { APPS_ROOT, repoUrl, skipUnlessApps } from './paths.mjs';

// GOO-1112, decision 005: both apps tag Sentry with the same detector, from one authority.
// The copies live in the app repositories; this skips unless both are checked out (paths.mjs).
test('both apps\' committed copies are the authority below their header', { skip: skipUnlessApps('goodparts', 'simplerituals') }, () => {
  assert.deepEqual(syncTestLabDevice({ check: true }), []);
  const source = readFileSync(repoUrl(SOURCE), 'utf8');
  for (const target of TARGETS) {
    assert.equal(body(readFileSync(join(APPS_ROOT, target), 'utf8')), source);
  }
});

test('check reports drift without rewriting it; a sync refreshes every copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-lab-device-'));
  try {
    const write = (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    // root is this repository and also the apps root, so the app copies sit beside packages/.
    const appsRoot = root;
    write(SOURCE, 'export const A = 1;\n');
    write(TARGETS[0], `${HEADER}export const A = 1;\n`);
    write(TARGETS[1], `${HEADER}export const A = 0; // hand-edited\n`);
    assert.deepEqual(reachableTargets(appsRoot), [], 'an app without package.json is not a checkout');
    for (const target of TARGETS) write(`${target.split('/')[0]}/package.json`, '{}\n');

    assert.deepEqual(syncTestLabDevice({ check: true, root, appsRoot }), [TARGETS[1]]);
    assert.match(readFileSync(join(root, TARGETS[1]), 'utf8'), /hand-edited/);

    assert.deepEqual(syncTestLabDevice({ root, appsRoot }), [TARGETS[1]]);
    for (const target of TARGETS) assert.equal(readFileSync(join(root, target), 'utf8'), `${HEADER}export const A = 1;\n`);
    assert.deepEqual(syncTestLabDevice({ check: true, root, appsRoot }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the command line fails --check on drift and refuses other arguments', () => {
  const script = new URL('./sync-test-lab-device.mjs', import.meta.url).pathname;
  // With no app checkouts there is nothing to compare, so --check passes and names the skips.
  const none = spawnSync(process.execPath, [script, '--check'], {
    env: { ...process.env, GOODPARTS_APPS_ROOT: mkdtempSync(join(tmpdir(), 'no-apps-')) },
  });
  assert.equal(none.status, 0);
  assert.match(none.stdout.toString(), /Skipped/);
  const bad = spawnSync(process.execPath, [script, '--write']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr.toString(), /Usage/);
});
