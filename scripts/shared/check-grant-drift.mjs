#!/usr/bin/env node
/**
 * Fails when production's client grant surface or its policy set differs from what the
 * migrations produce (GOO-658). Unattended: meant for the daily drift schedule.
 *
 * WHY THIS EXISTS. GOO-656's cause was production drift the repository could not see. Four
 * FOR ALL owner policies -- rate_limits_owner_all and three siblings -- existed in production
 * and in no migration on any ref, and they are what turned a latent default grant into a live
 * quota reset. check-migration-drift.mjs compares only the LIST of applied migrations, and the
 * pgTAP suite runs on a throwaway stack built from those migrations, so neither could see a
 * grant or policy created out of band. This one asks production directly.
 *
 * ONE SOURCE OF TRUTH. The expected state is not restated here. It is read out of
 * supabase/tests/client_grant_surface_test.sql, which already asserts the exact client
 * surface -- table, column and SECURITY DEFINER function privileges, and every policy in public
 * and (since GOO-935) storage -- on a stack built from migrations. For each of that file's
 * set_eq assertions this extracts BOTH halves: the query, which it runs against production,
 * and the expected rows, which it diffs the result against. So "what production should look
 * like" and "what CI proves the migrations produce" cannot come apart: they are the same text.
 *
 * READ-ONLY BY CONSTRUCTION. Queries go to the Management API's read-only endpoint, which runs
 * them as supabase_read_only_user inside a read-only transaction; a write is refused with
 * 25006 (verified 2026-09-18). check-migration-drift.mjs promises that CI is never given
 * permission to change production schema, and this keeps that promise even if this script
 * were wrong.
 *
 * Credentials: SUPABASE_ACCESS_TOKEN (a personal access token), same as the migration drift
 * check, and --project-ref.
 *
 * Usage:
 *   node scripts/check-grant-drift.mjs --project-ref <ref>
 *
 * Exit codes: 0 in sync, 1 drift or the check could not run. There is no third state: a
 * check that could not reach production has verified nothing, and reporting that as success
 * is the failure this family of scripts exists to prevent.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SURFACE_TEST = 'supabase/tests/client_grant_surface_test.sql';
const API = 'https://api.supabase.com/v1/projects';

/**
 * Rows production carries that no stack built from these migrations can, and why each is not
 * drift. Keyed by the description of the assertion it belongs to, then by the row joined with
 * '|'. An explicit list with reasons rather than a silent filter, so nothing is hidden: a
 * platform object that starts mattering has to be moved out of here by hand.
 */
export const PLATFORM_ROWS = {
  'the clients can execute exactly the SECURITY DEFINER functions they call, and no others': {
    'rls_auto_enable()|anon':
      "Supabase platform's event-trigger helper, not created by any migration here. It reads " +
      'pg_event_trigger_ddl_commands(), which raises outside an event trigger, so a direct client ' +
      'call fails before doing anything.',
    'rls_auto_enable()|authenticated': 'As above.',
  },
};

/**
 * Every set_eq(<query>, <expected values>, <description>) in the surface test.
 *
 * Throws when the file does not have the shape this depends on, rather than returning fewer
 * checks: a parser that quietly finds nothing would report production as in sync.
 */
export function extractSurfaceChecks(sql) {
  const checks = [];
  const pattern = /select set_eq\(\s*\$\$([\s\S]*?)\$\$\s*,\s*\$\$\s*values([\s\S]*?)\$\$\s*,\s*'((?:[^']|'')*)'\s*\)/g;
  for (const match of sql.matchAll(pattern)) {
    const [, query, values, description] = match;
    const rows = parseValues(values);
    if (rows.length === 0) throw new Error(`no expected rows parsed for: ${description}`);
    const arity = rows[0].length;
    if (!rows.every((row) => row.length === arity)) {
      throw new Error(`expected rows have mixed widths for: ${description}`);
    }
    checks.push({ description: description.replace(/''/g, "'"), query: query.trim(), rows, arity });
  }
  if (checks.length === 0) throw new Error(`no set_eq assertions found in ${SURFACE_TEST}`);
  return checks;
}

/**
 * The tuples of a VALUES list, as arrays of strings.
 *
 * A scanner rather than a regex, because the values themselves contain parentheses -- a
 * function row is ('claim_anonymous_data(uuid)', 'authenticated') -- and quotes can contain
 * `--` or `(`. Parentheses and comments only count outside a quoted string.
 */
export function parseValues(values) {
  const rows = [];
  let row = null;
  let i = 0;
  while (i < values.length) {
    const ch = values[i];
    if (ch === "'") {
      let field = '';
      i += 1;
      while (i < values.length) {
        if (values[i] === "'" && values[i + 1] === "'") {
          field += "'";
          i += 2;
        } else if (values[i] === "'") {
          i += 1;
          break;
        } else {
          field += values[i];
          i += 1;
        }
      }
      if (row) row.push(field);
      continue;
    }
    if (ch === '-' && values[i + 1] === '-') {
      while (i < values.length && values[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '(') row = [];
    else if (ch === ')' && row) {
      if (row.length > 0) rows.push(row);
      row = null;
    }
    i += 1;
  }
  return rows;
}

/**
 * The query with its columns renamed c1..cN, so the API's row objects have known, distinct
 * keys whatever the query happens to name its expressions.
 */
export function wrapQuery(query, arity) {
  const columns = Array.from({ length: arity }, (_, i) => `c${i + 1}`).join(', ');
  return `select * from (${query}) as q(${columns})`;
}

const key = (row) => row.join('|');

/** Rows in production and not expected, and expected but not in production. */
export function diffRows(expected, actual, platform = {}) {
  const want = new Set(expected.map(key));
  const have = new Set(actual.map(key));
  const extra = [...have].filter((k) => !want.has(k) && !(k in platform)).sort();
  const missing = [...want].filter((k) => !have.has(k)).sort();
  return { extra, missing };
}

/** Runs one read-only query against production. Throws on anything but rows. */
export async function readOnlyQuery(ref, token, sql, fetchImpl = fetch) {
  const response = await fetchImpl(`${API}/${ref}/database/query/read-only`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: sql }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`read-only query failed: HTTP ${response.status}: ${body.slice(0, 300)}`);
  const rows = JSON.parse(body);
  if (!Array.isArray(rows)) throw new Error(`read-only query returned no rows array: ${body.slice(0, 300)}`);
  return rows;
}

/** Every check's diff against production. */
export async function checkDrift(checks, ref, token, fetchImpl = fetch) {
  const results = [];
  for (const check of checks) {
    const rows = await readOnlyQuery(ref, token, wrapQuery(check.query, check.arity), fetchImpl);
    const actual = rows.map((row) => Array.from({ length: check.arity }, (_, i) => String(row[`c${i + 1}`])));
    results.push({ description: check.description, ...diffRows(check.rows, actual, PLATFORM_ROWS[check.description]) });
  }
  return results;
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv) {
  const ref = arg(argv, 'project-ref');
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !token) {
    process.stderr.write('usage: SUPABASE_ACCESS_TOKEN=... check-grant-drift.mjs --project-ref <ref>\n');
    process.exit(1);
  }
  let results;
  try {
    const checks = extractSurfaceChecks(readFileSync(SURFACE_TEST, 'utf8'));
    results = await checkDrift(checks, ref, token);
  } catch (error) {
    // Could not verify. Not a pass.
    process.stderr.write(`grant drift check could not run: ${error.message}\n`);
    process.exit(1);
  }

  const drifted = results.filter((r) => r.extra.length > 0 || r.missing.length > 0);
  for (const r of results) {
    const state = r.extra.length > 0 || r.missing.length > 0 ? 'DRIFT' : 'in sync';
    process.stdout.write(`${state}: ${r.description}\n`);
    for (const row of r.extra) process.stdout.write(`    in production, not in the migrations: ${row}\n`);
    for (const row of r.missing) process.stdout.write(`    in the migrations, missing from production: ${row}\n`);
  }
  if (drifted.length > 0) {
    process.stderr.write(
      `\n${drifted.length} of ${results.length} surfaces differ from what the migrations produce.\n` +
        'A row only in production was created out of band -- find out how before removing it, or it will\n' +
        'come back. A row only in the migrations is a migration that did not apply, or was undone.\n',
    );
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
