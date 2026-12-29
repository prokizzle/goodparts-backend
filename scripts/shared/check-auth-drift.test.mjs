import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FIELD_MAP,
  PASSWORD_SETS,
  checkDefaultBranch,
  diffAuth,
  fetchJson,
  localAuthValues,
  missingApiFields,
  prodInTomlTerms,
  redactValue,
  runDriftCheck,
  validateManifest,
} from './check-auth-drift.mjs';

const SCRIPT_URL = new URL('./check-auth-drift.mjs', import.meta.url);
const CONFIG_URL = new URL('../../supabase/config.toml', import.meta.url);
const MANIFEST_URL = new URL('../../supabase/manifests/auth-config-drift.json', import.meta.url);
const REF = 'leedktubqleobkmejral';

const TOML = [
  '[auth]',
  'enabled = true',
  'site_url = "http://127.0.0.1:3000"',
  'additional_redirect_urls = ["https://127.0.0.1:3000"]',
  'enable_signup = true',
  '',
  '[auth.email]',
  'enable_confirmations = false',
  'max_frequency = "1s"',
  '',
  '[auth.sms]',
  'template = "Your code is {{ `{{ .Code }}` }}"',
  '',
  '[auth.sms.twilio]',
  'auth_token = "env(SUPABASE_AUTH_SMS_TWILIO_AUTH_TOKEN)"',
  '',
  '[auth.external.apple]',
  'secret = "env(SUPABASE_AUTH_EXTERNAL_APPLE_SECRET)"',
].join('\n');

/** Production as the fixture TOML would push it: no drift at all. */
const PROD_MATCHING = {
  site_url: 'http://127.0.0.1:3000',
  uri_allow_list: 'https://127.0.0.1:3000',
  disable_signup: false,
  mailer_autoconfirm: true,
  smtp_max_frequency: 1,
  sms_template: 'Your code is {{ .Code }}',
  external_apple_secret: 'super-secret-apple-key',
  sms_twilio_auth_token: 'super-secret-twilio-token',
};

const SITE_URL_ENTRY = {
  toml_key: 'auth.site_url',
  api_field: 'site_url',
  local: 'http://127.0.0.1:3000',
  prod: 'https://app.example.com',
  reason: 'local dev serves on 127.0.0.1',
};

/** The fixture with an (empty) Twilio account SID, a secret-named field. */
const WITH_SID = TOML.replace('auth_token = ', 'account_sid = ""\nauth_token = ');

const manifest = (differences = []) => ({ project_ref: REF, differences });

test('localAuthValues reads config.toml values in comparable form', () => {
  const values = localAuthValues(TOML);
  assert.equal(values.get('auth.site_url'), 'http://127.0.0.1:3000');
  assert.deepEqual(values.get('auth.additional_redirect_urls'), ['https://127.0.0.1:3000']);
  assert.equal(values.get('auth.email.max_frequency'), 1, 'durations become seconds');
  assert.equal(values.get('auth.sms.template'), 'Your code is {{ .Code }}', 'Go template escape removed');
  assert.equal(values.get('auth.email.enable_confirmations'), false);
  assert.ok(!values.has('auth.external.apple.secret'), 'env() secrets are never read as values');
});

test('localAuthValues fails closed on a duplicate or an unknown [auth] key', () => {
  assert.throws(() => localAuthValues(`${TOML}\n[auth]\nsite_url = "x"`), /set 2 times/);
  assert.throws(() => localAuthValues(`${TOML}\n[auth]\nbrand_new_setting = true`), /auth\.brand_new_setting/);
});

test('localAuthValues never reads a single-quoted env() secret as a value', () => {
  const text = `${TOML}\n[auth.sms.twilio]\naccount_sid = 'env(TWILIO_SID)'`;
  assert.throws(() => localAuthValues(text), /holds a secret/);
});

test('localAuthValues sees a table whose name is spelled with escapes', () => {
  // "\u0061uth" is `auth` to the CLI; a reader that kept `u0061uth` would drop the table and
  // compare less than it claims (Copilot on #785).
  const values = localAuthValues(`${TOML}\n["\\u0061uth".rate_limit]\nemail_sent = 2`);
  assert.equal(values.get('auth.rate_limit.email_sent'), 2);
});

test('localAuthValues ignores keys outside [auth]', () => {
  assert.ok(!localAuthValues(`${TOML}\n[storage]\nfile_size_limit = "50MiB"`).has('storage.file_size_limit'));
});

test('prodInTomlTerms inverts, splits and maps fields back to TOML keys', () => {
  const prod = prodInTomlTerms(PROD_MATCHING);
  assert.equal(prod.get('auth.enable_signup'), true, 'disable_signup is inverted');
  assert.equal(prod.get('auth.email.enable_confirmations'), false, 'mailer_autoconfirm is inverted');
  assert.deepEqual(prod.get('auth.additional_redirect_urls'), ['https://127.0.0.1:3000']);
  assert.deepEqual(prodInTomlTerms({ uri_allow_list: '' }).get('auth.additional_redirect_urls'), []);
  assert.equal(prodInTomlTerms({ site_url: null }).get('auth.site_url'), '', 'null string is empty');
});

test('password_requirements maps every CLI value both ways, symbols included', () => {
  // The symbols set as the Management API's OpenAPI enum spells it (two backslashes).
  const symbols =
    'abcdefghijklmnopqrstuvwxyz:ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789:!@#$%^&*()_+-=[]{};\'\\\\:"|<>?,./`~';
  assert.equal(PASSWORD_SETS.get('lower_upper_letters_digits_symbols'), symbols);
  for (const [name, chars] of PASSWORD_SETS) {
    assert.equal(prodInTomlTerms({ password_required_characters: chars }).get('auth.password_requirements'), name);
    const text = `${TOML}\n[auth]\npassword_requirements = "${name}"`;
    assert.equal(localAuthValues(text).get('auth.password_requirements'), name);
  }
  assert.throws(
    () => localAuthValues(`${TOML}\n[auth]\npassword_requirements = "digits_only"`),
    /not one of/,
  );
});

test('no drift and an empty manifest passes', () => {
  const result = diffAuth({ local: localAuthValues(TOML), prod: prodInTomlTerms(PROD_MATCHING), manifest: manifest() });
  assert.deepEqual(result.failures, []);
  assert.ok(result.compared >= 5);
});

test('an undocumented difference fails and names both sides', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, site_url: 'https://app.example.com' });
  const { failures } = diffAuth({ local: localAuthValues(TOML), prod, manifest: manifest() });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /undocumented drift: auth\.site_url \(site_url\)/);
  assert.match(failures[0], /http:\/\/127\.0\.0\.1:3000/);
  assert.match(failures[0], /https:\/\/app\.example\.com/);
});

test('a documented difference passes', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, site_url: 'https://app.example.com' });
  const result = diffAuth({ local: localAuthValues(TOML), prod, manifest: manifest([SITE_URL_ENTRY]) });
  assert.deepEqual(result.failures, []);
  assert.equal(result.documented.length, 1);
});

test('a manifest entry whose prod value moved fails as stale', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, site_url: 'https://elsewhere.example.com' });
  const { failures } = diffAuth({ local: localAuthValues(TOML), prod, manifest: manifest([SITE_URL_ENTRY]) });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /stale manifest entry: auth\.site_url.*prod is now "https:\/\/elsewhere/);
});

test('a manifest entry whose local value moved fails as stale', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, site_url: 'https://app.example.com' });
  const local = localAuthValues(TOML.replace('http://127.0.0.1:3000"', 'http://localhost:3000"'));
  const { failures } = diffAuth({ local, prod, manifest: manifest([SITE_URL_ENTRY]) });
  assert.match(failures[0], /stale manifest entry: auth\.site_url.*local is now "http:\/\/localhost:3000"/);
});

test('a manifest entry for a difference that no longer exists fails as stale', () => {
  const { failures } = diffAuth({
    local: localAuthValues(TOML),
    prod: prodInTomlTerms(PROD_MATCHING),
    manifest: manifest([SITE_URL_ENTRY]),
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /stale manifest entry: auth\.site_url.*no longer differ/);
});

test('validateManifest rejects malformed entries', () => {
  assert.deepEqual(validateManifest(manifest([SITE_URL_ENTRY])), []);
  const cases = [
    [{ ...SITE_URL_ENTRY, reason: '' }, /reason/],
    [{ ...SITE_URL_ENTRY, api_field: 'uri_allow_list' }, /api_field/],
    [{ ...SITE_URL_ENTRY, toml_key: 'auth.nope' }, /not a compared key/],
  ];
  for (const [entry, pattern] of cases) {
    assert.match(validateManifest(manifest([entry])).join('\n'), pattern);
  }
  assert.match(
    validateManifest(manifest([SITE_URL_ENTRY, SITE_URL_ENTRY])).join('\n'),
    /listed 2 times/,
  );
  assert.match(validateManifest({ differences: [] }).join('\n'), /project_ref/);
  // The sentinel matches any non-empty value, so it must not hide drift on an ordinary field.
  assert.match(
    validateManifest(manifest([{ ...SITE_URL_ENTRY, prod: 'secret/omitted' }])).join('\n'),
    /only for secret-named fields/,
  );
});

test('a "secret/omitted" prod value matches any non-empty secret without printing it', () => {
  const entry = {
    toml_key: 'auth.sms.twilio.account_sid',
    api_field: 'sms_twilio_account_sid',
    local: '',
    prod: 'secret/omitted',
    reason: 'fixture',
  };
  const prod = prodInTomlTerms({ ...PROD_MATCHING, sms_twilio_account_sid: 'AC-real-sid' });
  const local = localAuthValues(WITH_SID);
  const result = diffAuth({ local, prod, manifest: manifest([entry]) });
  assert.deepEqual(result.failures, []);
  assert.ok(!JSON.stringify(result).includes('AC-real-sid'));
});

test('redactValue hides secret-named fields and keeps the rest', () => {
  assert.equal(redactValue('external_apple_secret', 'abc'), '<redacted>');
  assert.equal(redactValue('sms_twilio_auth_token', 'abc'), '<redacted>');
  assert.equal(redactValue('sms_twilio_account_sid', 'AC1'), '<redacted>');
  assert.equal(redactValue('external_apple_secret', ''), '""', 'empty is safe to show');
  assert.equal(redactValue('site_url', 'https://x'), '"https://x"');
});

test('undocumented drift in a secret-named field never prints the value', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, sms_twilio_account_sid: 'AC-real-sid' });
  const { failures } = diffAuth({ local: localAuthValues(WITH_SID), prod, manifest: manifest() });
  assert.equal(failures.length, 1);
  assert.doesNotMatch(failures.join('\n'), /AC-real-sid/);
  assert.match(failures[0], /<redacted>/);
});

test('checkDefaultBranch passes when production follows the expected git branch', () => {
  const branches = [
    { name: 'feature', is_default: false, project_ref: 'other', git_branch: 'feature' },
    { name: 'master', is_default: true, project_ref: REF, git_branch: 'main', persistent: false },
  ];
  assert.deepEqual(checkDefaultBranch(branches, { projectRef: REF, gitBranch: 'main' }), []);
  assert.match(
    checkDefaultBranch(branches, { projectRef: REF, gitBranch: 'release' }).join('\n'),
    /follows git branch "main", expected "release"/,
  );
  assert.match(checkDefaultBranch([], { projectRef: REF, gitBranch: 'main' }).join('\n'), /no default branch/);
});

test('fetchJson only ever issues GET and sends the token as a bearer header', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ ok: 1 }) };
  };
  assert.deepEqual(await fetchJson('/v1/projects/x/config/auth', 'tok', fakeFetch), { ok: 1 });
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].url, 'https://api.supabase.com/v1/projects/x/config/auth');
});

test('fetchJson failure reports the status but never the token', async () => {
  const fakeFetch = async () => ({ ok: false, status: 401, json: async () => ({ message: 'nope' }) });
  await assert.rejects(fetchJson('/v1/x', 'tok-SECRET', fakeFetch), (error) => {
    assert.match(error.message, /401/);
    assert.doesNotMatch(error.message, /tok-SECRET/);
    return true;
  });
});

test('the script has no write path: no non-GET method appears anywhere in its source', () => {
  const source = readFileSync(SCRIPT_URL, 'utf8');
  assert.doesNotMatch(source, /\b(PATCH|POST|PUT|DELETE)\b/, 'no write verb in the source');
  const methods = [...source.matchAll(/method:\s*['"`]?([A-Za-z]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(methods)], ['GET']);
  // One network call site, and it is fetchJson's.
  assert.equal(source.match(/fetchImpl\(/g)?.length, 1);
});

test('runDriftCheck end to end against fixtures: output redacts secrets and the token', async () => {
  const lines = [];
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/branches')
        ? [{ is_default: true, project_ref: REF, git_branch: 'main' }]
        : { ...PROD_MATCHING, site_url: 'https://app.example.com' },
  });
  const code = await runDriftCheck({
    configText: TOML,
    manifest: { ...manifest([SITE_URL_ENTRY]), integration: { default_git_branch: 'main' } },
    projectRef: REF,
    token: 'tok-SECRET',
    fetchImpl: fakeFetch,
    log: (line) => lines.push(line),
  });
  assert.equal(code, 0, lines.join('\n'));
  const out = lines.join('\n');
  assert.match(out, /follows git "main"/);
  assert.doesNotMatch(out, /tok-SECRET|super-secret/);
  assert.match(out, /documented: auth\.site_url/);
});

test('runDriftCheck does not claim production follows main when the branch check failed', async () => {
  const lines = [];
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/branches') ? [{ is_default: true, project_ref: REF, git_branch: 'release' }] : PROD_MATCHING,
  });
  const code = await runDriftCheck({
    configText: TOML,
    manifest: manifest(),
    projectRef: REF,
    token: 'tok',
    fetchImpl: fakeFetch,
    log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  const out = lines.join('\n');
  assert.match(out, /FAIL production follows git branch "release"/);
  assert.doesNotMatch(out, /follows git "main"/);
});

test('missingApiFields names a compared key whose API field production no longer returns', () => {
  const local = localAuthValues(WITH_SID);
  assert.deepEqual(missingApiFields(local, { ...PROD_MATCHING, sms_twilio_account_sid: '' }), []);
  assert.deepEqual(missingApiFields(local, PROD_MATCHING), [
    'API field sms_twilio_account_sid (auth.sms.twilio.account_sid) is missing from config/auth',
  ]);
});

test('runDriftCheck fails when a compared API field is missing, even though the empty values match', async () => {
  const lines = [];
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/branches') ? [{ is_default: true, project_ref: REF, git_branch: 'main' }] : PROD_MATCHING,
  });
  const code = await runDriftCheck({
    configText: WITH_SID,
    manifest: manifest(),
    projectRef: REF,
    token: 'tok',
    fetchImpl: fakeFetch,
    log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /FAIL API field sms_twilio_account_sid \(auth\.sms\.twilio\.account_sid\) is missing/);
});

test('runDriftCheck fails without a token rather than reporting green', async () => {
  const lines = [];
  const code = await runDriftCheck({
    configText: TOML,
    manifest: manifest(),
    projectRef: REF,
    token: '',
    fetchImpl: async () => assert.fail('must not fetch without a token'),
    log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /SUPABASE_ACCESS_TOKEN/);
});

test('the committed manifest is well formed and every entry is a compared key', () => {
  const committed = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  assert.deepEqual(validateManifest(committed), []);
  assert.equal(committed.project_ref, REF);
});

test('the committed manifest agrees with the committed config.toml on every local value', () => {
  // The prod half needs the network (the scheduled workflow); the local half does not, so a PR
  // that changes a documented config.toml value without the manifest fails here, in CI.
  const committed = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  const local = localAuthValues(readFileSync(CONFIG_URL, 'utf8'));
  for (const entry of committed.differences) {
    assert.deepEqual(local.get(entry.toml_key), entry.local, entry.toml_key);
  }
});

test('the custom access token hook is on locally and no longer a documented difference (GOO-855)', () => {
  // The hook ships enabled in config.toml. Production was enabled by hand on 2026-10-08 00:29Z after
  // the migration's prechecks (GOO-855 owner steps), so the two manifest entries that documented
  // "off in production" are gone (goodparts-t54): the daily drift job flagged them stale from
  // 2026-10-08 until they were deleted. A difference reappearing here is a production rollback
  // (apps/goodparts/docs/rollback-runbook.md, auth hook section), and the job reports it as
  // undocumented drift.
  const local = localAuthValues(readFileSync(CONFIG_URL, 'utf8'));
  const uri = 'pg-functions://postgres/private/custom_access_token_hook';
  assert.equal(local.get('auth.hook.custom_access_token.enabled'), true);
  assert.equal(local.get('auth.hook.custom_access_token.uri'), uri);
  const committed = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  const hookEntries = committed.differences.filter((entry) => entry.toml_key.startsWith('auth.hook.custom_access_token.'));
  assert.deepEqual(hookEntries, []);
  const prod = prodInTomlTerms({ hook_custom_access_token_enabled: true, hook_custom_access_token_uri: uri });
  assert.equal(prod.get('auth.hook.custom_access_token.enabled'), true);
  assert.equal(prod.get('auth.hook.custom_access_token.uri'), uri);
  const hookOnly = new Map([...local].filter(([key]) => key.startsWith('auth.hook.custom_access_token.')));
  assert.deepEqual(diffAuth({ local: hookOnly, prod, manifest: manifest() }).failures, []);
});

test('the committed manifest names the live web origin for the Site URL and its callback (goodparts-t54)', () => {
  // Production moved to goodparts.ai in the dashboard between the daily drift runs of 2026-10-11 and
  // 2026-10-12; the manifest follows what the read-only GET reports, glob suffix included.
  const committed = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  const byKey = new Map(committed.differences.map((entry) => [entry.toml_key, entry]));
  assert.equal(byKey.get('auth.site_url')?.prod, 'https://goodparts.ai');
  assert.deepEqual(byKey.get('auth.additional_redirect_urls')?.prod, [
    'https://goodparts.ai/auth/callback**',
    'https://goodparts-web.vercel.app/auth/callback',
  ]);
  for (const key of ['auth.site_url', 'auth.additional_redirect_urls']) {
    assert.match(byKey.get(key).reason, /goodparts-t54/);
  }
});

test('every active [auth] key in the committed config.toml is either compared or listed', () => {
  // localAuthValues throws on an unknown key; this keeps a new key from being silently skipped.
  assert.doesNotThrow(() => localAuthValues(readFileSync(CONFIG_URL, 'utf8')));
  assert.ok(FIELD_MAP.length >= 30);
});

// ---- Pending production changes (GOO-1009) ------------------------------------------------------
// An entry may carry `pending`: a production change an owner still has to make. The check keeps
// holding production to `prod` (today's value), names the pending change on every run, and fails
// once production holds the pending value, so the manifest is moved forward in the same breath.

const PENDING_ENTRY = {
  ...SITE_URL_ENTRY,
  pending: {
    prod: 'https://next.example.com',
    issue: 'GOO-1009',
    step: 'owner sets the Site URL to the next origin',
  },
};

test('validateManifest accepts a well-formed pending change and rejects malformed ones', () => {
  assert.deepEqual(validateManifest(manifest([PENDING_ENTRY])), []);
  const cases = [
    [{ ...PENDING_ENTRY, pending: 'soon' }, /pending must be an object/],
    [{ ...PENDING_ENTRY, pending: { issue: 'GOO-1009', step: 'x' } }, /pending needs prod/],
    [{ ...PENDING_ENTRY, pending: { ...PENDING_ENTRY.pending, prod: undefined } }, /pending\.prod must be a value/],
    [{ ...PENDING_ENTRY, pending: { ...PENDING_ENTRY.pending, prod: null } }, /pending\.prod must be a value/],
    [{ ...PENDING_ENTRY, pending: { ...PENDING_ENTRY.pending, prod: SITE_URL_ENTRY.prod } }, /pending\.prod must differ from prod/],
    [{ ...PENDING_ENTRY, pending: { ...PENDING_ENTRY.pending, prod: SITE_URL_ENTRY.local } }, /pending\.prod must differ from local/],
    [{ ...PENDING_ENTRY, pending: { ...PENDING_ENTRY.pending, prod: 'secret/omitted' } }, /pending\.prod cannot be "secret\/omitted"/],
    [{ ...PENDING_ENTRY, pending: { ...PENDING_ENTRY.pending, issue: 'soon' } }, /pending needs an issue/],
    [{ ...PENDING_ENTRY, pending: { ...PENDING_ENTRY.pending, step: ' ' } }, /pending needs a step/],
  ];
  for (const [entry, pattern] of cases) {
    assert.match(validateManifest(manifest([entry])).join('\n'), pattern);
  }
});

test('a pending change still holds production to today\'s value and is reported', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, site_url: 'https://app.example.com' });
  const result = diffAuth({ local: localAuthValues(TOML), prod, manifest: manifest([PENDING_ENTRY]) });
  assert.deepEqual(result.failures, []);
  assert.equal(result.documented.length, 1);
  assert.deepEqual(result.documented[0].pending, {
    issue: 'GOO-1009',
    prod: '"https://next.example.com"',
    step: 'owner sets the Site URL to the next origin',
  });
});

test('a pending change that has landed fails until the manifest moves it into prod', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, site_url: 'https://next.example.com' });
  const { failures } = diffAuth({ local: localAuthValues(TOML), prod, manifest: manifest([PENDING_ENTRY]) });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /pending change landed: auth\.site_url \(site_url\): prod is now "https:\/\/next\.example\.com" \(GOO-1009\)/);
});

test('production at neither today\'s nor the pending value fails as stale', () => {
  const prod = prodInTomlTerms({ ...PROD_MATCHING, site_url: 'https://elsewhere.example.com' });
  const { failures } = diffAuth({ local: localAuthValues(TOML), prod, manifest: manifest([PENDING_ENTRY]) });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /stale manifest entry: auth\.site_url.*prod is now "https:\/\/elsewhere/);
});

test('runDriftCheck prints each pending change with its issue and step', async () => {
  const lines = [];
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/branches')
        ? [{ is_default: true, project_ref: REF, git_branch: 'main' }]
        : { ...PROD_MATCHING, site_url: 'https://app.example.com' },
  });
  const code = await runDriftCheck({
    configText: TOML,
    manifest: manifest([PENDING_ENTRY]),
    projectRef: REF,
    token: 'tok',
    fetchImpl: fakeFetch,
    log: (line) => lines.push(line),
  });
  assert.equal(code, 0, lines.join('\n'));
  assert.match(
    lines.join('\n'),
    /pending \(GOO-1009\): auth\.site_url: prod is to become "https:\/\/next\.example\.com": owner sets the Site URL/,
  );
});

test('the committed Apple client_id entry lists App B\'s, BecomingOne\'s and Simple Rituals\' bundle ids as applied in production (GOO-1009, BOI-24, SIM-236)', () => {
  // The owner appended com.feelingmindful.awareness (GOO-1009) and com.feelingmindful.becomingone
  // (BOI-24) on 2026-10-08. Nick added com.feelingmindful.simplerituals (SIM-236) in the Supabase
  // dashboard (Authentication > Providers > Apple) on 2026-10-23. So GoTrue accepts their Apple
  // id_tokens and bind-session maps them to app=shanks, app=becomingone and app=simplerituals. No
  // owner step is pending.
  const committed = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  const entry = committed.differences.find((e) => e.toml_key === 'auth.external.apple.client_id');
  assert.equal(
    entry.prod,
    'com.feelingmindful.goodparts.auth,com.feelingmindful.goodparts,com.feelingmindful.awareness,com.feelingmindful.becomingone,com.feelingmindful.simplerituals',
  );
  assert.equal(entry.pending, undefined, 'the owner steps have landed');
  assert.match(entry.reason, /GOO-1009/);
  assert.match(entry.reason, /BOI-24/);
  assert.match(entry.reason, /SIM-236/);
  assert.match(entry.reason, /2026-10-08/);
  assert.match(entry.reason, /2026-10-23/);
  assert.match(entry.reason, /SIM-236, added by Nick in the Supabase dashboard under Authentication > Providers > Apple/);
});
