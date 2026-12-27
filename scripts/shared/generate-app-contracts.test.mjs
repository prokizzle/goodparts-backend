import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateAppContracts } from './generate-app-contracts.mjs';
import { appUrl, skipUnlessApps } from './paths.mjs';

// Paths below keep the monorepo spelling the generator uses for its outputs: backend/<x> is this
// repository and apps/<app>/<x> a sibling app checkout (paths.mjs).

// Checks the in-repo outputs always, and the goodparts app's when it is checked out beside this.
test('committed app contracts match their backend sources', () => {
  generateAppContracts(true);
});

test('the app copy of the insights eligibility bar carries the worker values', { skip: skipUnlessApps('goodparts') }, async () => {
  const { SYNTHESIS_CADENCE } = await import('../../worker/src/stages/insight-gate.ts');
  const { INSIGHT_ELIGIBILITY } = await import(appUrl('goodparts', 'src/data/insight-eligibility.ts').href);
  assert.deepEqual({ ...INSIGHT_ELIGIBILITY }, { ...SYNTHESIS_CADENCE.eligibility });
  assert.deepEqual({ ...INSIGHT_ELIGIBILITY }, { minTakes: 6, minDistinctDays: 3, minSpanDays: 7 });
});

test('generation refreshes both contracts; check detects drift without rewriting it', () => {
  // A temp apps root holding this repository (as backend/) and the goodparts app beside it.
  const root = mkdtempSync(join(tmpdir(), 'app-contracts-'));
  // Where each monorepo-spelled path lives in the temp layout.
  const at = (path) => (path.startsWith('apps/') ? path.slice('apps/'.length)
    : path.startsWith('backend/') ? path : `backend/${path}`);
  const manifest = 'apps/goodparts/src/services/admit-rejection-codes.json';
  const stages = 'apps/goodparts/src/data/entry-stage-keys.ts';
  const prompts = 'apps/goodparts/src/data/unblending-prompts.json';
  const recallApp = 'apps/goodparts/src/services/recall-contract.json';
  const recallFunction = 'backend/supabase/functions/recall-answer/recall-contract.json';
  const deletionScope = 'apps/goodparts/src/data/account-deletion-scope.json';
  const consentDisclosures = 'apps/goodparts/src/services/consent-disclosures.json';
  const eligibility = 'apps/goodparts/src/data/insight-eligibility.ts';
  const analysisErrorsApp = 'apps/goodparts/src/services/analysis-error-codes.json';
  const analysisErrorsWorker = 'backend/worker/src/analysis-error-codes.ts';
  const seedHintsApp = 'apps/goodparts/src/data/seed-prompt-hints.json';
  const seedHintsWorker = 'backend/worker/src/seed-prompt-hints.ts';
  const detectPromptApp = 'apps/roster/src/extract/detect-persons-prompt.ts';
  try {
    for (const path of [
      'scripts/shared/generate-app-contracts.mjs',
      'scripts/shared/paths.mjs',
      'backend/worker/src/entry-stage-keys.ts',
      'backend/supabase/manifests/admit-rejection-codes.json',
      'backend/supabase/manifests/unblending-prompts.json',
      'backend/supabase/manifests/recall-contract.json',
      'backend/supabase/manifests/account-deletion-scope.json',
      'backend/supabase/manifests/consent-disclosures.json',
      'backend/worker/src/stages/insight-gate.ts',
      'backend/supabase/manifests/analysis-error-codes.json',
      'backend/supabase/manifests/seed-prompt-hints.json',
      manifest, stages, prompts, recallApp, recallFunction, deletionScope, consentDisclosures,
      eligibility, analysisErrorsApp, analysisErrorsWorker, seedHintsApp, seedHintsWorker,
    ]) {
      const source = path.startsWith('apps/')
        ? appUrl(path.split('/')[1], path.split('/').slice(2).join('/'))
        : new URL(`../../${path.replace(/^backend\//, '')}`, import.meta.url);
      mkdirSync(dirname(join(root, at(path))), { recursive: true });
      // Without the app checkout its copies start empty; the first run below rewrites them.
      if (path.startsWith('apps/') && !existsSync(source)) writeFileSync(join(root, at(path)), '');
      else copyFileSync(source, join(root, at(path)));
    }
    writeFileSync(join(root, 'goodparts/package.json'), '{}\n');
    const run = (...args) => spawnSync(process.execPath,
      [join(root, 'backend/scripts/shared/generate-app-contracts.mjs'), ...args],
      { cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, GOODPARTS_APPS_ROOT: root } });
    // Bring app copies in line first, so a missing sibling checkout does not fail the steps below.
    assert.equal(run().status, 0);
    // A changed source, including prose alone, must require regenerated output.
    const source = join(root, 'backend/supabase/manifests/admit-rejection-codes.json');
    writeFileSync(source, '{"codes":{},"why":"updated provenance"}\n');
    const stale = readFileSync(join(root, at(manifest)), 'utf8');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, at(manifest)), 'utf8'), stale);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, at(manifest)), 'utf8'), readFileSync(source, 'utf8'));
    assert.equal(run('--check').status, 0);

    writeFileSync(join(root, at(stages)), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, at(stages)), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);

    // The unblending prompt library is copied byte-for-byte like the admit manifest (GOO-608).
    const library = join(root, 'backend/supabase/manifests/unblending-prompts.json');
    writeFileSync(library, '{"version":2,"prompts":[]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, at(prompts)), 'utf8'), readFileSync(library, 'utf8'));
    assert.equal(run('--check').status, 0);

    // The recall contract (GOO-788) is copied byte-for-byte to the app AND the edge function,
    // and --check covers both copies.
    const recall = join(root, 'backend/supabase/manifests/recall-contract.json');
    writeFileSync(recall, '{"replyReasons":["thin"]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, at(recallApp)), 'utf8'), readFileSync(recall, 'utf8'));
    assert.equal(readFileSync(join(root, at(recallFunction)), 'utf8'), readFileSync(recall, 'utf8'));
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, at(recallFunction)), '{}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, at(recallFunction)), 'utf8'), '{}\n');
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);

    // The account-deletion scope (GOO-849) is copied byte-for-byte; the delete dialog reads it.
    const scope = join(root, 'backend/supabase/manifests/account-deletion-scope.json');
    writeFileSync(scope, '{"apps":[]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, at(deletionScope)), 'utf8'), readFileSync(scope, 'utf8'));
    assert.equal(run('--check').status, 0);

    // The consent-disclosure registry (GOO-893) is copied byte-for-byte; the app's hash test reads it.
    const disclosures = join(root, 'backend/supabase/manifests/consent-disclosures.json');
    writeFileSync(disclosures, '{"disclosures":[]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, at(consentDisclosures)), 'utf8'), readFileSync(disclosures, 'utf8'));
    assert.equal(run('--check').status, 0);

    // The insights cold-start bar (GOO-1007): the app's progress copy reads a generated copy of
    // SYNTHESIS_CADENCE.eligibility, so a changed threshold must regenerate it.
    const gate = join(root, 'backend/worker/src/stages/insight-gate.ts');
    writeFileSync(gate, readFileSync(gate, 'utf8').replace('minTakes: 6,', 'minTakes: 9,'));
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.match(readFileSync(join(root, at(eligibility)), 'utf8'), /"minTakes": 9,/);
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, at(eligibility)), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, at(eligibility)), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);

    // The Roster's detect-persons prompt (goodparts-32nm) is the roster repository's own file, not an
    // output. The temp root has no worker prompt, so the passing runs above show the generator
    // no longer reads it; and none of those runs wrote the Roster's copy.
    assert.equal(existsSync(join(root, at(detectPromptApp))), false);

    // The analysis error codes (GOO-1039): the app gets the manifest byte-for-byte, the worker a
    // typed module (its Docker build context is backend/worker alone, so it cannot read the
    // manifest at build time), and --check covers both.
    const analysisErrors = join(root, 'backend/supabase/manifests/analysis-error-codes.json');
    writeFileSync(analysisErrors,
      '{"why":"test","codes":[{"code":"audio_missing","copy":"Gone."},{"code":"unknown","copy":"Hm."}]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, at(analysisErrorsApp)), 'utf8'), readFileSync(analysisErrors, 'utf8'));
    const workerCopy = readFileSync(join(root, at(analysisErrorsWorker)), 'utf8');
    assert.match(workerCopy, /^\/\/ Generated by node scripts\/generate-app-contracts\.mjs\. Do not edit\./);
    assert.match(workerCopy, /"audio_missing": "Gone\."/);
    assert.match(workerCopy, /"unknown": "Hm\."/);
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, at(analysisErrorsWorker)), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, at(analysisErrorsWorker)), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    writeFileSync(join(root, at(analysisErrorsApp)), '{}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);
    // A code listed twice would collapse in the worker's map, so the generator refuses it.
    writeFileSync(analysisErrors,
      '{"why":"test","codes":[{"code":"unknown","copy":"a"},{"code":"unknown","copy":"b"}]}\n');
    assert.notEqual(run().status, 0);
    writeFileSync(analysisErrors, readFileSync(new URL('../../supabase/manifests/analysis-error-codes.json', import.meta.url), 'utf8'));
    assert.equal(run().status, 0);

    // The onboarding hint keys (GOO-1137): the app gets the manifest byte-for-byte, the worker a
    // typed module of keys to labels, and --check covers both.
    const seedHints = join(root, 'backend/supabase/manifests/seed-prompt-hints.json');
    writeFileSync(seedHints,
      '{"why":"test","archetypes":[{"key":"inner-critic","label":"Critic"}],"focuses":["stress"]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, at(seedHintsApp)), 'utf8'), readFileSync(seedHints, 'utf8'));
    const seedCopy = readFileSync(join(root, at(seedHintsWorker)), 'utf8');
    assert.match(seedCopy, /^\/\/ Generated by node scripts\/generate-app-contracts\.mjs\. Do not edit\./);
    assert.match(seedCopy, /"inner-critic": "Critic"/);
    assert.match(seedCopy, /SEED_FOCUS_KEYS = \[\n  "stress"\n\] as const;/);
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, at(seedHintsWorker)), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, at(seedHintsWorker)), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    writeFileSync(join(root, at(seedHintsApp)), '{}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);
    // A key listed twice would collapse in the worker's map, so the generator refuses it.
    writeFileSync(seedHints,
      '{"why":"t","archetypes":[{"key":"a","label":"A"},{"key":"a","label":"B"}],"focuses":[]}\n');
    assert.notEqual(run().status, 0);
    assert.notEqual(run('--chek').status, 0);

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
