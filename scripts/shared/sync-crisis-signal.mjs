import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const source = resolve(root, 'packages/crisis-signal/index.ts');
const header = '// Generated from packages/crisis-signal/index.ts. Edit the source package, then run this sync.\n';
const contents = header + readFileSync(source, 'utf8');
const targets = [
  resolve(root, 'apps/goodparts/src/services/crisisSignal.ts'),
  resolve(root, 'backend/worker/src/crisisSignal.ts'),
];

const check = process.argv.includes('--check');
const stale = targets.filter((target) => {
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (current === contents) return false;
  if (!check) writeFileSync(target, contents);
  return true;
});

if (check && stale.length > 0) {
  console.error(`Crisis signal generated files are stale: ${stale.join(', ')}`);
  process.exitCode = 1;
}
