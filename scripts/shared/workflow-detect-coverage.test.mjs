import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRepoPins } from './check-supabase-js-pins.mjs';
import {
  detectRuns,
  detectSteps,
  filterMatches,
  globToRegExp,
  readWorkflows,
  samplePath,
  triggerPaths,
} from './workflow-filters.mjs';

// GOO-886: a workflow runs a check only when BOTH its trigger's path filter and its in-job
// detect step admit the change. A path one admits and the other doesn't is a check that
// starts, skips every step and reports green. These tests hold the two gates together and
// pin the cross-surface files the tests read to both.

const here = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(here, '..');
const workflows = readWorkflows(path.resolve(here, '../../.github/workflows'));
const byName = Object.fromEntries(workflows.map((wf) => [wf.name, wf]));

/**
 * Files a workflow's checks read from outside the directories it obviously owns, with the
 * reader that makes each one an input. Each must start the workflow (both triggers' filters,
 * where it has them) and pass its detect step (where it has one). `job` names the detect
 * step's job for workflows with more than one.
 */
const KNOWN_INPUTS = [
  { workflow: 'backend-worker.yml', file: 'backend/supabase/manifests/recall-contract.json', readBy: 'worker recallContract.test.ts' },
  { workflow: 'backend-worker.yml', file: 'apps/goodparts/src/services/sentryScrub.ts', readBy: 'worker sentry-scrub.test.ts (GOO-865)' },
  { workflow: 'backend-worker.yml', file: 'apps/goodparts/src/services/sentryScrubPolicy.ts', readBy: 'worker sentry-scrub.test.ts (GOO-865)' },
  { workflow: 'backend-worker.yml', file: 'backend/supabase/migrations/20260806000004_seed_parts_corpus.sql', readBy: 'worker titan-similarity-thresholds.test.ts' },
  { workflow: 'backend-worker.yml', file: 'backend/supabase/migrations/20261008000700_encryption_expand.sql', readBy: 'worker sealing-columns.test.ts' },
  { workflow: 'backend-worker.yml', file: 'packages/crisis-signal/index.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker.yml', file: 'packages/crisis-signal/part-terms.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker.yml', file: 'scripts/sync-crisis-signal.mjs', readBy: 'Check generated crisis signal' },
  { workflow: 'becomingone.yml', file: 'apps/goodparts/src/services/sentryScrub.ts', readBy: 'BecomingOne scrubber parity (BOI-25)' },
  { workflow: 'becomingone.yml', file: 'apps/goodparts/src/services/sentryScrubPolicy.ts', readBy: 'BecomingOne scrubber parity (BOI-25)' },
  { workflow: 'becomingone.yml', file: 'scripts/check-licenses.mjs', readBy: 'mobile-notices.mjs' },
  { workflow: 'becomingone.yml', file: 'scripts/generate-notices.mjs', readBy: 'mobile-notices.mjs' },
  { workflow: 'simplerituals.yml', file: 'apps/goodparts/src/services/sentryScrub.ts', readBy: 'Simple Rituals scrubber parity' },
  { workflow: 'simplerituals.yml', file: 'apps/goodparts/src/services/sentryScrubPolicy.ts', readBy: 'Simple Rituals scrubber parity' },
  { workflow: 'simplerituals.yml', file: 'biome.json', readBy: 'npm run lint (root Biome config)' },
  { workflow: 'simplerituals.yml', file: '.gitignore', readBy: 'npm run lint (biome.json vcs.useIgnoreFile)' },
  { workflow: 'simplerituals.yml', file: 'packages/test-lab-device/index.ts', readBy: 'sync-test-lab-device.mjs --check (GOO-1112)' },
  { workflow: 'simplerituals.yml', file: 'scripts/sync-test-lab-device.mjs', readBy: 'Check generated Test Lab detector' },
  { workflow: 'simplerituals.yml', file: 'apps/goodparts/src/services/testLabDevice.ts', readBy: 'sync-test-lab-device.mjs --check (GOO-1112)' },
  { workflow: 'roster.yml', file: 'biome.json', readBy: 'npm run lint (root Biome config)' },
  { workflow: 'roster.yml', file: '.gitignore', readBy: 'npm run lint (biome.json vcs.useIgnoreFile)' },
  { workflow: 'roster.yml', file: 'scripts/fingerprint-floors.json', readBy: 'check-fingerprint.mjs roster (goodparts-6kx)' },
  { workflow: 'roster.yml', file: 'apps/roster/package-lock.json', readBy: 'npm ci' },
  { workflow: 'meditation-pipeline-tests.yml', file: 'backend/firebase/firebase.json', readBy: 'test_static_catalog.py (shanks-content Hosting site)' },
  { workflow: 'meditation-pipeline-tests.yml', file: 'tools/meditation-pipeline/requirements.in', readBy: 'test_vad.py (lock covers requirements.in)' },
  { workflow: 'meditation-pipeline-tests.yml', file: 'tools/meditation-pipeline/requirements.txt', readBy: 'test_vad.py (lock covers requirements.in)' },
  { workflow: 'backend-scripts.yml', file: '.github/dependabot.yml', readBy: 'check-supabase-js-pins' },
  { workflow: 'backend-scripts.yml', file: 'backend/supabase/config.toml', readBy: 'check-auth-config.test (GOO-828)' },
  { workflow: 'backend-scripts.yml', file: 'backend/supabase/manifests/auth-config-drift.json', readBy: 'check-auth-drift.test (GOO-922)' },
  { workflow: 'backend-scripts.yml', file: '.github/workflows/ci.yml', readBy: 'check-supabase-js-pins.test' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts/src/services/admit-rejection-codes.json', readBy: 'admit-manifest-copy.test' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts/src/services/analysis-error-codes.json', readBy: 'analysis-error-codes.test (GOO-1039)' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts/src/data/seed-prompt-hints.json', readBy: 'seed-prompt-hints.test (GOO-1137)' },
  { workflow: 'backend-scripts.yml', file: 'backend/worker/src/posthog-erasure.ts', readBy: 'disclosure-claims.test (GOO-862)' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts/src/services/sentryUser.ts', readBy: 'disclosure-claims.test (GOO-1016)' },
  { workflow: 'backend-scripts.yml', file: 'backend/worker/src/pipeline.ts', readBy: 'disclosure-claims.test (GOO-1016)' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts/src/services/posthogConfig.ts', readBy: 'disclosure-claims.test (GOO-862)' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts/eas.json', readBy: 'disclosure-claims.test (GOO-862)' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts-web/src/app/mcp/route.ts', readBy: 'disclosure-claims.test (GOO-862, goodparts-suaz)' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts-web/src/app/.well-known/oauth-protected-resource/route.ts', readBy: 'disclosure-claims.test (GOO-862)' },
  { workflow: 'backend-scripts.yml', file: 'apps/goodparts-web/GOO-654-LAUNCH.md', readBy: 'remove-person-runbook-copy.test (GOO-1040)' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/worker/src/crisisSignal.ts', readBy: 'Check generated crisis signal' },
  { workflow: 'ci.yml', job: 'ci', file: 'packages/crisis-signal/index.ts', readBy: 'Check generated crisis signal' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/worker/src/entry-stage-keys.ts', readBy: 'generate-app-contracts --check' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/supabase/manifests/admit-rejection-codes.json', readBy: 'generate-app-contracts --check' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/supabase/manifests/recall-contract.json', readBy: 'generate-app-contracts --check' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/supabase/manifests/analysis-error-codes.json', readBy: 'generate-app-contracts --check (GOO-1039)' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/worker/src/analysis-error-codes.ts', readBy: 'generate-app-contracts --check (GOO-1039)' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/supabase/manifests/seed-prompt-hints.json', readBy: 'generate-app-contracts --check (GOO-1137)' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/worker/src/seed-prompt-hints.ts', readBy: 'generate-app-contracts --check (GOO-1137)' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/worker/src/stages/insight-gate.ts', readBy: 'generate-app-contracts --check (GOO-1007)' },
  { workflow: 'ci.yml', job: 'ci', file: 'backend/supabase/migrations/20260101000000_example.sql', readBy: 'live-schema checks' },
  // The required job's own inputs: a bad edit to `ignore` would silently skip the app suite.
  { workflow: 'ci.yml', job: 'ci', file: 'apps/goodparts/src/x.ts', readBy: 'app typecheck, tests and bundle' },
  { workflow: 'ci.yml', job: 'ci', file: 'apps/goodparts/package.json', readBy: 'npm ci' },
  { workflow: 'ci.yml', job: 'ci', file: 'apps/goodparts/package-lock.json', readBy: 'npm ci' },
  { workflow: 'ci.yml', job: 'ci', file: '.github/workflows/ci.yml', readBy: 'the job itself' },
  { workflow: 'ci.yml', job: 'ci', file: 'scripts/sync-crisis-signal.mjs', readBy: 'Check generated crisis signal' },
  { workflow: 'ci.yml', job: 'ci', file: 'packages/test-lab-device/index.ts', readBy: 'Check generated Test Lab detector (GOO-1112)' },
  { workflow: 'ci.yml', job: 'ci', file: 'apps/simplerituals/src/observability/testLabDevice.ts', readBy: 'Check generated Test Lab detector (GOO-1112)' },
  { workflow: 'ci.yml', job: 'ci', file: 'scripts/sync-test-lab-device.mjs', readBy: 'Check generated Test Lab detector (GOO-1112)' },
  { workflow: 'ci.yml', job: 'ci', file: 'scripts/generate-notices.mjs', readBy: 'Check third-party notices are current' },
  { workflow: 'ci.yml', job: 'ci', file: 'scripts/mobile-notices.mjs', readBy: 'Check third-party notices are current' },
  // The Roster's required run rides the same job on its own `roster` output (goodparts-n93u).
  { workflow: 'ci.yml', job: 'ci', file: 'apps/roster/src/x.ts', readBy: 'Roster typecheck and tests' },
  { workflow: 'ci.yml', job: 'ci', file: 'apps/roster/package.json', readBy: 'Roster npm ci' },
  { workflow: 'ci.yml', job: 'ci', file: 'apps/roster/package-lock.json', readBy: 'Roster npm ci' },
  { workflow: 'ci.yml', job: 'ci', file: 'apps/roster/tsconfig.json', readBy: 'Roster typecheck' },
  { workflow: 'ci.yml', job: 'ci', file: 'apps/roster/vitest.config.ts', readBy: 'Roster tests' },
  { workflow: 'ci.yml', job: 'ci', file: 'scripts/check-name-denylist.mjs', readBy: 'Roster seed-pack.test.ts (Copilot on #1437)' },
  { workflow: 'ci.yml', job: 'ci', file: 'scripts/name-denylist.json', readBy: 'Roster seed-pack.test.ts (Copilot on #1437)' },
  { workflow: 'ci.yml', job: 'deps', file: 'apps/goodparts/package.json', readBy: 'dependency-bump check' },
  { workflow: 'ci.yml', job: 'deps', file: 'apps/goodparts/package-lock.json', readBy: 'dependency-bump check' },
  { workflow: 'ci.yml', job: 'deps', file: 'apps/goodparts/.npmrc', readBy: 'npm ci' },
  { workflow: 'ci.yml', job: 'deps', file: 'apps/goodparts/scripts/check-dependency-bump.mjs', readBy: 'dependency-bump check' },
  { workflow: 'ci.yml', job: 'deps', file: 'apps/goodparts/scripts/check-dependency-bump.test.mjs', readBy: 'Test the dependency gate (goodparts-8yb)' },
  { workflow: 'ci.yml', job: 'deps', file: 'package.json', readBy: 'npm ci resolves upward' },
  { workflow: 'ci.yml', job: 'deps', file: '.github/workflows/ci.yml', readBy: 'the job itself' },
  { workflow: 'goodparts-web.yml', file: 'backend/worker/src/push.ts', readBy: 'help-articles.test.ts (GOO-576)' },
  { workflow: 'goodparts-web.yml', file: 'apps/goodparts/src/data/appStance.ts', readBy: 'help-articles.test.ts (GOO-576)' },
  { workflow: 'goodparts-web.yml', file: 'apps/goodparts/src/data/insight-eligibility.ts', readBy: 'help-articles.test.ts (GOO-1007)' },
  { workflow: 'goodparts-web.yml', file: 'apps/goodparts/app/_layout.tsx', readBy: 'help-articles.test.ts (GOO-576)' },
  { workflow: 'goodparts-web.yml', file: 'backend/supabase/migrations/20260917000003_mcp_entry_read_budget.sql', readBy: 'mcp-disclosure.test.ts' },
  { workflow: 'goodparts-web.yml', file: 'backend/supabase/manifests/consent-disclosures.json', readBy: 'sharing-consent.test.ts (GOO-917)' },
  { workflow: 'goodparts-web.yml', file: 'backend/worker/src/sealing/columns.ts', readBy: 'connector-plaintext-guard.test.ts (GOO-1036)' },
  { workflow: 'backend-worker.yml', file: 'apps/goodparts/src/services/crisisSignal.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker.yml', file: 'apps/goodparts/src/services/partCrisisTerms.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker-integration.yml', file: 'apps/goodparts/src/services/crisisSignal.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker-integration.yml', file: 'apps/goodparts/src/services/partCrisisTerms.ts', readBy: 'sync-crisis-signal.mjs --check' },
];

/** Problems with `file` as an input of `workflow` (and of `job`'s detect step, if named). */
function admissionProblems({ workflow, job, file }) {
  const wf = byName[workflow];
  if (!wf) return [`${workflow} does not exist`];
  const problems = [];
  for (const [trigger, patterns] of Object.entries(wf.paths)) {
    if (patterns && !filterMatches(patterns, file)) problems.push(`${workflow} ${trigger} filter misses ${file}`);
  }
  for (const step of wf.detects.filter((d) => !job || d.job === job)) {
    if (!detectRuns(step, file)) problems.push(`${workflow} ${step.job} detect step skips ${file}`);
  }
  return problems;
}

test('glob reader follows GitHub filter semantics', () => {
  assert.ok(globToRegExp('backend/worker/**').test('backend/worker/src/a.ts'));
  assert.ok(globToRegExp('scripts/*-sweep.json').test('scripts/npm-sweep.json'));
  assert.ok(!globToRegExp('scripts/*-sweep.json').test('scripts/a/b-sweep.json'));
  assert.ok(globToRegExp('**/.gitignore').test('.gitignore'));
  assert.ok(globToRegExp('**/.gitignore').test('apps/x/.gitignore'));
  assert.ok(globToRegExp('apps/*/supabase/migrations/**').test('apps/becomingone/supabase/migrations/1.sql'));
  assert.ok(globToRegExp('apps/goodparts-web/src/app/(marketing)/privacy/page.tsx')
    .test('apps/goodparts-web/src/app/(marketing)/privacy/page.tsx'));
  assert.throws(() => globToRegExp('a/b?.ts'), /Unsupported/);
  const ordered = ['apps/x/**', '!apps/x/context/**'];
  assert.ok(filterMatches(ordered, 'apps/x/src/a.ts'));
  assert.ok(!filterMatches(ordered, 'apps/x/context/a.md'));
  assert.equal(samplePath('scripts/*-sweep.json'), 'scripts/x-sweep.json');
});

test('trigger and detect readers parse the shapes the workflows use', () => {
  const text = [
    'on:',
    '  pull_request:',
    '    paths:',
    '      # comment',
    '      - "a/**"',
    '      - b.yml',
    '  push:',
    '    branches:',
    '      - main',
    'jobs:',
    '  build:',
    '    steps:',
    '      - name: Detect',
    '        id: changes',
    '        run: |',
    "          own='^(a/|b\\.yml$)'",
    '      - name: Next',
    "        run: x='not/this'",
  ].join('\n');
  assert.deepEqual(triggerPaths(text), { pull_request: ['a/**', 'b.yml'], push: null });
  const [step] = detectSteps(text);
  assert.equal(step.job, 'build');
  assert.deepEqual(Object.keys(step.patterns), ['own']);
  assert.ok(detectRuns(step, 'b.yml'));
  assert.ok(!detectRuns(step, 'c.yml'));
  assert.ok(detectRuns({ patterns: { ignore: /^docs\//, authority: /^docs\/keep$/ } }, 'docs/keep'));
  assert.ok(!detectRuns({ patterns: { ignore: /^docs\//, authority: /^docs\/keep$/ } }, 'docs/other'));
  assert.throws(() => triggerPaths('on:\n  push:\n    paths-ignore:\n      - x\n'), /paths-ignore/);
  assert.throws(() => triggerPaths('on: [push]\n'), /Flow-style/);
  assert.throws(() => triggerPaths('on:\n  pull_request: {paths: [a]}\n'), /Flow-style/);
  assert.throws(() => triggerPaths('on:\n  push:\n    paths: [a]\n'), /Flow-style/);
  const job = (body) => ['jobs:', '  build:', '    steps:', ...body].join('\n');
  assert.throws(
    () => detectSteps(job(['      - id: changes', '        run: |', '          own="^a/"'])),
    /Unreadable detect pattern/,
  );
  assert.throws(
    () => detectSteps(job(['      - id: detect', '        run: echo "run=false" >> "$GITHUB_OUTPUT"'])),
    /without an `id: changes` step/,
  );
});

test('the readers find the gates this guard depends on', () => {
  // A reader regression must fail here, not quietly turn every assertion below vacuous.
  assert.deepEqual(byName['backend-worker.yml'].detects.map((d) => d.job), ['worker']);
  assert.deepEqual(byName['becomingone.yml'].detects.map((d) => d.job), ['ci']);
  assert.deepEqual(byName['ci.yml'].detects.map((d) => d.job), ['ci', 'deps']);
  assert.ok(byName['ci.yml'].detects[0].patterns.ignore, 'ci job detect has an ignore list');
  for (const name of ['backend-scripts.yml', 'backend-worker.yml', 'becomingone.yml', 'meditation-pipeline-tests.yml', 'meditation-pipeline.yml', 'roster.yml', 'shanks-web.yml', 'simplerituals.yml']) {
    assert.ok(byName[name].paths.pull_request?.length > 0, `${name} has a pull_request filter`);
  }
});

test('every path-filtered workflow keeps its two triggers\' filters identical', () => {
  for (const wf of workflows) {
    const { pull_request: pr, push } = wf.paths;
    // Skip only workflows with no paths filter on either trigger: a filter on one trigger and
    // a missing or unfiltered other trigger is exactly the divergence this checks for.
    if (!Array.isArray(pr) && !Array.isArray(push)) continue;
    assert.deepEqual(pr, push, `${wf.name}: pull_request and push paths differ`);
  }
});

test('every path filter entry passes its workflow\'s detect step', () => {
  // The filter starts the workflow on these paths; a detect step that then skips them
  // turns the run into a green no-op (backend-worker.yml missed two, GOO-886).
  const problems = [];
  for (const wf of workflows) {
    const filter = wf.paths.pull_request;
    if (!filter) continue;
    for (const step of wf.detects) {
      for (const entry of filter.filter((p) => !p.startsWith('!'))) {
        if (!detectRuns(step, samplePath(entry))) {
          problems.push(`${wf.name} ${step.job}: filter entry "${entry}" is skipped by the detect step`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('known cross-surface inputs start their workflow and pass its detect step', () => {
  assert.deepEqual(KNOWN_INPUTS.flatMap(admissionProblems), []);
});

test('the ci job skips paths the app never reads', () => {
  // A PR touching only these ran the full app suite on the self-hosted pool (GOO-889).
  const [ci] = byName['ci.yml'].detects;
  for (const file of [
    'tools/meditation-pipeline/publish.py',
    'tools/meditation-pipeline/requirements.txt',
    '.github/workflows/meditation-pipeline.yml',
    '.github/workflows/meditation-pipeline-tests.yml',
    '.github/workflows/copilot-code-review.yml',
    'apps/shanks-web/src/app/page.tsx',
    '.github/workflows/shanks-web.yml',
    // The Roster's own workflow is still not a GoodParts input (goodparts-024).
    '.github/workflows/roster.yml',
  ]) {
    assert.ok(!detectRuns(ci, file), `ci detect step runs for ${file}`);
  }
});

test('the ci job runs the Roster steps, not the app suite, on Roster paths', () => {
  // goodparts-n93u: the Roster's typecheck and tests sit inside the required job on a second
  // output. Its paths must stay on the app suite's ignore list (a Roster PR must not pay the
  // 7 to 20 minute GoodParts run) and be admitted by the `roster` pattern alone, or a broken
  // Roster type merges green again as on 2026-11-06.
  const [ci] = byName['ci.yml'].detects;
  assert.ok(ci.patterns.roster, 'ci job detect has a roster pattern');
  for (const file of ['apps/roster/App.tsx', 'apps/roster/package.json', 'apps/roster/src/store/roster-store.ts']) {
    assert.ok(ci.patterns.ignore.test(file), `app suite skips ${file}`);
    assert.ok(ci.patterns.roster.test(file), `Roster steps run for ${file}`);
    assert.ok(detectRuns(ci, file), `ci detect step admits ${file}`);
  }
  assert.ok(ci.patterns.roster.test('.github/workflows/ci.yml'), 'the job itself is a Roster input');
  for (const file of ['scripts/check-name-denylist.mjs', 'scripts/name-denylist.json']) {
    assert.ok(ci.patterns.ignore.test(file) && ci.patterns.roster.test(file), `the seed-pack test reads ${file}`);
  }
  for (const file of ['apps/goodparts/src/x.ts', '.github/workflows/roster.yml', 'backend/worker/src/x.ts']) {
    assert.ok(!ci.patterns.roster.test(file), `Roster steps skip ${file}`);
  }
});

test('every supabase-js pin home starts the Scripts workflow', () => {
  // check-supabase-js-pins reads each of these; a home added to the check but not the
  // filter (Simple Rituals, after Dependabot #709) never reruns the check on its own bump.
  const homes = collectRepoPins(backendRoot).map(({ label }) => path.relative(
    path.resolve(backendRoot, '..'),
    path.resolve(backendRoot, label),
  ));
  assert.ok(homes.includes('apps/simplerituals/package.json'), 'pin homes resolved from the repo root');
  const problems = homes.flatMap((file) => admissionProblems({ workflow: 'backend-scripts.yml', file }));
  assert.deepEqual(problems, []);
});

test('the Scripts workflow runs when any workflow file changes', () => {
  // This guard lives in backend/scripts; it must run on the PRs that can break it.
  for (const name of workflows.map((wf) => wf.name)) {
    assert.deepEqual(
      admissionProblems({ workflow: 'backend-scripts.yml', file: `.github/workflows/${name}` }),
      [],
    );
  }
});
