#!/usr/bin/env node
/**
 * Asserts that every pin of `@supabase/supabase-js` names the same version.
 *
 * The client library is pinned exactly across the apps, worker and edge functions, on purpose:
 *
 *   worker/package.json                      "@supabase/supabase-js": "2.117.3"   (exact)
 *   supabase/functions/<fn>/deno.json         "npm:@supabase/supabase-js@2.117.3"
 *   goodparts/package.json                   "@supabase/supabase-js": "2.117.3"   (exact, sibling)
 *   becomingone/package.json                 "@supabase/supabase-js": "2.117.3"   (exact, sibling)
 *   shanks-awareness/package.json            "@supabase/supabase-js": "2.117.3"   (exact, sibling)
 *   simplerituals/package.json               "@supabase/supabase-js": "2.117.3"   (exact, sibling)
 *
 * The worker and the edge functions are in this repository and are always checked. The apps
 * were under apps/ in the monorepo and are separate repositories now; each one is checked when
 * its checkout sits in the apps root (GOODPARTS_APPS_ROOT, else the directory holding this
 * repository; see paths.mjs) and is left out otherwise.
 *
 * plus the lockfiles that freeze each of those (each `package-lock.json`, each
 * function's `deno.lock`). Decision 010 keeps the edge-function pins per function rather
 * than in a shared import map so a function deploys and rolls back independently — which
 * means the version has several homes by design, and until GOO-471 nothing checked that
 * they agreed. This script is that check. It reads every home, and exits non-zero the
 * moment two of them disagree or one is missing.
 *
 * goodparts-web was a home (GOO-793) until goodparts-suaz made it a closed page with no Supabase
 * client. Every package.json home
 * must be an EXACT version; a range reads as
 * `range <spec>` and fails the check even when its lockfile happens to agree. Dependencies
 * remain isolated; this guard enforces agreement without hoisting or sharing lockfiles.
 *
 * Dependabot must not move a home on its own either: each Dependabot entry for a directory
 * holding a package.json home ignores the package at `versions: [">= 0"]`, which holds for
 * security updates as well as version updates (`dependabotGaps`, GOO-793).
 *
 * Edge functions are enumerated from supabase/functions/, not listed, so a new function
 * (recall-answer was the fourth) is a home the moment it has an index.ts.
 *
 * At 2.117.3 since GOO-1080 (2026-10-12), which ended the GOO-793 hold at 2.116.0. The app
 * bump moves the Expo fingerprint (lockfile package@version feeds the bundled-license-notices
 * extraSource), so a bump waits for a store build or an advisory, and moves every home in one
 * PR. Decision 001 (context/decisions/001-tech-stack.md) records both.
 *
 * Wired into the REQUIRED `ci` job in .github/workflows/ci.yml, which runs this test file and
 * then this script on every PR with no skip condition. A bump that misses a home therefore
 * blocks the merge instead of surfacing as a runtime mismatch between the worker and a
 * function. The test file runs this against the real tree. CI checks out this repository
 * alone, so there it covers the worker and the edge functions; run it locally with the app
 * checkouts beside this one before a bump.
 *
 * USAGE
 *   node scripts/shared/check-supabase-js-pins.mjs            # exit 0 = every pin agrees
 *   node scripts/shared/check-supabase-js-pins.mjs --json     # machine-readable list of pins
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { APPS_ROOT, REPO_ROOT } from './paths.mjs';

export const PACKAGE = '@supabase/supabase-js';
const NPM_SPECIFIER_PREFIX = `npm:${PACKAGE}@`;

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Exact version from a package.json (`dependencies` first, then dev). A non-exact spec
 * (`^2.112.1`, `~2.116.0`, `latest`) comes back as `range <spec>`, so it can never agree
 * with an exact pin — a range lets the next install, or a grouped Dependabot PR, move that
 * one home on its own (GOO-793).
 */
export function packageJsonPin(text) {
  const pkg = JSON.parse(text);
  const spec = pkg.dependencies?.[PACKAGE] ?? pkg.devDependencies?.[PACKAGE] ?? null;
  if (typeof spec !== 'string') return null;
  return EXACT_VERSION.test(spec) ? spec : `range ${spec}`;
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
export function collectRepoPins(root, { appsRoot = null } = {}) {
  const readOrNull = (base, rel, reader) => {
    const abs = path.join(base, rel);
    return existsSync(abs) ? reader(readFileSync(abs, 'utf8')) : null;
  };
  const pins = [];
  // The app homes, each only when its sibling checkout is in appsRoot. The meditation apps
  // joined the exact pin in GOO-795; Shanks bundles BecomingOne's Supabase code, so the two
  // must also agree with each other. Simple Rituals joined after Dependabot #709 bumped its
  // caret range alone past the hold. The Roster is not a home: v1 has no backend and ships no
  // supabase-js (Roster decision 007, goodparts-cdd9).
  for (const app of appsRoot ? APP_HOMES : []) {
    if (!existsSync(path.join(appsRoot, app, 'package.json'))) continue;
    for (const [file, reader] of [['package.json', packageJsonPin], ['package-lock.json', packageLockPin]]) {
      const rel = path.join(app, file);
      pins.push({ label: rel, version: readOrNull(appsRoot, rel, reader) });
    }
  }
  pins.push(
    { label: 'worker/package.json', version: readOrNull(root, 'worker/package.json', packageJsonPin) },
    { label: 'worker/package-lock.json', version: readOrNull(root, 'worker/package-lock.json', packageLockPin) },
  );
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
    pins.push({ label: cfg, version: readOrNull(root, cfg, denoJsonPin) });
    pins.push({ label: lock, version: readOrNull(root, lock, denoLockPin) });
  }
  return pins;
}

/**
 * Dependabot directories that hold a package.json home of the pin. Each must ignore the
 * package outright. Otherwise its weekly grouped PR, or a grouped security PR, moves that
 * one home alone (GOO-793). A directory with no Dependabot entry passes. The worker has an
 * entry for security updates only, so it needs the ignore as well. Each app repository keeps
 * its own dependabot.yml, which this repository cannot see.
 */
export const DEPENDABOT_HOMES = ['/worker'];

/** Sibling app repositories that pin the package; see collectRepoPins. */
export const APP_HOMES = ['goodparts', 'becomingone', 'shanks-awareness', 'simplerituals'];

/** Splits dependabot.yml into its `updates:` entries, keyed by `directory`. No YAML dep. */
function dependabotEntries(text) {
  const entries = new Map();
  let current = null;
  for (const line of text.split('\n')) {
    if (/^\s*#/.test(line) || line.trim() === '') continue;
    if (/^ {2}- package-ecosystem:/.test(line)) {
      current = [];
      continue;
    }
    if (current === null) continue;
    const dir = line.match(/^ {4}directory:\s*["']?([^"'\s]+)["']?\s*$/);
    if (dir) entries.set(dir[1], current);
    else current.push(line);
  }
  return entries;
}

/**
 * True when an entry's lines ignore PACKAGE at every version, spelled `versions: [">= 0"]`.
 *
 * Explicit, not a bare `dependency-name`, because the ignore must hold for security updates
 * too. In a security job dependabot-core applies only an ignore's version ranges: it drops
 * `update-types`, and a bare name blocks nothing unless GitHub's service expands it to
 * `>= 0` first, which the open-source code does not show. An `update-types`-scoped ignore
 * was already a gap for version updates.
 */
const ALL_VERSIONS = /^\s+versions:\s*\[\s*["']>=\s*0["']\s*\]\s*$/;
function ignoresOutright(lines) {
  const target = `- dependency-name: "${PACKAGE}"`;
  return lines.some((line, i) => line.trim() === target && ALL_VERSIONS.test(lines[i + 1] ?? ''));
}

/** Directories among `homes` whose Dependabot entry would bump PACKAGE. [] when none. */
export function dependabotGaps(text, homes) {
  const entries = dependabotEntries(text);
  return homes.filter((home) => entries.has(home) && !ignoresOutright(entries.get(home)));
}

export function formatReport(disagreements) {
  const lines = [`${PACKAGE} is pinned to more than one version:`];
  for (const { version, labels } of disagreements) {
    lines.push(`  ${version}`);
    for (const label of labels) lines.push(`    - ${label}`);
  }
  lines.push('Bump every home together (see scripts/shared/check-supabase-js-pins.mjs header).');
  return lines.join('\n');
}

function main(argv) {
  const root = REPO_ROOT;
  const pins = collectRepoPins(root, { appsRoot: APPS_ROOT });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(pins, null, 2)}\n`);
  }
  const disagreements = findDisagreements(pins);
  if (disagreements.length > 0) {
    process.stderr.write(`${formatReport(disagreements)}\n`);
    process.exit(1);
  }
  const dependabotPath = path.join(root, '.github', 'dependabot.yml');
  const gaps = existsSync(dependabotPath) ? dependabotGaps(readFileSync(dependabotPath, 'utf8'), DEPENDABOT_HOMES) : [];
  if (gaps.length > 0) {
    process.stderr.write(`.github/dependabot.yml would bump ${PACKAGE} alone in: ${gaps.join(', ')}. Ignore it there with versions: [">= 0"].\n`);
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
