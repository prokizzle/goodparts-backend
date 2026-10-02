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

test('generation refreshes both contracts; check detects drift without rewriting it', () => {
  const root = mkdtempSync(join(tmpdir(), 'app-contracts-'));
  const manifest = 'apps/goodparts/src/services/admit-rejection-codes.json';
  const stages = 'apps/goodparts/src/data/entry-stage-keys.ts';
  const prompts = 'apps/goodparts/src/data/unblending-prompts.json';
  const recallApp = 'apps/goodparts/src/services/recall-contract.json';
  const recallFunction = 'backend/supabase/functions/recall-answer/recall-contract.json';
  const deletionScope = 'apps/goodparts/src/data/account-deletion-scope.json';
  const consentDisclosures = 'apps/goodparts/src/services/consent-disclosures.json';
  try {
    for (const path of [
      'scripts/generate-app-contracts.mjs',
      'backend/worker/src/entry-stage-keys.ts',
      'backend/supabase/manifests/admit-rejection-codes.json',
      'backend/supabase/manifests/unblending-prompts.json',
      'backend/supabase/manifests/recall-contract.json',
      'backend/supabase/manifests/account-deletion-scope.json',
      'backend/supabase/manifests/consent-disclosures.json',
      manifest, stages, prompts, recallApp, recallFunction, deletionScope, consentDisclosures,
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
    assert.notEqual(run('--chek').status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
