#!/usr/bin/env node
// The Google Play pre-launch (Test Lab) device detector (GOO-1112), one authority copied into each
// app that tags Sentry events with it (decision 005). Each app builds alone, so each gets a copy.
// Run from any directory; --check rejects drift without modifying the checkout.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SOURCE = 'packages/test-lab-device/index.ts';
export const TARGETS = [
  'apps/goodparts/src/services/testLabDevice.ts',
  'apps/simplerituals/src/observability/testLabDevice.ts',
];
export const HEADER =
  '// Generated from packages/test-lab-device/index.ts by node scripts/sync-test-lab-device.mjs. Do not edit.\n';

/** Writes (or with `check`, compares) every copy. Returns the stale targets. */
export function syncTestLabDevice({ check = false, root = resolve(import.meta.dirname, '..') } = {}) {
  const contents = HEADER + readFileSync(resolve(root, SOURCE), 'utf8');
  return TARGETS.filter((target) => {
    const file = resolve(root, target);
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (current === contents) return false;
    if (!check) writeFileSync(file, contents);
    return true;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv.slice(2).some((arg) => arg !== '--check')) {
    throw new Error('Usage: node scripts/sync-test-lab-device.mjs [--check]');
  }
  const check = process.argv.includes('--check');
  const stale = syncTestLabDevice({ check });
  if (check && stale.length > 0) {
    console.error(`Test Lab detector copies are stale: ${stale.join(', ')}. Run node scripts/sync-test-lab-device.mjs`);
    process.exitCode = 1;
  }
}
