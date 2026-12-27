#!/usr/bin/env node
/**
 * Fails unless `supabase/config.toml` keeps `[auth.sms] enable_confirmations = true` (GOO-828).
 *
 * With confirmations off, `updateUser({ phone })` sets `phone_confirmed_at` without sending an
 * OTP, so any session can claim a number it does not hold (measured on local GoTrue v2.196.0
 * in the GOO-822 spike, ADR 021). Production already has `sms_autoconfirm = false`, i.e.
 * confirmations on (ADR 021 D14e); this keeps the repo from drifting back.
 *
 * The check is unconditional. The issue first asked for "off is fine while SMS is off", and
 * the SMS identity compliance check (2026-09-30, req 20) tightened it: confirmations must be
 * on whether or not SMS signup or a provider is enabled. When they are off, the report also
 * names SMS signup and every enabled `[auth.sms.<provider>]`, which is redundant for the exit
 * code but says how close the file is to the unsafe state.
 *
 * A `[remotes.<name>.auth.sms] enable_confirmations` override must be `true` as well.
 *
 * Fails closed: a missing key, a non-boolean value, or a key set more than once is a
 * violation, because GoTrue's default is off and a spelling the reader cannot see must not
 * read as "on".
 *
 * Run in CI through `check-auth-config.test.mjs`, which checks the real tree and a flipped copy
 * of it: by the required `ci` job in ci.yml (unguarded, so it gates every merge) and by the
 * optional backend-scripts.yml.
 *
 * USAGE
 *   node scripts/check-auth-config.mjs           # checks supabase/config.toml
 *   node scripts/check-auth-config.mjs <path>    # checks another file
 *   node scripts/check-auth-config.mjs -         # checks stdin
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseToml } from './toml-config.mjs';

const DEFAULT_CONFIG = fileURLToPath(new URL('../../supabase/config.toml', import.meta.url));

/** Tables under [auth.sms] that are not providers. */
const NON_PROVIDER_TABLES = new Set(['test_otp']);

const isPath = (segments, ...expected) =>
  segments.length === expected.length && expected.every((part, i) => segments[i] === part);

const describe = (raw) => (raw === undefined ? 'nothing' : raw);

/** Every assignment to `auth.sms.<key>`. */
function smsAssignments(assignments, key) {
  return assignments.filter(({ segments }) => isPath(segments, 'auth', 'sms', key));
}

/** `[auth.sms.<provider>] enabled = true` entries, by provider name. */
function enabledProviders(assignments) {
  return assignments
    .filter(
      ({ segments, raw }) =>
        segments.length === 4 &&
        segments[0] === 'auth' &&
        segments[1] === 'sms' &&
        segments[3] === 'enabled' &&
        !NON_PROVIDER_TABLES.has(segments[2]) &&
        raw === 'true',
    )
    .map(({ segments, line }) => ({ provider: segments[2], line }));
}

/**
 * `[remotes.<name>.auth.sms] enable_confirmations` set to anything but `true`.
 *
 * A `[remotes.<name>]` block is the spelling the Supabase GitHub integration applies to a
 * persistent or production remote on merge, so an override there is the most dangerous place
 * for confirmations to go off (review on #783). Absent is fine: the remote inherits the
 * top-level value checked below.
 */
function remoteOverrideViolations(assignments) {
  return assignments
    .filter(
      ({ segments, raw }) =>
        segments.length === 5 &&
        segments[0] === 'remotes' &&
        isPath(segments.slice(2), 'auth', 'sms', 'enable_confirmations') &&
        raw !== 'true',
    )
    .map(
      ({ segments, line, raw }) =>
        `[remotes.${segments[1]}.auth.sms] enable_confirmations must be true, found ${raw} (line ${line})`,
    );
}

/** Human-readable violations; an empty array means the config is safe. */
export function smsConfirmationViolations(text) {
  const { assignments } = parseToml(text);
  const remoteViolations = remoteOverrideViolations(assignments);
  return [...topLevelViolations(assignments), ...remoteViolations];
}

/** Violations of the top-level `[auth.sms] enable_confirmations` and what it gates. */
function topLevelViolations(assignments) {
  const confirmations = smsAssignments(assignments, 'enable_confirmations');

  if (confirmations.length > 1) {
    const lines = confirmations.map(({ line }) => line).join(', ');
    return [`[auth.sms] enable_confirmations is set ${confirmations.length} times (lines ${lines})`];
  }

  const [setting] = confirmations;
  if (setting?.raw === 'true') return [];

  const where = setting ? ` (line ${setting.line})` : '';
  const violations = [
    `[auth.sms] enable_confirmations must be true, found ${describe(setting?.raw)}${where}`,
  ];

  for (const { line, raw } of smsAssignments(assignments, 'enable_signup')) {
    if (raw === 'true') {
      violations.push(
        `[auth.sms] enable_signup = true while enable_confirmations is not true (line ${line})`,
      );
    }
  }
  for (const { provider, line } of enabledProviders(assignments)) {
    violations.push(
      `[auth.sms.${provider}] enabled = true while enable_confirmations is not true (line ${line})`,
    );
  }
  return violations;
}

function main(argv) {
  const source = argv[0] ?? DEFAULT_CONFIG;
  const text = source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8');
  const violations = smsConfirmationViolations(text);
  if (violations.length === 0) {
    console.log(`ok: [auth.sms] enable_confirmations = true in ${source}`);
    return 0;
  }
  console.error(`SMS confirmation guard failed for ${source} (GOO-828):`);
  for (const violation of violations) console.error(`  - ${violation}`);
  console.error(
    'With confirmations off, updateUser({ phone }) confirms a number without an OTP (ADR 021).',
  );
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
