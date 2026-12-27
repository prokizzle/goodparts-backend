import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { remotesViolations } from './check-no-remotes.mjs';

const CONFIG_URL = new URL('../../supabase/config.toml', import.meta.url);
const SCRIPT = fileURLToPath(new URL('./check-no-remotes.mjs', import.meta.url));

const BASE = ['[auth]', 'enable_signup = true', '', '[auth.sms]', 'enable_confirmations = true'].join(
  '\n',
);

/** Runs the CLI on `text` via stdin; returns its exit status and stderr. */
function runCli(text) {
  try {
    execFileSync(process.execPath, [SCRIPT, '-'], { input: text, stdio: 'pipe' });
    return { status: 0, stderr: '' };
  } catch (error) {
    return { status: error.status, stderr: String(error.stderr) };
  }
}

test('the committed config.toml declares no [remotes] (GOO-922)', () => {
  assert.deepEqual(remotesViolations(readFileSync(CONFIG_URL, 'utf8')), []);
});

test('the script exits 0 on the committed tree', () => {
  execFileSync(process.execPath, [SCRIPT], { stdio: 'pipe' });
});

test('a config without remotes passes', () => {
  assert.deepEqual(remotesViolations(BASE), []);
});

test('every TOML spelling of a remotes table or key fails', () => {
  // A [remotes.<name>] block whose project_id is production is what makes the GitHub
  // integration apply this file's [auth] to production on merge (GOO-922). Each spelling
  // below declares one.
  for (const text of [
    '[remotes]',
    '[remotes.production]\nproject_id = "leedktubqleobkmejral"',
    '[remotes.production.auth]\nsite_url = "x"',
    '["remotes".production]\nproject_id = "x"',
    "['remotes'.production]\nproject_id = \"x\"",
    '[ remotes . production ] # prod\nproject_id = "x"',
    '[[remotes]]\nproject_id = "x"',
    '[Remotes.production]\nproject_id = "x"',
    // Basic-string escapes decode before the key is compared (Copilot on #785).
    '["\\u0072emotes".production]\nproject_id = "x"',
    '["\\U00000072emotes"]\nproject_id = "x"',
  ]) {
    const violations = remotesViolations(`${BASE}\n\n${text}\n`);
    assert.ok(violations.length > 0, text);
    assert.match(violations[0], /remotes/i, text);
  }
  // A dotted or inline key is top-level only before the first table header; after one it
  // belongs to that table, so these spellings go first in the file.
  for (const text of [
    'remotes.production.project_id = "x"',
    '"remotes".production.project_id = "x"',
    'remotes = { production = { project_id = "x" } }',
    '"\\u0072emotes".production.project_id = "x"',
  ]) {
    const violations = remotesViolations(`${text}\n${BASE}\n`);
    assert.equal(violations.length, 1, text);
    assert.match(violations[0], /^remotes(\.production\.project_id)? key set \(line 1\)/, text);
  }
});

test('the violation names the line', () => {
  const violations = remotesViolations(`${BASE}\n\n[remotes.production]\nproject_id = "x"\n`);
  assert.match(violations[0], /line 7/);
});

test('remotes inside a comment or a multi-line string is not a declaration', () => {
  for (const text of [
    '# [remotes.production]',
    '[auth.sms]\ntemplate = """\n[remotes.production]\nproject_id = "x"\n"""',
    'note = "[remotes.production]"',
  ]) {
    assert.deepEqual(remotesViolations(`${BASE}\n${text}\n`), [], text);
  }
});

test('a key merely containing "remotes" deeper in a path is not a remotes block', () => {
  assert.deepEqual(remotesViolations(`${BASE}\n[auth.remotes_note]\nx = 1\n`), []);
});

test('the script exits 1 and explains why for a config with a remotes block', () => {
  const text = `${readFileSync(CONFIG_URL, 'utf8')}\n[remotes.production]\nproject_id = "x"\n`;
  const { status, stderr } = runCli(text);
  assert.equal(status, 1);
  assert.match(stderr, /\[remotes\.production\]/);
  assert.match(stderr, /GOO-922/);
});
