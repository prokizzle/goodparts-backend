import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// The Visit RPCs validate prompt_id against public.visit_prompt_ids (GOO-607). SQL cannot read the
// prompt sources, so the ids are restated in the migration. This fails if they drift from those
// sources: the unblending manifest for part Visits (GOO-608), and the app's self-finding prompts
// for self-finding practices (GOO-705). A Visit citing a prompt the app shows but the database
// refuses would fail on save; one the database accepts but no source lists would be unreadable.

const migrations = new URL('../supabase/migrations/', import.meta.url);

/** The newest migration that defines visit_prompt_ids, which is the definition in effect. */
function effectiveDefinition() {
  const files = readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort();
  let body = null;
  for (const file of files) {
    const sql = readFileSync(new URL(file, migrations), 'utf8');
    const match = /function public\.visit_prompt_ids\(p_kind text\)[\s\S]*?\$\$([\s\S]*?)\$\$/.exec(sql);
    if (match) body = match[1];
  }
  assert.ok(body, 'no migration defines public.visit_prompt_ids');
  return body;
}

function idsFor(body, kind) {
  const match = new RegExp(`when '${kind}' then array\\[([^\\]]*)\\]`).exec(body);
  assert.ok(match, `visit_prompt_ids has no '${kind}' branch`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}

test('part Visit prompt ids match the unblending manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('../supabase/manifests/unblending-prompts.json', import.meta.url), 'utf8'));
  assert.deepEqual(idsFor(effectiveDefinition(), 'part'), manifest.prompts.map((p) => p.id).sort());
});

test('self-finding prompt ids match the app\'s self-finding prompts', () => {
  const source = readFileSync(new URL('../../apps/goodparts/src/services/selfFindingPrompts.ts', import.meta.url), 'utf8');
  const ids = [...source.matchAll(/\{ id: '([^']+)', kind:/g)].map((m) => m[1]).sort();
  assert.ok(ids.length > 0, 'no self-finding prompt ids found in selfFindingPrompts.ts');
  assert.deepEqual(idsFor(effectiveDefinition(), 'self_finding'), ids);
});
