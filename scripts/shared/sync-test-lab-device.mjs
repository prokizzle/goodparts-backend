#!/usr/bin/env node
// The Google Play pre-launch (Test Lab) device detector (GOO-1112), one authority copied into each
// app that tags Sentry events with it (decision 005). Each app builds alone, so each gets a copy.
// Run from any directory; --check rejects drift without modifying the checkout.
//
// The apps are separate repositories now (they were under apps/ in the monorepo). A target is
// written or checked only when its app is checked out in the apps root (GOODPARTS_APPS_ROOT,
// else the directory holding this repository; see paths.mjs); the others are reported as skipped.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APPS_ROOT, REPO_ROOT } from './paths.mjs';

export const SOURCE = 'packages/test-lab-device/index.ts';
/** Each copy as <app repository>/<path inside it>. */
export const TARGETS = [
  'goodparts/src/services/testLabDevice.ts',
  'simplerituals/src/observability/testLabDevice.ts',
];
export const HEADER =
  '// Generated from packages/test-lab-device/index.ts by node scripts/sync-test-lab-device.mjs. Do not edit.\n';

const appOf = (target) => target.split('/')[0];

/** A copy without its leading `//` header lines. Each app repository now words its own header. */
export const body = (text) => text.replace(/^(?:\/\/[^\n]*\n)+/, '');

/** The targets whose app is checked out in `appsRoot`. */
export function reachableTargets(appsRoot = APPS_ROOT) {
  return TARGETS.filter((target) => existsSync(join(appsRoot, appOf(target), 'package.json')));
}

/**
 * Writes (or with `check`, compares) every reachable copy. Returns the stale targets. A copy is
 * current when everything below its leading `//` header lines is the source byte for byte.
 */
export function syncTestLabDevice({ check = false, root = REPO_ROOT, appsRoot = APPS_ROOT } = {}) {
  const source = readFileSync(resolve(root, SOURCE), 'utf8');
  const contents = HEADER + source;
  return reachableTargets(appsRoot).filter((target) => {
    const file = resolve(appsRoot, target);
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (body(current) === source) return false;
    if (!check) writeFileSync(file, contents);
    return true;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv.slice(2).some((arg) => arg !== '--check')) {
    throw new Error('Usage: node scripts/shared/sync-test-lab-device.mjs [--check]');
  }
  const check = process.argv.includes('--check');
  const skipped = TARGETS.filter((target) => !reachableTargets().includes(target));
  if (skipped.length > 0) {
    console.log(`Skipped (no app checkout under ${APPS_ROOT}): ${skipped.join(', ')}`);
  }
  const stale = syncTestLabDevice({ check });
  if (check && stale.length > 0) {
    console.error(`Test Lab detector copies are stale: ${stale.join(', ')}. Run node scripts/shared/sync-test-lab-device.mjs`);
    process.exitCode = 1;
  }
}
