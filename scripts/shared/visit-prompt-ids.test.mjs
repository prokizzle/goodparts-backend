import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newestFunctionBody, quoted, readMigrations } from './sql-definitions.mjs';
import { appUrl, skipUnlessApps } from './paths.mjs';

// The Visit RPCs validate prompt_id against public.visit_prompt_ids (GOO-607). SQL cannot read the
// prompt sources, so the ids are restated in the migration. This fails if they drift from those
// sources: the unblending manifest for part Visits (GOO-608), and the app's self-finding prompts
// for self-finding practices (GOO-705). A Visit citing a prompt the app shows but the database
// refuses would fail on save; one the database accepts but no source lists would be unreadable.

const migrations = readMigrations(new URL('../../supabase/migrations/', import.meta.url));

/** The newest migration's visit_prompt_ids, which is the definition in effect. */
function effectiveDefinition() {
  return newestFunctionBody(migrations, 'visit_prompt_ids');
}

function idsFor(body, kind) {
  const match = new RegExp(`when\\s+'${kind}'\\s+then\\s+array\\s*\\[([^\\]]*)\\]`, 'i').exec(body);
  assert.ok(match, `visit_prompt_ids has no '${kind}' branch`);
  return quoted(match[1]);
}

test('part Visit prompt ids match the unblending manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../supabase/manifests/unblending-prompts.json', import.meta.url), 'utf8'));
  assert.deepEqual(idsFor(effectiveDefinition(), 'part'), manifest.prompts.map((p) => p.id).sort());
});

test('self-finding prompt ids match the app\'s self-finding prompts', { skip: skipUnlessApps('goodparts') }, () => {
  const source = readFileSync(appUrl('goodparts', 'src/services/selfFindingPrompts.ts'), 'utf8');
  const ids = [...source.matchAll(/\{ id: '([^']+)', kind:/g)].map((m) => m[1]).sort();
  assert.ok(ids.length > 0, 'no self-finding prompt ids found in selfFindingPrompts.ts');
  assert.deepEqual(idsFor(effectiveDefinition(), 'self_finding'), ids);
});

// GOO-1045: a both-sides note cites one fixed prompt, the both-sides screen's closing note. The app
// keeps that screen reflection-only for now and sends no id; when it saves the note it must send
// exactly this one.
test('a both-sides note cites the one both-sides prompt', () => {
  assert.deepEqual(idsFor(effectiveDefinition(), 'both_sides'), ['both-sides-note']);
});
