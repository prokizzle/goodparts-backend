#!/usr/bin/env node
/**
 * Asserts that every in-repo pin of `@supabase/supabase-js` names the same version.
 *
 * The client library is pinned exactly across the app, worker and edge functions, on purpose:
 *
 *   worker/package.json                      "@supabase/supabase-js": "2.116.0"   (exact)
 *   supabase/functions/<fn>/deno.json         "npm:@supabase/supabase-js@2.116.0"
 *
 * plus the lockfiles that freeze each of those (`worker/package-lock.json`, each
 * function's `deno.lock`). Decision 010 keeps the edge-function pins per function rather
 * than in a shared import map so a function deploys and rolls back independently — which
 * means the version has several homes by design, and until GOO-471 nothing checked that
 * they agreed. This script is that check. It reads every home, and exits non-zero the
 * moment two of them disagree or one is missing.
 *
 * The monorepo app's package.json and lockfile are checked too. Dependencies remain
 * isolated; this guard enforces agreement without hoisting or sharing lockfiles.
 *
 * Wired into CI via scripts.yml (`node --test scripts/*.test.mjs`): the test file runs this
 * against the real tree, so a bump that misses a home fails the unfiltered ~50 ms job
 * rather than surfacing as a runtime mismatch between the worker and a function.
 *
 * USAGE
 *   node scripts/check-supabase-js-pins.mjs            # exit 0 = every pin agrees
 *   node scripts/check-supabase-js-pins.mjs --json     # machine-readable list of pins
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PACKAGE = '@supabase/supabase-js';
const NPM_SPECIFIER_PREFIX = `npm:${PACKAGE}@`;

/** Exact version from a worker-style package.json (`dependencies` first, then dev). */
export function packageJsonPin(text) {
  const pkg = JSON.parse(text);
  const spec = pkg.dependencies?.[PACKAGE] ?? pkg.devDependencies?.[PACKAGE] ?? null;
  return typeof spec === 'string' ? spec : null;
}

/** Version npm actually resolved, from a lockfile v2/v3 `packages` map. */
export function packageLockPin(text) {
  const lock = JSON.parse(text);
  const entry = lock.packages?.[`node_modules/${PACKAGE}`];
  return typeof entry?.version === 'string' ? entry.version : null;
}

/** Version named by a function's deno.json import map entry, or null if unpinned. */
export function denoJsonPin(text) {
  const cfg = JSON.parse(text);
  const spec = cfg.imports?.[PACKAGE];
  if (typeof spec !== 'string' || !spec.startsWith(NPM_SPECIFIER_PREFIX)) return null;
  const version = spec.slice(NPM_SPECIFIER_PREFIX.length);
  return version.length > 0 ? version : null;
}

/** Version a function's deno.lock froze for the npm specifier, or null. */
export function denoLockPin(text) {
  const lock = JSON.parse(text);
  const specifiers = lock.specifiers ?? {};
  const key = Object.keys(specifiers).find((k) => k.startsWith(NPM_SPECIFIER_PREFIX));
  if (!key) return null;
  const version = specifiers[key];
  return typeof version === 'string' && version.length > 0 ? version : null;
}

/**
 * Group pins by version. Returns [] when every present pin agrees; otherwise one row per
 * distinct version, so the failure message can name exactly which homes disagree.
 * A null version is reported as its own row — a missing pin is a disagreement too.
 */
export function findDisagreements(pins) {
  const byVersion = new Map();
  for (const { label, version } of pins) {
    const key = version ?? '(missing)';
    if (!byVersion.has(key)) byVersion.set(key, []);
    byVersion.get(key).push(label);
  }
  if (byVersion.size <= 1 && !byVersion.has('(missing)')) return [];
  return [...byVersion.entries()].map(([version, labels]) => ({ version, labels }));
}

/**
 * Every in-repo home of the pin, read from disk.
 *
 * A function directory is anything under supabase/functions/ that is deployable — it has an
 * index.ts and does not start with `_` (Supabase's convention for `_shared`-style helper
 * dirs, which are not deployed and inherit the importing function's config). For every such
 * function BOTH homes are recorded, deno.json and deno.lock, with `null` when the file is
 * absent: a new function that forgot its deno.json (and so would import an inline
 * `npm:…@X` or float) shows up as `(missing)` instead of silently not being a home at all.
 * The worker's two homes are likewise recorded as `null` rather than throwing when absent.
 */
export function collectRepoPins(root) {
  const readOrNull = (rel, reader) => {
    const abs = path.join(root, rel);
    return existsSync(abs) ? reader(readFileSync(abs, 'utf8')) : null;
  };
  const pins = [
    { label: '../apps/goodparts/package.json', version: readOrNull('../apps/goodparts/package.json', packageJsonPin) },
    { label: '../apps/goodparts/package-lock.json', version: readOrNull('../apps/goodparts/package-lock.json', packageLockPin) },
    { label: 'worker/package.json', version: readOrNull('worker/package.json', packageJsonPin) },
    { label: 'worker/package-lock.json', version: readOrNull('worker/package-lock.json', packageLockPin) },
  ];
  const fnRoot = path.join(root, 'supabase', 'functions');
  const fns = existsSync(fnRoot)
    ? readdirSync(fnRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
        .filter((d) => existsSync(path.join(fnRoot, d.name, 'index.ts')))
        .map((d) => d.name)
        .sort()
    : [];
  for (const fn of fns) {
    const cfg = path.join('supabase', 'functions', fn, 'deno.json');
    const lock = path.join('supabase', 'functions', fn, 'deno.lock');
    pins.push({ label: cfg, version: readOrNull(cfg, denoJsonPin) });
    pins.push({ label: lock, version: readOrNull(lock, denoLockPin) });
  }
  return pins;
}

export function formatReport(disagreements) {
  const lines = [`${PACKAGE} is pinned to more than one version:`];
  for (const { version, labels } of disagreements) {
    lines.push(`  ${version}`);
    for (const label of labels) lines.push(`    - ${label}`);
  }
  lines.push('Bump every home together (see scripts/check-supabase-js-pins.mjs header).');
  return lines.join('\n');
}

function main(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pins = collectRepoPins(root);
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(pins, null, 2)}\n`);
  }
  const disagreements = findDisagreements(pins);
  if (disagreements.length > 0) {
    process.stderr.write(`${formatReport(disagreements)}\n`);
    process.exit(1);
  }
  if (!argv.includes('--json')) {
    process.stdout.write(`${PACKAGE} ${pins[0]?.version ?? '(none)'} in all ${pins.length} homes.\n`);
  }
}

// Same run-directly idiom as the sibling check-* scripts.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
