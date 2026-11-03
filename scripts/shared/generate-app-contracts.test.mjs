import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateAppContracts } from './generate-app-contracts.mjs';

test('committed app contracts match their backend sources', () => {
  generateAppContracts(true);
});

test('the app copy of the insights eligibility bar carries the worker values', async () => {
  const { SYNTHESIS_CADENCE } = await import('../backend/worker/src/stages/insight-gate.ts');
  const { INSIGHT_ELIGIBILITY } = await import('../apps/goodparts/src/data/insight-eligibility.ts');
  assert.deepEqual({ ...INSIGHT_ELIGIBILITY }, { ...SYNTHESIS_CADENCE.eligibility });
  assert.deepEqual({ ...INSIGHT_ELIGIBILITY }, { minTakes: 6, minDistinctDays: 3, minSpanDays: 7 });
});

// GOO-1021: the ChatGPT connector refuses journal text unless the account holds a live collection
// grant at the disclosure version the app asks for. goodparts-web pins that version by hand, and its
// own suite is not a required check, so the pin is held to the app here, on every PR.
test('the connector asks for the collection disclosure version the app grants', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const pinned = (path, pattern) => {
    const match = read(path).match(pattern);
    assert.ok(match, `${path} no longer declares its collection consent version`);
    return match[1];
  };
  const app = pinned('apps/goodparts/src/services/transcriptionPreferenceState.ts',
    /^export const CLOUD_CONSENT_VERSION = '([^']+)';$/m);
  const connector = pinned('apps/goodparts-web/src/lib/collection-grant.ts',
    /^export const COLLECTION_CONSENT_VERSION = "([^"]+)";$/m);
  assert.equal(connector, app, 'bump COLLECTION_CONSENT_VERSION in goodparts-web with CLOUD_CONSENT_VERSION');
});

test('generation refreshes both contracts; check detects drift without rewriting it', () => {
  const root = mkdtempSync(join(tmpdir(), 'app-contracts-'));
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
  const detectPrompt = 'backend/worker/src/stages/detect-persons-prompt.ts';
  const detectPromptApp = 'apps/roster/src/extract/detect-persons-prompt.ts';
  try {
    for (const path of [
      'scripts/generate-app-contracts.mjs',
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
      detectPrompt, detectPromptApp,
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      copyFileSync(new URL(`../${path}`, import.meta.url), join(root, path));
    }
    const run = (...args) => spawnSync(process.execPath,
      [join(root, 'scripts/generate-app-contracts.mjs'), ...args], { cwd: tmpdir(), encoding: 'utf8' });
    // A changed source, including prose alone, must require regenerated output.
    const source = join(root, 'backend/supabase/manifests/admit-rejection-codes.json');
    writeFileSync(source, '{"codes":{},"why":"updated provenance"}\n');
    const stale = readFileSync(join(root, manifest), 'utf8');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, manifest), 'utf8'), stale);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, manifest), 'utf8'), readFileSync(source, 'utf8'));
    assert.equal(run('--check').status, 0);

    writeFileSync(join(root, stages), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, stages), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);

    // The unblending prompt library is copied byte-for-byte like the admit manifest (GOO-608).
    const library = join(root, 'backend/supabase/manifests/unblending-prompts.json');
    writeFileSync(library, '{"version":2,"prompts":[]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, prompts), 'utf8'), readFileSync(library, 'utf8'));
    assert.equal(run('--check').status, 0);

    // The recall contract (GOO-788) is copied byte-for-byte to the app AND the edge function,
    // and --check covers both copies.
    const recall = join(root, 'backend/supabase/manifests/recall-contract.json');
    writeFileSync(recall, '{"replyReasons":["thin"]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, recallApp), 'utf8'), readFileSync(recall, 'utf8'));
    assert.equal(readFileSync(join(root, recallFunction), 'utf8'), readFileSync(recall, 'utf8'));
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, recallFunction), '{}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, recallFunction), 'utf8'), '{}\n');
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);

    // The account-deletion scope (GOO-849) is copied byte-for-byte; the delete dialog reads it.
    const scope = join(root, 'backend/supabase/manifests/account-deletion-scope.json');
    writeFileSync(scope, '{"apps":[]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, deletionScope), 'utf8'), readFileSync(scope, 'utf8'));
    assert.equal(run('--check').status, 0);

    // The consent-disclosure registry (GOO-893) is copied byte-for-byte; the app's hash test reads it.
    const disclosures = join(root, 'backend/supabase/manifests/consent-disclosures.json');
    writeFileSync(disclosures, '{"disclosures":[]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, consentDisclosures), 'utf8'), readFileSync(disclosures, 'utf8'));
    assert.equal(run('--check').status, 0);

    // The insights cold-start bar (GOO-1007): the app's progress copy reads a generated copy of
    // SYNTHESIS_CADENCE.eligibility, so a changed threshold must regenerate it.
    const gate = join(root, 'backend/worker/src/stages/insight-gate.ts');
    writeFileSync(gate, readFileSync(gate, 'utf8').replace('minTakes: 6,', 'minTakes: 9,'));
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.match(readFileSync(join(root, eligibility), 'utf8'), /"minTakes": 9,/);
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, eligibility), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, eligibility), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);

    // The person-detection instructions (goodparts-82q): Roster's on-device extraction reads a
    // generated copy of the worker's DETECT_PERSONS_SYSTEM, so a reworded prompt must regenerate it.
    writeFileSync(join(root, detectPrompt),
      'export const DETECT_PERSONS_SYSTEM = "reworded detection prompt";\nexport const KNOWN_SUBJECTS_HEADER = "KNOWN SUBJECTS:";\n');
    const staleDetect = readFileSync(join(root, detectPromptApp), 'utf8');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, detectPromptApp), 'utf8'), staleDetect);
    assert.equal(run().status, 0);
    assert.match(readFileSync(join(root, detectPromptApp), 'utf8'), /DETECT_PERSONS_SYSTEM = "reworded detection prompt";/);
    assert.equal(run('--check').status, 0);

    // The analysis error codes (GOO-1039): the app gets the manifest byte-for-byte, the worker a
    // typed module (its Docker build context is backend/worker alone, so it cannot read the
    // manifest at build time), and --check covers both.
    const analysisErrors = join(root, 'backend/supabase/manifests/analysis-error-codes.json');
    writeFileSync(analysisErrors,
      '{"why":"test","codes":[{"code":"audio_missing","copy":"Gone."},{"code":"unknown","copy":"Hm."}]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, analysisErrorsApp), 'utf8'), readFileSync(analysisErrors, 'utf8'));
    const workerCopy = readFileSync(join(root, analysisErrorsWorker), 'utf8');
    assert.match(workerCopy, /^\/\/ Generated by node scripts\/generate-app-contracts\.mjs\. Do not edit\./);
    assert.match(workerCopy, /"audio_missing": "Gone\."/);
    assert.match(workerCopy, /"unknown": "Hm\."/);
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, analysisErrorsWorker), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, analysisErrorsWorker), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    writeFileSync(join(root, analysisErrorsApp), '{}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);
    // A code listed twice would collapse in the worker's map, so the generator refuses it.
    writeFileSync(analysisErrors,
      '{"why":"test","codes":[{"code":"unknown","copy":"a"},{"code":"unknown","copy":"b"}]}\n');
    assert.notEqual(run().status, 0);
    writeFileSync(analysisErrors, readFileSync(new URL('../backend/supabase/manifests/analysis-error-codes.json', import.meta.url), 'utf8'));
    assert.equal(run().status, 0);

    // The onboarding hint keys (GOO-1137): the app gets the manifest byte-for-byte, the worker a
    // typed module of keys to labels, and --check covers both.
    const seedHints = join(root, 'backend/supabase/manifests/seed-prompt-hints.json');
    writeFileSync(seedHints,
      '{"why":"test","archetypes":[{"key":"inner-critic","label":"Critic"}],"focuses":["stress"]}\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(root, seedHintsApp), 'utf8'), readFileSync(seedHints, 'utf8'));
    const seedCopy = readFileSync(join(root, seedHintsWorker), 'utf8');
    assert.match(seedCopy, /^\/\/ Generated by node scripts\/generate-app-contracts\.mjs\. Do not edit\./);
    assert.match(seedCopy, /"inner-critic": "Critic"/);
    assert.match(seedCopy, /SEED_FOCUS_KEYS = \[\n  "stress"\n\] as const;/);
    assert.equal(run('--check').status, 0);
    writeFileSync(join(root, seedHintsWorker), '// stale\n');
    assert.notEqual(run('--check').status, 0);
    assert.equal(readFileSync(join(root, seedHintsWorker), 'utf8'), '// stale\n');
    assert.equal(run().status, 0);
    writeFileSync(join(root, seedHintsApp), '{}\n');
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
