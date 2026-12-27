// Copies packages/crisis-signal into the worker and, when it is checked out beside this
// repository, into the goodparts app. Each builds alone, so each carries a generated copy.
//
//   node scripts/shared/sync-crisis-signal.mjs           write every copy it can reach
//   node scripts/shared/sync-crisis-signal.mjs --check   fail on a stale copy, write nothing
//
// The app is a separate repository now (it was apps/goodparts in the monorepo). Its copies are
// synced or checked only when its checkout is in the apps root (GOODPARTS_APPS_ROOT, else the
// directory holding this repository; see paths.mjs). Without it the worker's copies are still
// checked and the app is named as skipped.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { appPath, hasApp, repoPath } from './paths.mjs';

const source = repoPath('packages/crisis-signal/index.ts');
const partTermsSource = repoPath('packages/crisis-signal/part-terms.ts');
const header = '// Generated from packages/crisis-signal/index.ts. Edit the source package, then run this sync.\n';
const contents = header + readFileSync(source, 'utf8');
const partTerms = readFileSync(partTermsSource, 'utf8');

const withApp = hasApp('goodparts');
const targets = [
  repoPath('worker/src/crisisSignal.ts'),
  ...(withApp ? [appPath('goodparts', 'src/services/crisisSignal.ts')] : []),
];
const partTermsTargets = [
  repoPath('worker/src/partCrisisTerms.ts'),
  ...(withApp ? [appPath('goodparts', 'src/services/partCrisisTerms.ts')] : []),
];

const check = process.argv.includes('--check');
const stale = targets.filter((target) => {
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (current === contents) return false;
  if (!check) writeFileSync(target, contents);
  return true;
});
const stalePartTerms = partTermsTargets.filter((target) => {
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (current === partTerms) return false;
  if (!check) writeFileSync(target, partTerms);
  return true;
});

if (!withApp) {
  console.log(`Skipped the goodparts app copies: no checkout at ${appPath('goodparts')}.`);
}
if (check && stale.length + stalePartTerms.length > 0) {
  console.error(`Crisis signal generated files are stale: ${[...stale, ...stalePartTerms].join(', ')}`);
  process.exitCode = 1;
}
