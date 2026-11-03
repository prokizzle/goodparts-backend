import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE,
  DEPENDABOT_HOMES,
  collectRepoPins,
  denoJsonPin,
  dependabotGaps,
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

test('packageJsonPin reports a range spec as a range, never as its floor version', () => {
  // `^2.112.1` lets npm (and Dependabot) resolve anything below 3.0.0, so it must not read
  // as 2.112.1 — and must not agree with an exact pin that happens to share the floor.
  assert.equal(packageJsonPin(JSON.stringify({ dependencies: { [PACKAGE]: '^2.116.0' } })), 'range ^2.116.0');
  assert.equal(packageJsonPin(JSON.stringify({ dependencies: { [PACKAGE]: '~2.116.0' } })), 'range ~2.116.0');
  assert.equal(packageJsonPin(JSON.stringify({ dependencies: { [PACKAGE]: 'latest' } })), 'range latest');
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
  write('../apps/goodparts-web/package.json', JSON.stringify({ dependencies: { [PACKAGE]: '2.112.3' } }));
  write('../apps/goodparts-web/package-lock.json', JSON.stringify({ packages: { [`node_modules/${PACKAGE}`]: { version: '2.112.3' } } }));
  for (const app of ['becomingone', 'shanks-awareness', 'simplerituals', 'roster']) {
    write(`../apps/${app}/package.json`, JSON.stringify({ dependencies: { [PACKAGE]: '2.112.3' } }));
    write(`../apps/${app}/package-lock.json`, JSON.stringify({ packages: { [`node_modules/${PACKAGE}`]: { version: '2.112.3' } } }));
  }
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
    '../apps/goodparts-web/package.json',
    '../apps/goodparts-web/package-lock.json',
    '../apps/becomingone/package.json',
    '../apps/becomingone/package-lock.json',
    '../apps/shanks-awareness/package.json',
    '../apps/shanks-awareness/package-lock.json',
    '../apps/simplerituals/package.json',
    '../apps/simplerituals/package-lock.json',
    '../apps/roster/package.json',
    '../apps/roster/package-lock.json',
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
    { label: '../apps/goodparts-web/package.json', version: null },
    { label: '../apps/goodparts-web/package-lock.json', version: null },
    { label: '../apps/becomingone/package.json', version: null },
    { label: '../apps/becomingone/package-lock.json', version: null },
    { label: '../apps/shanks-awareness/package.json', version: null },
    { label: '../apps/shanks-awareness/package-lock.json', version: null },
    { label: '../apps/simplerituals/package.json', version: null },
    { label: '../apps/simplerituals/package-lock.json', version: null },
    { label: '../apps/roster/package.json', version: null },
    { label: '../apps/roster/package-lock.json', version: null },
    { label: 'worker/package.json', version: null },
    { label: 'worker/package-lock.json', version: null },
  ]);
});

// The one that matters in CI: the real tree. A bump that misses a home fails here.
test('every in-repo home of @supabase/supabase-js names the same version', () => {
  const pins = collectRepoPins(ROOT);
  // App, web, BecomingOne, Shanks, Simple Rituals, Roster and worker package.json + lock (14), and
  // deno.json + deno.lock for each edge function under supabase/functions (six today): 26 homes.
  assert.ok(pins.length >= 26, `expected at least 26 homes, found ${pins.length}: ${JSON.stringify(pins)}`);
  for (const label of [
    '../apps/goodparts-web/package.json',
    '../apps/goodparts-web/package-lock.json',
    '../apps/becomingone/package.json',
    '../apps/shanks-awareness/package-lock.json',
    '../apps/simplerituals/package.json',
    '../apps/simplerituals/package-lock.json',
    '../apps/roster/package.json',
    '../apps/roster/package-lock.json',
    'supabase/functions/recall-answer/deno.json',
    'supabase/functions/recall-answer/deno.lock',
    'supabase/functions/bind-session/deno.json',
    'supabase/functions/bind-session/deno.lock',
  ]) {
    assert.ok(pins.some((p) => p.label === label), `${label} is not a checked home`);
  }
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

test('collectRepoPins fails when only goodparts-web drifts', () => {
  const { root, write } = scratchRepo();
  // The grouped Dependabot `all` PR for /apps/goodparts-web moves only web's copy.
  write('../apps/goodparts-web/package.json', JSON.stringify({ dependencies: { [PACKAGE]: '2.117.2' } }));
  write('../apps/goodparts-web/package-lock.json', JSON.stringify({ packages: { [`node_modules/${PACKAGE}`]: { version: '2.117.2' } } }));
  const disagreements = findDisagreements(collectRepoPins(root));
  assert.deepEqual(
    disagreements.find((d) => d.version === '2.117.2')?.labels,
    ['../apps/goodparts-web/package.json', '../apps/goodparts-web/package-lock.json'],
    formatReport(disagreements),
  );
});

test('collectRepoPins fails when only a meditation app drifts', () => {
  const { root, write } = scratchRepo();
  // BecomingOne's grouped Dependabot PR, or a hand bump in Shanks alone (GOO-795).
  write('../apps/shanks-awareness/package.json', JSON.stringify({ dependencies: { [PACKAGE]: '^2.108.2' } }));
  write('../apps/shanks-awareness/package-lock.json', JSON.stringify({ packages: { [`node_modules/${PACKAGE}`]: { version: '2.108.2' } } }));
  const disagreements = findDisagreements(collectRepoPins(root));
  assert.deepEqual(
    disagreements.filter((d) => d.version !== '2.112.3').flatMap((d) => d.labels),
    ['../apps/shanks-awareness/package.json', '../apps/shanks-awareness/package-lock.json'],
    formatReport(disagreements),
  );
});

test('collectRepoPins fails on a range spec in goodparts-web even when the lock agrees', () => {
  const { root, write } = scratchRepo();
  // The state GOO-793 found: `^2.112.1` in package.json, the lock happening to resolve the
  // pinned version. The lock agreeing today does not stop the next install moving it.
  write('../apps/goodparts-web/package.json', JSON.stringify({ dependencies: { [PACKAGE]: '^2.112.3' } }));
  const disagreements = findDisagreements(collectRepoPins(root));
  assert.deepEqual(
    disagreements.find((d) => d.version === 'range ^2.112.3')?.labels,
    ['../apps/goodparts-web/package.json'],
    formatReport(disagreements),
  );
});

test('collectRepoPins checks every deployable function, including ones added later', () => {
  const { root, write } = scratchRepo();
  write('supabase/functions/recall-answer/index.ts', '');
  write('supabase/functions/recall-answer/deno.json', JSON.stringify({ imports: { [PACKAGE]: `npm:${PACKAGE}@2.117.0` } }));
  write('supabase/functions/recall-answer/deno.lock', JSON.stringify({ version: '5', specifiers: { [`npm:${PACKAGE}@2.117.0`]: '2.117.0' } }));
  const disagreements = findDisagreements(collectRepoPins(root));
  assert.deepEqual(
    disagreements.find((d) => d.version === '2.117.0')?.labels,
    ['supabase/functions/recall-answer/deno.json', 'supabase/functions/recall-answer/deno.lock'],
    formatReport(disagreements),
  );
});

const DEPENDABOT_FIXTURE = `version: 2
updates:
  - package-ecosystem: npm
    directory: "/apps/goodparts"
    groups:
      other:
        patterns:
          - "*"
    ignore:
      - dependency-name: "expo"
      # held by hand (GOO-793)
      - dependency-name: "@supabase/supabase-js"
        versions: [">= 0"]
  - package-ecosystem: npm
    directory: "/apps/goodparts-web"
    groups:
      all:
        patterns:
          - "*"
  - package-ecosystem: npm
    directory: "/apps/simplerituals"
    ignore:
      - dependency-name: "@supabase/supabase-js"
        update-types: ["version-update:semver-major"]
  - package-ecosystem: npm
    directory: "/backend/worker"
    open-pull-requests-limit: 0
    ignore:
      - dependency-name: "@supabase/supabase-js"
`;

test('dependabotGaps names a pinned home whose Dependabot entry would bump supabase-js', () => {
  // The web entry groups "*" with no ignore, so its weekly grouped PR would carry a
  // supabase-js bump for web alone (GOO-793).
  assert.deepEqual(dependabotGaps(DEPENDABOT_FIXTURE, ['/apps/goodparts', '/apps/goodparts-web']), ['/apps/goodparts-web']);
});

test('dependabotGaps treats an update-types-scoped ignore as a gap, not a hold', () => {
  // A major-only ignore still lets 2.116.0 -> 2.117.x through.
  assert.deepEqual(dependabotGaps(DEPENDABOT_FIXTURE, ['/apps/simplerituals']), ['/apps/simplerituals']);
});

test('dependabotGaps treats a bare dependency-name ignore as a gap, because security jobs may not honour it', () => {
  // dependabot-core applies only version ranges in a security-updates job. The fixture's
  // worker entry is security-only (limit 0), so a bare name is exactly the case that matters.
  assert.deepEqual(dependabotGaps(DEPENDABOT_FIXTURE, ['/backend/worker']), ['/backend/worker']);
});

test('dependabotGaps accepts a home with no Dependabot entry at all (updated by hand)', () => {
  assert.deepEqual(dependabotGaps(DEPENDABOT_FIXTURE, ['/backend/firebase/functions']), []);
});

test('the required ci job runs this check on every PR, with no skip condition', () => {
  // backend-scripts.yml is path-filtered and optional. Only a step inside the required `ci`
  // job, outside the detect step's guard, makes a missed home block the merge.
  const ci = readFileSync(path.join(ROOT, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  const jobStart = ci.search(/^  ci:$/m);
  assert.ok(jobStart >= 0, 'ci.yml has no `ci` job');
  const rest = ci.slice(jobStart + 1);
  const nextJob = rest.search(/^ {2}[a-z][a-z0-9_-]*:$/m);
  const ciJob = nextJob < 0 ? rest : rest.slice(0, nextJob);
  const stepStart = ciJob.indexOf('- name: Check supabase-js pins agree');
  assert.ok(stepStart >= 0, 'the ci job has no supabase-js pin step');
  const stepRest = ciJob.slice(stepStart + 1);
  const stepEnd = stepRest.search(/^ {6}- /m);
  const step = stepEnd < 0 ? stepRest : stepRest.slice(0, stepEnd);
  assert.equal(/^\s+if:/m.test(step), false, 'the pin step must not be guarded by the detect step');
  assert.equal(
    /^\s+continue-on-error:\s*true/m.test(step),
    false,
    'the pin step must fail the required check, not be allowed to fail',
  );
  assert.match(step, /node backend\/scripts\/check-supabase-js-pins\.mjs/);
});

test('the real dependabot.yml never bumps supabase-js in a pinned home', () => {
  const text = readFileSync(path.join(ROOT, '..', '.github', 'dependabot.yml'), 'utf8');
  assert.deepEqual(dependabotGaps(text, DEPENDABOT_HOMES), []);
});
