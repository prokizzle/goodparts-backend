// Where this repository and its sibling app checkouts live.
//
// The backend was split out of a monorepo in which the apps sat under apps/<name>/. A few
// script tests hold the backend to the copy an app carries (generated contracts, the header
// contract, disclosure pages), and two generators write into the apps. Those apps are now
// their own repositories, so these helpers resolve them as sibling checkouts:
//
//   <apps root>/goodparts        (was apps/goodparts)
//   <apps root>/goodparts-web    (was apps/goodparts-web)
//   <apps root>/becomingone      (was apps/becomingone)
//   <apps root>/simplerituals    (was apps/simplerituals)
//   <apps root>/roster           (was apps/roster)
//
// The apps root is GOODPARTS_APPS_ROOT when set, else the directory that holds this checkout.
// A test that needs an app it cannot find skips with a message naming the path it looked at,
// so this repository's own suite still runs on its own.
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const APPS_ROOT = process.env.GOODPARTS_APPS_ROOT
  ? path.resolve(process.env.GOODPARTS_APPS_ROOT)
  : path.dirname(REPO_ROOT);

/** The app repositories that were under apps/ in the monorepo and can share this backend. */
export const APP_REPOS = ['goodparts', 'goodparts-web', 'becomingone', 'simplerituals', 'roster', 'shanks-awareness'];

/** file: URL of the apps root, with a trailing slash so `new URL('goodparts/', appsRootUrl)` works. */
export const appsRootUrl = pathToFileURL(`${APPS_ROOT}${path.sep}`);

/** Absolute path inside this repository. */
export function repoPath(...parts) {
  return path.join(REPO_ROOT, ...parts);
}

/** file: URL inside this repository; a trailing slash on `rel` is kept. */
export function repoUrl(rel = '') {
  return pathToFileURL(path.join(REPO_ROOT, rel) + (rel.endsWith('/') ? '/' : ''));
}

/** Absolute path of a sibling app checkout, or of a file inside it. */
export function appPath(app, ...parts) {
  return path.join(APPS_ROOT, app, ...parts);
}

/** file: URL inside a sibling app checkout. */
export function appUrl(app, rel = '') {
  return pathToFileURL(appPath(app, rel) + (rel.endsWith('/') ? '/' : ''));
}

/** True when the sibling checkout exists and has a package.json at its root. */
export function hasApp(app) {
  const dir = appPath(app);
  return existsSync(dir) && statSync(dir).isDirectory() && existsSync(path.join(dir, 'package.json'));
}

/**
 * For node:test's `skip` option: false when every named app is checked out, else the reason.
 * Usage: test('name', { skip: skipUnlessApps('goodparts') }, () => { ... })
 */
export function skipUnlessApps(...apps) {
  const missing = apps.filter((app) => !hasApp(app));
  if (missing.length === 0) return false;
  return `sibling checkout not found: ${missing.map((app) => appPath(app)).join(', ')} `
    + '(clone it next to this repo or set GOODPARTS_APPS_ROOT)';
}
