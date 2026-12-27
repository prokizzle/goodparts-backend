#!/usr/bin/env node
/**
 * Fails when production's Auth config differs from `supabase/config.toml` in a way the drift
 * manifest does not record, or when a manifest entry no longer matches (GOO-922).
 *
 * WHY. config.toml's `[auth]` describes the LOCAL stack. Production is configured in the
 * dashboard, and the GitHub integration does not sync `[auth]` to it (no `[remotes]` block,
 * which `check-no-remotes.mjs` keeps that way). The two had drifted apart in a dozen fields
 * nobody had written down (GOO-828, #783). `supabase/manifests/auth-config-drift.json` lists
 * each intentional difference with its reason; this script reads production and holds the two
 * to it in both directions:
 *   - undocumented drift: a compared key differs and has no manifest entry;
 *   - stale entry: an entry's local or prod value is not what is there now, or the key no
 *     longer differs at all.
 * An entry may also carry `pending` ({ prod, issue, step }): a production change an owner still
 * has to make (GOO-1009). It loosens nothing: production is still held to `prod`, the run prints
 * the pending change, and once production holds `pending.prod` the run fails ("pending change
 * landed") until the manifest moves that value into `prod` and drops `pending`.
 * It also reads the branch list and checks that production is still the integration's default
 * branch and follows the git branch the manifest names. The integration's own settings
 * (deploy to production, automatic branching, config sync) are not in the Management API; see
 * GOO-922 for what was tried.
 *
 * READ-ONLY BY CONSTRUCTION. The only network call is `fetchJson`, which always sends GET. No
 * other HTTP verb appears in this file, and the test suite asserts that. Changing production
 * auth stays a person's job in the dashboard.
 *
 * SECRETS. The token is only ever put in the Authorization header. A value from a field whose
 * name looks secret (secret, token, password, key, sid) is printed as `<redacted>`, and
 * `env(...)` values in config.toml are never read as values at all.
 *
 * VALUES are compared in config.toml terms: inverted API booleans are flipped back
 * (`disable_signup` -> `enable_signup`), comma lists become arrays, durations are seconds, and
 * the Go-template escape in templates is removed, as the CLI renders it.
 *
 * Credentials: SUPABASE_ACCESS_TOKEN (personal access token), same as the other drift checks.
 *
 * USAGE
 *   node scripts/check-auth-drift.mjs [--project-ref <ref>] [--config <path>] [--manifest <path>]
 *
 * Exit codes: 0 in sync with the manifest, 1 drift or the check could not run. A check that
 * could not read production has verified nothing, so it never exits 0.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseToml } from './toml-config.mjs';

const API = 'https://api.supabase.com';
const DEFAULT_CONFIG = fileURLToPath(new URL('../../supabase/config.toml', import.meta.url));
const DEFAULT_MANIFEST = fileURLToPath(
  new URL('../../supabase/manifests/auth-config-drift.json', import.meta.url),
);
export const SECRET_OMITTED = 'secret/omitted';

/**
 * config.toml key -> GET config/auth field, with how to compare them. Kinds: `string`, `bool`,
 * `int`, `not` (API boolean is the inverse), `list` (API comma string), `duration` (TOML "5s",
 * API seconds), `template` (TOML carries the CLI's Go-template escape).
 */
const field = (toml, api, kind = 'string') => ({ toml, api, kind });
export const FIELD_MAP = [
  field('auth.site_url', 'site_url'),
  field('auth.additional_redirect_urls', 'uri_allow_list', 'list'),
  field('auth.jwt_expiry', 'jwt_exp', 'int'),
  field('auth.enable_refresh_token_rotation', 'refresh_token_rotation_enabled', 'bool'),
  field('auth.refresh_token_reuse_interval', 'security_refresh_token_reuse_interval', 'int'),
  field('auth.enable_signup', 'disable_signup', 'not'),
  field('auth.enable_anonymous_sign_ins', 'external_anonymous_users_enabled', 'bool'),
  field('auth.enable_manual_linking', 'security_manual_linking_enabled', 'bool'),
  field('auth.minimum_password_length', 'password_min_length', 'int'),
  field('auth.password_requirements', 'password_required_characters', 'password'),
  field('auth.rate_limit.email_sent', 'rate_limit_email_sent', 'int'),
  field('auth.rate_limit.sms_sent', 'rate_limit_sms_sent', 'int'),
  field('auth.rate_limit.anonymous_users', 'rate_limit_anonymous_users', 'int'),
  field('auth.rate_limit.token_refresh', 'rate_limit_token_refresh', 'int'),
  field('auth.rate_limit.sign_in_sign_ups', 'rate_limit_otp', 'int'),
  field('auth.rate_limit.token_verifications', 'rate_limit_verify', 'int'),
  field('auth.rate_limit.web3', 'rate_limit_web3', 'int'),
  field('auth.email.enable_signup', 'external_email_enabled', 'bool'),
  field('auth.email.double_confirm_changes', 'mailer_secure_email_change_enabled', 'bool'),
  field('auth.email.enable_confirmations', 'mailer_autoconfirm', 'not'),
  field('auth.email.secure_password_change', 'security_update_password_require_reauthentication', 'bool'),
  field('auth.email.max_frequency', 'smtp_max_frequency', 'duration'),
  field('auth.email.otp_length', 'mailer_otp_length', 'int'),
  field('auth.email.otp_expiry', 'mailer_otp_exp', 'int'),
  field('auth.sms.enable_signup', 'external_phone_enabled', 'bool'),
  field('auth.sms.enable_confirmations', 'sms_autoconfirm', 'not'),
  field('auth.sms.template', 'sms_template', 'template'),
  field('auth.sms.max_frequency', 'sms_max_frequency', 'duration'),
  field('auth.sms.twilio.account_sid', 'sms_twilio_account_sid'),
  field('auth.sms.twilio.message_service_sid', 'sms_twilio_message_service_sid'),
  field('auth.mfa.max_enrolled_factors', 'mfa_max_enrolled_factors', 'int'),
  field('auth.mfa.totp.enroll_enabled', 'mfa_totp_enroll_enabled', 'bool'),
  field('auth.mfa.totp.verify_enabled', 'mfa_totp_verify_enabled', 'bool'),
  field('auth.mfa.phone.enroll_enabled', 'mfa_phone_enroll_enabled', 'bool'),
  field('auth.mfa.phone.verify_enabled', 'mfa_phone_verify_enabled', 'bool'),
  field('auth.mfa.phone.otp_length', 'mfa_phone_otp_length', 'int'),
  field('auth.mfa.phone.template', 'mfa_phone_template', 'template'),
  field('auth.mfa.phone.max_frequency', 'mfa_phone_max_frequency', 'duration'),
  field('auth.external.apple.enabled', 'external_apple_enabled', 'bool'),
  field('auth.external.apple.client_id', 'external_apple_client_id'),
  field('auth.external.apple.email_optional', 'external_apple_email_optional', 'bool'),
  field('auth.web3.solana.enabled', 'external_web3_solana_enabled', 'bool'),
  field('auth.oauth_server.enabled', 'oauth_server_enabled', 'bool'),
  field('auth.oauth_server.authorization_url_path', 'oauth_server_authorization_path'),
  field('auth.oauth_server.allow_dynamic_registration', 'oauth_server_allow_dynamic_registration', 'bool'),
  field('auth.hook.custom_access_token.enabled', 'hook_custom_access_token_enabled', 'bool'),
  field('auth.hook.custom_access_token.uri', 'hook_custom_access_token_uri', 'string'),
];
const BY_TOML = new Map(FIELD_MAP.map((entry) => [entry.toml, entry]));

/**
 * Active [auth] keys deliberately not compared, and why. Anything not here and not in
 * FIELD_MAP fails the run, so a new key cannot be skipped silently.
 */
export const NOT_COMPARED = [
  [/^auth\.enabled$/, 'switches the local Auth container on; no config/auth field'],
  [/^auth\.sms\.twilio\.enabled$/, 'the CLI derives sms_provider from it; phone sign-in itself is auth.sms.enable_signup, compared'],
  [/^auth\.sms\.twilio\.auth_token$/, 'secret (env()); never read'],
  [/^auth\.external\.apple\.secret$/, 'secret (env()); never read'],
  [/^auth\.external\.apple\.(redirect_uri|url|skip_nonce_check)$/, 'no such field in GET config/auth (checked 2026-10-02)'],
  [/^auth\.third_party\.[^.]+\.enabled$/, 'served by config/auth/third-party-auth, not config/auth'],
];

const SECRET_NAME = /(secret|token|password|_key|_sid)$/i;
// The CLI's password_requirements values and the character sets it sends for them: the enum of
// password_required_characters in the Management API's OpenAPI spec (checked 2026-10-02).
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SYMBOLS = '!@#$%^&*()_+-=[]{};\'\\\\:"|<>?,./`~';
export const PASSWORD_SETS = new Map([
  ['', ''],
  ['letters_digits', `${LOWER}${UPPER}:0123456789`],
  ['lower_upper_letters_digits', `${LOWER}:${UPPER}:0123456789`],
  ['lower_upper_letters_digits_symbols', `${LOWER}:${UPPER}:0123456789:${SYMBOLS}`],
]);

const show = (value) => JSON.stringify(value);

/** A printable value: `<redacted>` for a non-empty value in a secret-named field. */
export function redactValue(apiField, value) {
  const empty = value === '' || value === null || value === undefined;
  return SECRET_NAME.test(apiField) && !empty ? '<redacted>' : show(value);
}

/** A TOML scalar or one-line array of strings, as written; throws on anything else. */
function parseRaw(key, raw) {
  if (raw === 'true' || raw === 'false') return raw === 'true';
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (/^'[^']*'$/.test(raw)) return raw.slice(1, -1);
  try {
    const value = JSON.parse(raw);
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value;
  } catch {
    // Falls through: a multi-line or inline-table value is a spelling this reader cannot see.
  }
  throw new Error(`${key}: cannot read value ${raw}; write it on one line`);
}

const DURATION_UNITS = { s: 1, m: 60, h: 3600 };
function seconds(key, value) {
  const match = /^(\d+)([smh])$/.exec(String(value));
  if (!match) throw new Error(`${key}: ${show(value)} is not a duration like "5s"`);
  return Number(match[1]) * DURATION_UNITS[match[2]];
}

/** Removes the CLI's Go-template escape: {{ `{{ .Code }}` }} renders as {{ .Code }}. */
const renderTemplate = (text) => text.replace(/\{\{\s*`([^`]*)`\s*\}\}/g, (_m, inner) => inner);

function toComparable({ toml, kind }, value) {
  if (kind === 'duration') return seconds(toml, value);
  if (kind === 'password' && !PASSWORD_SETS.has(value)) {
    throw new Error(`${toml}: ${show(value)} is not one of ${[...PASSWORD_SETS.keys()].map(show).join(', ')}`);
  }
  if (kind === 'template') return renderTemplate(value);
  return value;
}

/** Active [auth] values of config.toml in comparable form, keyed by dotted TOML key. */
export function localAuthValues(text) {
  const { assignments } = parseToml(text);
  const auth = assignments.filter(({ segments }) => segments[0] === 'auth');
  const values = new Map();
  for (const { segments, raw } of auth) {
    const key = segments.join('.');
    const count = auth.filter((other) => other.segments.join('.') === key).length;
    if (count > 1) throw new Error(`${key} is set ${count} times in config.toml`);
    if (NOT_COMPARED.some(([pattern]) => pattern.test(key))) continue;
    const mapping = BY_TOML.get(key);
    if (!mapping) {
      throw new Error(`${key} is neither compared (FIELD_MAP) nor listed in NOT_COMPARED`);
    }
    if (/^["']?env\(/.test(raw)) throw new Error(`${key}: compared key holds a secret (env()); move it to NOT_COMPARED`);
    values.set(key, toComparable(mapping, parseRaw(key, raw)));
  }
  return values;
}

function fromApi({ toml, kind }, value) {
  if (kind === 'not') return value === null || value === undefined ? value : !value;
  if (kind === 'list') return value ? String(value).split(',').map((url) => url.trim()) : [];
  if (kind === 'password') {
    const name = [...PASSWORD_SETS].find(([, chars]) => chars === (value ?? ''))?.[0];
    return name ?? `<unrecognised character set for ${toml}>`;
  }
  if (kind === 'string' || kind === 'template') return value ?? '';
  return value;
}

/** Production's config/auth body in config.toml terms, keyed by dotted TOML key. */
export function prodInTomlTerms(body) {
  return new Map(FIELD_MAP.map((mapping) => [mapping.toml, fromApi(mapping, body[mapping.api])]));
}

/**
 * Compared keys whose API field is absent from the config/auth body. fromApi() reads a missing
 * string or list field as '' or [], which equals an empty local value, so a renamed or dropped
 * field would otherwise compare equal and stop being guarded without a word.
 */
export function missingApiFields(local, body) {
  return [...local.keys()]
    .map((key) => BY_TOML.get(key))
    .filter(({ api }) => !Object.hasOwn(body ?? {}, api))
    .map(({ toml, api }) => `API field ${api} (${toml}) is missing from config/auth`);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const ISSUE_KEY = /^[A-Z][A-Z0-9]*-\d+$/;

/** Structural problems with an entry's optional `pending` change; empty when absent or usable. */
function pendingProblems(name, entry) {
  if (!('pending' in entry)) return [];
  const { pending } = entry;
  if (pending === null || typeof pending !== 'object' || Array.isArray(pending)) {
    return [`${name}: pending must be an object { prod, issue, step }`];
  }
  const problems = [];
  if (!('prod' in pending)) problems.push(`${name}: pending needs prod`);
  else if (pending.prod === undefined || pending.prod === null) {
    problems.push(`${name}: pending.prod must be a value (the setting production will hold)`);
  } else if (pending.prod === SECRET_OMITTED) {
    problems.push(`${name}: pending.prod cannot be "${SECRET_OMITTED}"`);
  } else if (same(pending.prod, entry.prod)) problems.push(`${name}: pending.prod must differ from prod`);
  else if (same(pending.prod, entry.local)) {
    // Production reaching local would end the difference; that is a stale entry, not a pending one.
    problems.push(`${name}: pending.prod must differ from local; delete the entry when prod reaches local`);
  }
  if (typeof pending.issue !== 'string' || !ISSUE_KEY.test(pending.issue)) {
    problems.push(`${name}: pending needs an issue key like GOO-1009`);
  }
  if (typeof pending.step !== 'string' || pending.step.trim() === '') {
    problems.push(`${name}: pending needs a step (what the owner changes)`);
  }
  return problems;
}

/** Structural problems with the manifest; empty when it is usable. */
export function validateManifest(manifest) {
  const problems = [];
  if (typeof manifest?.project_ref !== 'string') problems.push('manifest has no project_ref');
  const entries = Array.isArray(manifest?.differences) ? manifest.differences : [];
  if (!Array.isArray(manifest?.differences)) problems.push('manifest has no differences array');
  for (const entry of entries) {
    const mapping = BY_TOML.get(entry.toml_key);
    const name = entry.toml_key ?? '<no toml_key>';
    if (!mapping) problems.push(`${name}: not a compared key`);
    else if (entry.api_field !== mapping.api) problems.push(`${name}: api_field must be ${mapping.api}`);
    if (!('local' in entry) || !('prod' in entry)) problems.push(`${name}: needs local and prod`);
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') problems.push(`${name}: needs a reason`);
    if (entry.prod === SECRET_OMITTED && mapping && !SECRET_NAME.test(mapping.api)) {
      // The sentinel matches any non-empty value, so on an ordinary field it would hide all drift.
      problems.push(`${name}: "${SECRET_OMITTED}" is only for secret-named fields`);
    }
    problems.push(...pendingProblems(name, entry));
    const count = entries.filter((other) => other.toml_key === entry.toml_key).length;
    if (count > 1 && entries.indexOf(entry) === entries.findIndex((o) => o.toml_key === entry.toml_key)) {
      problems.push(`${name}: listed ${count} times`);
    }
  }
  return problems;
}

/** Whether a manifest prod value describes what production holds. */
function prodMatches(expected, actual) {
  if (expected === SECRET_OMITTED) return actual !== '' && actual !== null && actual !== undefined;
  return same(expected, actual);
}

/**
 * Compares every mapped key present in config.toml. Returns `{ compared, documented, failures }`;
 * neither the failure text nor the documented values carry a secret-named field's value.
 */
export function diffAuth({ local, prod, manifest }) {
  const entries = new Map(manifest.differences.map((entry) => [entry.toml_key, entry]));
  const failures = [];
  const documented = [];
  let compared = 0;
  for (const [key, localValue] of local) {
    const { api } = BY_TOML.get(key);
    const prodValue = prod.get(key);
    const entry = entries.get(key);
    entries.delete(key);
    compared += 1;
    const differs = !same(localValue, prodValue);
    const sides = `local ${redactValue(api, localValue)}, prod ${redactValue(api, prodValue)}`;
    if (!differs && entry) {
      failures.push(`stale manifest entry: ${key} (${api}): local and prod no longer differ (${sides})`);
    } else if (differs && !entry) {
      failures.push(`undocumented drift: ${key} (${api}): ${sides}`);
    } else if (differs && !same(entry.local, localValue)) {
      failures.push(`stale manifest entry: ${key} (${api}): local is now ${redactValue(api, localValue)}`);
    } else if (differs && !prodMatches(entry.prod, prodValue) && entry.pending && same(entry.pending.prod, prodValue)) {
      failures.push(
        `pending change landed: ${key} (${api}): prod is now ${redactValue(api, prodValue)} ` +
          `(${entry.pending.issue}); move it into prod and drop pending`,
      );
    } else if (differs && !prodMatches(entry.prod, prodValue)) {
      failures.push(`stale manifest entry: ${key} (${api}): prod is now ${redactValue(api, prodValue)}`);
    } else if (differs) {
      // Printable values only, so a secret-named field's value never leaves this function.
      const item = { key, api, local: redactValue(api, localValue), prod: redactValue(api, prodValue) };
      documented.push(
        entry.pending
          ? {
              ...item,
              pending: {
                issue: entry.pending.issue,
                prod: redactValue(api, entry.pending.prod),
                step: entry.pending.step,
              },
            }
          : item,
      );
    }
  }
  for (const key of entries.keys()) {
    failures.push(`stale manifest entry: ${key} is not set in config.toml`);
  }
  return { compared, documented, failures };
}

/** Problems with production's place in the integration's branch list; empty when as expected. */
export function checkDefaultBranch(branches, { projectRef, gitBranch }) {
  const defaults = (Array.isArray(branches) ? branches : []).filter((branch) => branch.is_default);
  if (defaults.length !== 1) return [`expected one default branch, found ${defaults.length}: no default branch is unverifiable`];
  const [branch] = defaults;
  const problems = [];
  if (branch.project_ref !== projectRef) {
    problems.push(`default branch is project ${show(branch.project_ref)}, expected ${show(projectRef)}`);
  }
  if (branch.git_branch !== gitBranch) {
    problems.push(`production follows git branch ${show(branch.git_branch)}, expected ${show(gitBranch)}`);
  }
  return problems;
}

/** The single network call in this file. GET only; the token goes in the header and nowhere else. */
export async function fetchJson(path, token, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(`${API}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}`);
  return response.json();
}

/** The whole check; returns the exit code. `log` receives every output line. */
export async function runDriftCheck({ configText, manifest, projectRef, token, fetchImpl, log }) {
  const problems = validateManifest(manifest);
  if (!token) problems.push('SUPABASE_ACCESS_TOKEN is not set; production was not read');
  if (problems.length > 0) {
    for (const problem of problems) log(`error: ${problem}`);
    return 1;
  }
  try {
    const local = localAuthValues(configText);
    const body = await fetchJson(`/v1/projects/${projectRef}/config/auth`, token, fetchImpl);
    const branches = await fetchJson(`/v1/projects/${projectRef}/branches`, token, fetchImpl);
    const result = diffAuth({ local, prod: prodInTomlTerms(body), manifest });
    const gitBranch = manifest.integration?.default_git_branch ?? 'main';
    const branchProblems = checkDefaultBranch(branches, { projectRef, gitBranch });
    const failures = [...missingApiFields(local, body), ...result.failures, ...branchProblems];
    for (const entry of result.documented) {
      log(`documented: ${entry.key}: local ${entry.local}, prod ${entry.prod}`);
      if (entry.pending) {
        const { issue, prod, step } = entry.pending;
        log(`pending (${issue}): ${entry.key}: prod is to become ${prod}: ${step}`);
      }
    }
    for (const failure of failures) log(`FAIL ${failure}`);
    log(
      `${result.compared} keys compared, ${result.documented.length} documented differences, ` +
        `${failures.length} failures; ` +
        (branchProblems.length === 0
          ? `production ${projectRef} follows git ${show(gitBranch)}`
          : `production ${projectRef} expected on git ${show(gitBranch)}, see FAIL above`),
    );
    return failures.length === 0 ? 0 : 1;
  } catch (error) {
    log(`error: ${error.message}`);
    return 1;
  }
}

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

async function main(argv) {
  const manifestPath = argValue(argv, '--manifest') ?? DEFAULT_MANIFEST;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return runDriftCheck({
    configText: readFileSync(argValue(argv, '--config') ?? DEFAULT_CONFIG, 'utf8'),
    manifest,
    projectRef: argValue(argv, '--project-ref') ?? manifest.project_ref,
    token: process.env.SUPABASE_ACCESS_TOKEN ?? '',
    fetchImpl: globalThis.fetch,
    log: (line) => console.log(line),
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
