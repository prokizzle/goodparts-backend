import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const workflows = readWorkflows(path.resolve(here, '../../.github/workflows'));
const byName = Object.fromEntries(workflows.map((wf) => [wf.name, wf]));

/**
 * Files a workflow's checks read from outside the directories it obviously owns, with the
 * reader that makes each one an input. Each must start the workflow (both triggers' filters,
 * where it has them) and pass its detect step (where it has one). `job` names the detect
 * step's job for workflows with more than one.
 *
 * The monorepo's list also held the apps' inputs. Those workflows moved to the app
 * repositories; the backend tests that read an app copy skip in CI here (paths.mjs).
 */
const KNOWN_INPUTS = [
  { workflow: 'backend-worker.yml', file: 'supabase/manifests/recall-contract.json', readBy: 'worker recallContract.test.ts' },
  { workflow: 'backend-worker.yml', file: 'supabase/migrations/20260806000004_seed_parts_corpus.sql', readBy: 'worker titan-similarity-thresholds.test.ts' },
  { workflow: 'backend-worker.yml', file: 'supabase/migrations/20261008000700_encryption_expand.sql', readBy: 'worker sealing-columns.test.ts' },
  { workflow: 'backend-worker.yml', file: 'supabase/tests/realtime_sealed_columns_test.sql', readBy: 'worker sealing-columns.test.ts' },
  { workflow: 'backend-worker.yml', file: 'supabase/functions/transcribe/handler.ts', readBy: 'worker privacy and provider-discard contract tests (GOO-390)' },
  { workflow: 'backend-worker.yml', file: 'packages/crisis-signal/index.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker.yml', file: 'packages/crisis-signal/part-terms.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker.yml', file: 'scripts/shared/sync-crisis-signal.mjs', readBy: 'Check generated crisis signal' },
  { workflow: 'backend-worker.yml', file: 'scripts/shared/paths.mjs', readBy: 'sync-crisis-signal.mjs' },
  { workflow: 'backend-worker-integration.yml', file: 'packages/crisis-signal/index.ts', readBy: 'sync-crisis-signal.mjs --check' },
  { workflow: 'backend-worker-integration.yml', file: 'scripts/shared/sync-crisis-signal.mjs', readBy: 'Check generated crisis signal' },
  { workflow: 'backend-worker-integration.yml', file: 'supabase/migrations/20260101000000_example.sql', readBy: 'the live schema the queries run against' },
  { workflow: 'backend-worker-integration.yml', file: 'supabase/config.toml', readBy: 'supabase db start' },
  { workflow: 'backend-pgtap.yml', file: 'supabase/config.toml', readBy: 'supabase db start' },
  { workflow: 'backend-edge-functions.yml', file: 'supabase/manifests/recall-contract.json', readBy: 'recall-answer imports its generated copy (GOO-788)' },
  { workflow: 'backend-migration-lint.yml', file: '.squawk.toml', readBy: 'squawk --config' },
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
  for (const name of ['backend-edge-functions.yml', 'backend-firebase.yml', 'backend-migration-lint.yml', 'backend-pgtap.yml', 'backend-worker.yml', 'backend-worker-integration.yml']) {
    assert.ok(byName[name]?.paths.pull_request?.length > 0, `${name} has a pull_request filter`);
  }
  // No workflow here has an in-job detect step today; detectSteps is still exercised above.
  assert.deepEqual(workflows.flatMap((wf) => wf.detects.map((d) => `${wf.name} ${d.job}`)), []);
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

test('the required ci workflow runs on every pull request and every push to main', () => {
  // The required check must never be skipped by a filter: a skipped required check never
  // reports, and GitHub holds the merge.
  const ci = byName['ci.yml'];
  assert.ok(ci, 'ci.yml exists');
  assert.deepEqual(ci.paths, { pull_request: null, push: null });
  assert.deepEqual(byName['lint-workflows.yml']?.paths, { pull_request: null, push: null });
});
