import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { smsConfirmationViolations } from './check-auth-config.mjs';

const CONFIG_URL = new URL('../../supabase/config.toml', import.meta.url);
const SCRIPT = fileURLToPath(new URL('./check-auth-config.mjs', import.meta.url));

/** The committed shape of the section, with the two values each case varies. */
function smsSection({ confirmations = 'true', signup = 'false', twilio = 'false' } = {}) {
  return [
    '[auth]',
    'enable_signup = true',
    '',
    '[auth.sms]',
    `enable_signup = ${signup}`,
    `enable_confirmations = ${confirmations}`,
    'max_frequency = "5s"',
    '',
    '[auth.sms.twilio]',
    `enabled = ${twilio}`,
    'account_sid = ""',
  ].join('\n');
}

test('the committed config.toml keeps SMS confirmations on (GOO-828)', () => {
  assert.deepEqual(smsConfirmationViolations(readFileSync(CONFIG_URL, 'utf8')), []);
});

test('the script exits 0 on the committed tree', () => {
  // The CLI path is what a person runs by hand; it must agree with the test above.
  execFileSync(process.execPath, [SCRIPT], { stdio: 'pipe' });
});

test('confirmations on passes with SMS signup and a provider both off', () => {
  assert.deepEqual(smsConfirmationViolations(smsSection()), []);
});

test('confirmations on passes with SMS signup and a provider both on', () => {
  assert.deepEqual(smsConfirmationViolations(smsSection({ signup: 'true', twilio: 'true' })), []);
});

test('confirmations off fails even with SMS signup and every provider off', () => {
  // The compliance check (req 20) tightened the issue's first wording: off is never allowed,
  // not just "off while SMS is on". With confirmations off, updateUser({ phone }) stamps
  // phone_confirmed_at without an OTP (ADR 021), and turning SMS on later must not be the
  // moment someone remembers that.
  const violations = smsConfirmationViolations(smsSection({ confirmations: 'false' }));
  assert.equal(violations.length, 1);
  assert.match(violations[0], /\[auth\.sms\] enable_confirmations must be true, found false/);
});

test('confirmations off with SMS signup on names the signup too', () => {
  const violations = smsConfirmationViolations(smsSection({ confirmations: 'false', signup: 'true' }));
  assert.equal(violations.length, 2);
  assert.match(violations[1], /\[auth\.sms\] enable_signup = true while enable_confirmations is not true/);
});

test('confirmations off with a provider on names the provider too', () => {
  const violations = smsConfirmationViolations(smsSection({ confirmations: 'false', twilio: 'true' }));
  assert.equal(violations.length, 2);
  assert.match(violations[1], /\[auth\.sms\.twilio\] enabled = true while enable_confirmations is not true/);
});

test('a missing enable_confirmations fails closed', () => {
  // GoTrue's default is off, and an inline table or multi-line value this reader cannot see
  // must not read as "on".
  const text = smsSection().replace('enable_confirmations = true\n', '');
  const violations = smsConfirmationViolations(text);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /enable_confirmations must be true, found nothing/);
});

test('a non-boolean enable_confirmations fails', () => {
  for (const value of ['"true"', '1', 'env(SMS_CONFIRM)']) {
    const violations = smsConfirmationViolations(smsSection({ confirmations: value }));
    assert.equal(violations.length, 1, value);
  }
});

test('a duplicate enable_confirmations fails even when one copy is true', () => {
  const text = `${smsSection()}\n[auth]\nsms.enable_confirmations = false`;
  const violations = smsConfirmationViolations(text);
  assert.ok(violations.some((v) => /set 2 times/.test(v)), violations.join('\n'));
});

test('the reader sees every valid TOML spelling of the key', () => {
  // Dotted key under [auth], quoted segments and a trailing comment: each says "off".
  for (const text of [
    '[auth]\nsms.enable_confirmations = false',
    '[auth."sms"]\n"enable_confirmations" = false',
    '[auth.sms] # phone\nenable_confirmations = false # off',
    'auth.sms.enable_confirmations = false',
  ]) {
    assert.match(smsConfirmationViolations(text)[0], /found false/, text);
  }
  // A commented-out line configures nothing, so it is "missing", not "on".
  assert.match(
    smsConfirmationViolations('[auth.sms]\n# enable_confirmations = true')[0],
    /found nothing/,
  );
});

test('an assignment-shaped line inside a multi-line value is not an assignment', () => {
  // Copilot on #783: the reader used to emit `auth.sms.enable_confirmations = true` from inside a
  // multi-line string, so a file whose only "true" was template text passed while GoTrue ran
  // on its default (off). Each value below hides the line; the file sets nothing, so it fails.
  for (const text of [
    '[auth.sms]\ntemplate = """\nenable_confirmations = true\n"""',
    "[auth.sms]\ntemplate = '''\nenable_confirmations = true\n'''",
    '[auth.sms]\ntemplate = """Your code\nenable_confirmations = true"""',
    '[auth.sms]\nlist = [\n  "a",\n  enable_confirmations = true\n]',
  ]) {
    assert.match(smsConfirmationViolations(text)[0] ?? '', /found nothing/, text);
  }
  // The real key after a closed multi-line value is still seen.
  const after = '[auth.sms]\ntemplate = """\nx\n"""\nenable_confirmations = true';
  assert.deepEqual(smsConfirmationViolations(after), []);
  // A one-line triple-quoted value does not swallow the lines after it.
  assert.deepEqual(
    smsConfirmationViolations('[auth.sms]\ntemplate = """one line"""\nenable_confirmations = true'),
    [],
  );
});

test('a provider under a nested table other than [auth.sms.<provider>] is not a provider', () => {
  const text = `${smsSection({ confirmations: 'false' })}\n[auth.sms.test_otp]\n4152127777 = "123456"`;
  assert.equal(smsConfirmationViolations(text).length, 1);
});

test('the script exits 1 and prints the violation for a config with confirmations off', () => {
  // Mutation: the committed file with only the value flipped must fail the CLI.
  const flipped = readFileSync(CONFIG_URL, 'utf8').replace(
    /^(\s*enable_confirmations\s*=\s*)true/m,
    (_match, lead) => `${lead}false`,
  );
  // The regex above must hit [auth.sms]'s line, not [auth.email]'s; prove the flip landed.
  assert.notDeepEqual(smsConfirmationViolations(flipped), []);

  let status = 0;
  let stderr = '';
  try {
    execFileSync(process.execPath, [SCRIPT, '-'], { input: flipped, stdio: 'pipe' });
  } catch (error) {
    status = error.status;
    stderr = String(error.stderr);
  }
  assert.equal(status, 1);
  assert.match(stderr, /enable_confirmations must be true, found false/);
});

test('a [remotes.<name>.auth.sms] override that turns confirmations off fails', () => {
  // The integration applies [remotes] blocks to a persistent or production remote on merge,
  // so this is the most dangerous spelling of the flip (review on #783).
  const text = `${smsSection()}\n\n[remotes.production.auth.sms]\nenable_confirmations = false\n`;
  const violations = smsConfirmationViolations(text);
  assert.equal(violations.length, 1);
  assert.match(
    violations[0],
    /\[remotes\.production\.auth\.sms\] enable_confirmations must be true, found false \(line 14\)/,
  );
});

test('a [remotes.<name>] dotted-key override is caught too', () => {
  const text = `${smsSection()}\n\n[remotes.staging]\nauth.sms.enable_confirmations = "false"\n`;
  const violations = smsConfirmationViolations(text);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /\[remotes\.staging\.auth\.sms\] enable_confirmations must be true/);
});

test('a [remotes.<name>.auth.sms] override that keeps confirmations on passes', () => {
  const text = `${smsSection()}\n\n[remotes.production.auth.sms]\nenable_confirmations = true\n`;
  assert.deepEqual(smsConfirmationViolations(text), []);
});

test('an escaped quote inside a basic string does not end it early', () => {
  // `"a\"#b"` is one string; reading the \" as its close would cut the line at the # and
  // could drop or mis-scope the assignments after it.
  const text = [
    '[auth.sms]',
    'template = "say \\"#1\\" [x"',
    // Read without escapes, this array closes at the first ] and reopens at "[b", so the
    // next line would be skipped as array text and the key would read as missing.
    'list = ["a\\"]", "[b"]',
    'enable_confirmations = true # trailing',
  ].join('\n');
  assert.deepEqual(smsConfirmationViolations(text), []);
});
