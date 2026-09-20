import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE,
  collectRepoPins,
  denoJsonPin,
  denoLockPin,
  findDisagreements,
  formatReport,
  packageJsonPin,
  packageLockPin,
} from './check-supabase-js-pins.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('packageJsonPin reads the exact dependency spec', () => {
  const text = JSON.stringify({ dependencies: { [PACKAGE]: '2.112.3', postgres: '^3.4.5' } });
  assert.equal(packageJsonPin(text), '2.112.3');
});

test('packageJsonPin returns null when the package is absent', () => {
  assert.equal(packageJsonPin(JSON.stringify({ dependencies: { postgres: '^3.4.5' } })), null);
});

test('packageLockPin reads what npm resolved, not the range', () => {
  const text = JSON.stringify({
    packages: { '': { dependencies: { [PACKAGE]: '^2.112.2' } }, [`node_modules/${PACKAGE}`]: { version: '2.112.3' } },
  });
  assert.equal(packageLockPin(text), '2.112.3');
});

test('denoJsonPin extracts the version from the npm specifier', () => {
  const text = JSON.stringify({ imports: { [PACKAGE]: `npm:${PACKAGE}@2.112.3` } });
  assert.equal(denoJsonPin(text), '2.112.3');
});

test('denoJsonPin treats a floating or foreign specifier as unpinned', () => {
  // A bare `npm:@supabase/supabase-js` (no @version) or a jsr: alias would silently float —
  // exactly what Decision 010 forbids — so it must read as missing, not as "some version".
  assert.equal(denoJsonPin(JSON.stringify({ imports: { [PACKAGE]: `npm:${PACKAGE}` } })), null);
  assert.equal(denoJsonPin(JSON.stringify({ imports: { [PACKAGE]: `npm:${PACKAGE}@` } })), null);
  assert.equal(denoJsonPin(JSON.stringify({ imports: { [PACKAGE]: 'jsr:@supabase/supabase-js@2' } })), null);
  assert.equal(denoJsonPin(JSON.stringify({ imports: {} })), null);
});

test('denoLockPin reads the frozen version for the npm specifier', () => {
  const text = JSON.stringify({
    version: '5',
    specifiers: { 'jsr:@std/assert@1': '1.0.19', [`npm:${PACKAGE}@2.112.3`]: '2.112.3' },
  });
  assert.equal(denoLockPin(text), '2.112.3');
});

test('denoLockPin returns null when the lock does not mention the package', () => {
  assert.equal(denoLockPin(JSON.stringify({ version: '5', specifiers: { 'jsr:@std/assert@1': '1.0.19' } })), null);
});

test('findDisagreements is empty when every home agrees', () => {
  const pins = [
    { label: 'a', version: '2.112.3' },
    { label: 'b', version: '2.112.3' },
  ];
  assert.deepEqual(findDisagreements(pins), []);
});

test('findDisagreements groups homes by version when they drift', () => {
  const pins = [
    { label: 'worker/package.json', version: '2.112.3' },
    { label: 'supabase/functions/transcribe/deno.json', version: '2.112.2' },
    { label: 'supabase/functions/embed-query/deno.json', version: '2.112.3' },
  ];
  assert.deepEqual(findDisagreements(pins), [
    { version: '2.112.3', labels: ['worker/package.json', 'supabase/functions/embed-query/deno.json'] },
    { version: '2.112.2', labels: ['supabase/functions/transcribe/deno.json'] },
  ]);
});

test('findDisagreements reports a missing pin even when the rest agree', () => {
  const pins = [
    { label: 'a', version: '2.112.3' },
    { label: 'b', version: null },
  ];
  assert.deepEqual(findDisagreements(pins), [
    { version: '2.112.3', labels: ['a'] },
    { version: '(missing)', labels: ['b'] },
  ]);
});

test('formatReport names every home under its version', () => {
  const report = formatReport([
    { version: '2.112.3', labels: ['a'] },
    { version: '2.112.2', labels: ['b'] },
  ]);
  assert.match(report, /2\.112\.3\n\s+- a/);
  assert.match(report, /2\.112\.2\n\s+- b/);
});

// collectRepoPins over a synthetic tree: both homes per function are always rows, and a
// function that lacks one reads as null so findDisagreements can name it as (missing).
function scratchRepo() {
  const root = path.join(mkdtempSync(path.join(os.tmpdir(), 'supabase-js-pins-')), 'backend');
  const write = (rel, text) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  write('../apps/goodparts/package.json', JSON.stringify({ dependencies: { [PACKAGE]: '2.112.3' } }));
  write('../apps/goodparts/package-lock.json', JSON.stringify({ packages: { [`node_modules/${PACKAGE}`]: { version: '2.112.3' } } }));
  write('worker/package.json', JSON.stringify({ dependencies: { [PACKAGE]: '2.112.3' } }));
  write('worker/package-lock.json', JSON.stringify({ packages: { [`node_modules/${PACKAGE}`]: { version: '2.112.3' } } }));
  write('supabase/functions/alpha/index.ts', '');
  write('supabase/functions/alpha/deno.json', JSON.stringify({ imports: { [PACKAGE]: `npm:${PACKAGE}@2.112.3` } }));
  write('supabase/functions/alpha/deno.lock', JSON.stringify({ version: '5', specifiers: { [`npm:${PACKAGE}@2.112.3`]: '2.112.3' } }));
  return { root, write };
}

test('collectRepoPins records deno.json and deno.lock for every deployable function', () => {
  const { root } = scratchRepo();
  assert.deepEqual(collectRepoPins(root).map((p) => p.label), [
    '../apps/goodparts/package.json',
    '../apps/goodparts/package-lock.json',
    'worker/package.json',
    'worker/package-lock.json',
    'supabase/functions/alpha/deno.json',
    'supabase/functions/alpha/deno.lock',
  ]);
  assert.deepEqual(findDisagreements(collectRepoPins(root)), []);
});

test('collectRepoPins reports a new function without a deno.json as a missing home', () => {
  const { root, write } = scratchRepo();
  // A function whose handler imports `npm:@supabase/supabase-js@2.100.0` inline and has no
  // deno.json is exactly the drift the guard exists for; it must not be invisible.
  write('supabase/functions/gamma/index.ts', "import 'npm:@supabase/supabase-js@2.100.0';\n");
  const pins = collectRepoPins(root);
  assert.deepEqual(
    pins.filter((p) => p.label.includes('gamma')),
    [
      { label: 'supabase/functions/gamma/deno.json', version: null },
      { label: 'supabase/functions/gamma/deno.lock', version: null },
    ],
  );
  const disagreements = findDisagreements(pins);
  assert.ok(disagreements.some((d) => d.version === '(missing)'), formatReport(disagreements));
});

test('collectRepoPins ignores _-prefixed helper dirs and dirs without an index.ts', () => {
  const { root, write } = scratchRepo();
  write('supabase/functions/_shared/deno.json', JSON.stringify({ imports: { [PACKAGE]: `npm:${PACKAGE}@2.0.0` } }));
  write('supabase/functions/notes/README.md', 'not a function');
  const labels = collectRepoPins(root).map((p) => p.label);
  assert.ok(!labels.some((l) => l.includes('_shared')), labels.join(', '));
  assert.ok(!labels.some((l) => l.includes('notes')), labels.join(', '));
});

test('collectRepoPins reads a missing worker manifest as null instead of throwing', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'supabase-js-pins-empty-'));
  assert.deepEqual(collectRepoPins(root), [
    { label: '../apps/goodparts/package.json', version: null },
    { label: '../apps/goodparts/package-lock.json', version: null },
    { label: 'worker/package.json', version: null },
    { label: 'worker/package-lock.json', version: null },
  ]);
});

// The one that matters in CI: the real tree. A bump that misses a home fails here.
test('every in-repo home of @supabase/supabase-js names the same version', () => {
  const pins = collectRepoPins(ROOT);
  // Worker package.json + lock, and deno.json + deno.lock for each of the three functions.
  assert.ok(pins.length >= 10, `expected at least 10 homes, found ${pins.length}: ${JSON.stringify(pins)}`);
  const disagreements = findDisagreements(pins);
  assert.deepEqual(disagreements, [], formatReport(disagreements));
});

test('collectRepoPins catches app manifest and resolved-version drift', () => {
  const { root, write } = scratchRepo();
  write('../apps/goodparts/package.json', JSON.stringify({ dependencies: { [PACKAGE]: '2.115.0' } }));
  write('../apps/goodparts/package-lock.json', JSON.stringify({ packages: { [`node_modules/${PACKAGE}`]: { version: '2.116.0' } } }));
  const pins = collectRepoPins(root);
  assert.equal(pins.find(p => p.label === '../apps/goodparts/package.json')?.version, '2.115.0');
  assert.equal(pins.find(p => p.label === '../apps/goodparts/package-lock.json')?.version, '2.116.0');
  assert.equal(findDisagreements(pins).length, 3);
});
