import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { HEADER, SOURCE, TARGETS, syncTestLabDevice } from './sync-test-lab-device.mjs';

// GOO-1112, decision 005: both apps tag Sentry with the same detector, from one authority.
test('both apps\' committed copies are the authority with the generator header', () => {
  assert.deepEqual(syncTestLabDevice({ check: true }), []);
  const source = readFileSync(new URL(`../${SOURCE}`, import.meta.url), 'utf8');
  for (const target of TARGETS) {
    assert.equal(readFileSync(new URL(`../${target}`, import.meta.url), 'utf8'), HEADER + source);
  }
});

test('check reports drift without rewriting it; a sync refreshes every copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-lab-device-'));
  try {
    const write = (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write(SOURCE, 'export const A = 1;\n');
    write(TARGETS[0], `${HEADER}export const A = 1;\n`);
    write(TARGETS[1], `${HEADER}export const A = 0; // hand-edited\n`);

    assert.deepEqual(syncTestLabDevice({ check: true, root }), [TARGETS[1]]);
    assert.match(readFileSync(join(root, TARGETS[1]), 'utf8'), /hand-edited/);

    assert.deepEqual(syncTestLabDevice({ root }), [TARGETS[1]]);
    for (const target of TARGETS) assert.equal(readFileSync(join(root, target), 'utf8'), `${HEADER}export const A = 1;\n`);
    assert.deepEqual(syncTestLabDevice({ check: true, root }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the command line fails --check on drift and refuses other arguments', () => {
  const script = new URL('./sync-test-lab-device.mjs', import.meta.url).pathname;
  assert.equal(spawnSync(process.execPath, [script, '--check']).status, 0);
  const bad = spawnSync(process.execPath, [script, '--write']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr.toString(), /Usage/);
});
