import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appUrl, skipUnlessApps } from './paths.mjs';

// GOO-1040: ops runs the runbook's remove-a-person block on production journal data, and
// remove_person_runbook_test.sql proves a copy of it. This holds the copy to the runbook, so an
// edit to either one alone fails here instead of leaving ops with SQL no test ran.

const RUNBOOK = appUrl('goodparts-web', 'GOO-654-LAUNCH.md');
const PGTAP = new URL('../../supabase/tests/remove_person_runbook_test.sql', import.meta.url);
const SECTION = '**Removing a person on a request (GOO-1040).**';
const COPY_START = '-- ---- The runbook block, as written';
const COPY_END = '-- ---- End of the runbook block';
// The pgTAP fixture's account and person, which the copy fills in for the placeholders.
const FIXTURE = { '<uid>': '0a104e00-0000-0000-0000-0000000000a1', '<person id>': '0a104e00-0000-0000-0000-0000000000c1' };

/** The first fenced sql block after the section heading, with its fence indent removed. */
function runbookBlock(markdown) {
  const at = markdown.indexOf(SECTION);
  if (at < 0) throw new Error('the runbook has no remove-a-person section');
  const fence = /^( *)```sql\n([\s\S]*?)^\1```$/m.exec(markdown.slice(at));
  if (!fence) throw new Error('the remove-a-person section has no sql block');
  const [, indent, body] = fence;
  return body.split('\n').map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line)).join('\n');
}

/** The runbook block as the pgTAP file must hold it: placeholders filled, begin/commit dropped. */
function expectedCopy(block, fixture = FIXTURE) {
  const lines = block.trimEnd().split('\n');
  if (lines[0] !== 'begin;' || lines.at(-1) !== 'commit;') {
    throw new Error('the runbook block must open with begin; and close with commit;');
  }
  let sql = lines.slice(1, -1).join('\n');
  for (const [placeholder, value] of Object.entries(fixture)) {
    if (!sql.includes(placeholder)) throw new Error(`the runbook block has no ${placeholder}`);
    sql = sql.split(placeholder).join(value);
  }
  return sql.trim();
}

/** The SQL between the pgTAP file's two markers. */
function pgtapCopy(sqlFile) {
  const start = sqlFile.indexOf(COPY_START);
  const end = sqlFile.indexOf(COPY_END);
  if (start < 0 || end < start) throw new Error('the pgTAP file lost its runbook-block markers');
  return sqlFile.slice(sqlFile.indexOf('\n', start) + 1, end).trim();
}

test('the pgTAP test runs the runbook remove-a-person block as written', { skip: skipUnlessApps('goodparts-web') }, () => {
  const expected = expectedCopy(runbookBlock(readFileSync(RUNBOOK, 'utf8')));
  assert.equal(pgtapCopy(readFileSync(PGTAP, 'utf8')), expected,
    'change goodparts-web/GOO-654-LAUNCH.md and remove_person_runbook_test.sql together');
});

test('a changed statement in the runbook block no longer matches the copy', { skip: skipUnlessApps('goodparts-web') }, () => {
  const block = runbookBlock(readFileSync(RUNBOOK, 'utf8'));
  const edited = block.replace('and ep.person_id <> current_setting', 'and ep.person_id = current_setting');
  assert.notEqual(edited, block);
  assert.notEqual(pgtapCopy(readFileSync(PGTAP, 'utf8')), expectedCopy(edited));
});

test('the extraction fails closed on a runbook it cannot read', () => {
  assert.throws(() => runbookBlock('no section here'), /no remove-a-person section/);
  assert.throws(() => runbookBlock(`${SECTION}\nprose only`), /no sql block/);
  assert.throws(() => expectedCopy('select 1;'), /begin; and close with commit;/);
  assert.throws(() => expectedCopy('begin;\nselect 1;\ncommit;'), /has no <uid>/);
  assert.throws(() => pgtapCopy('select 1;'), /lost its runbook-block markers/);
});
