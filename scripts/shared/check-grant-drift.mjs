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
 * SEQUENCES (GOO-1001). The file's section 3b holds every sequence in public to an empty ACL for
 * PUBLIC, anon, authenticated and service_role, through a temporary view,
 * client_sequence_grants, and an is_empty over it. extractSequenceCheck lifts that view's body
 * out of the file -- the catalog query, the role list, the extension exclusion and the
 * ALLOWLIST all included -- and asks production the is_empty's own question with the view
 * inlined. Any row back is a sequence grant production holds and the migrations do not: the
 * expectation is "no rows", exactly as in the test, so it is not restated here either. The
 * allowlist is read out too and applied to the result as well as inside the query, so it is
 * honoured even if production runs the query differently.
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

const SEQUENCE_VIEW_HEADER = /create temporary view client_sequence_grants as\b/i;
const SEQUENCE_IS_EMPTY =
  /select is_empty\(\s*\$\$((?:(?!\$\$)[\s\S])*?\bfrom client_sequence_grants\b(?:(?!\$\$)[\s\S])*?)\$\$\s*,\s*'((?:[^']|'')*)'\s*\)/;
const SEQUENCE_ALLOWLIST = /c\.relname\s*<>\s*all\s*\(\s*array\[([^\]]*)\]/i;
const SEQUENCE_REMEDY =
  'A sequence grant to PUBLIC, anon, authenticated or service_role lets that role read the counter ' +
  '(a row count RLS cannot hide) or advance it. Revoke it in a migration, or, if a role truly needs ' +
  'it, add the sequence to the ALLOWLIST in section 3b of the surface test, with its reason.';

/**
 * The sequence assertion of section 3b, as a check with no expected rows: the view's query with
 * the view inlined, plus the allowlisted sequence names.
 *
 * Throws when any piece is missing, rather than checking fewer sequences than the test does.
 */
export function extractSequenceCheck(sql) {
  const header = SEQUENCE_VIEW_HEADER.exec(sql);
  if (!header) throw new Error(`client_sequence_grants view not found in ${SURFACE_TEST}`);
  const rest = stripComments(sql.slice(header.index + header[0].length));
  const end = rest.indexOf(';');
  if (end < 0) throw new Error('client_sequence_grants view has no terminating semicolon');
  const body = rest.slice(0, end).trim();

  const assertion = SEQUENCE_IS_EMPTY.exec(sql);
  if (!assertion) throw new Error(`no is_empty assertion over client_sequence_grants in ${SURFACE_TEST}`);
  const [, outer, description] = assertion;

  const allowed = SEQUENCE_ALLOWLIST.exec(body);
  if (!allowed) throw new Error('client_sequence_grants allowlist clause not found');
  const allowlist = [...allowed[1].matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));

  const query = outer.trim().replace(/\bfrom client_sequence_grants\b/, `from (${body}) as client_sequence_grants`);
  return {
    description: description.replace(/''/g, "'"),
    query,
    rows: [],
    arity: 3,
    allowlist,
    remedy: SEQUENCE_REMEDY,
  };
}

/** SQL with its -- comments removed. Quote-aware: a -- inside a string literal stays. */
export function stripComments(sql) {
  let out = '';
  let quoted = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") quoted = !quoted;
    if (!quoted && ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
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

/**
 * Every check's diff against production. A check with an allowlist drops production rows whose
 * first column it names (the sequence check: relname).
 */
export async function checkDrift(checks, ref, token, fetchImpl = fetch) {
  const results = [];
  for (const check of checks) {
    const rows = await readOnlyQuery(ref, token, wrapQuery(check.query, check.arity), fetchImpl);
    const allowlist = new Set(check.allowlist ?? []);
    const actual = rows
      .map((row) => Array.from({ length: check.arity }, (_, i) => String(row[`c${i + 1}`])))
      .filter((row) => !allowlist.has(row[0]));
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
  let remedies;
  try {
    const sql = readFileSync(SURFACE_TEST, 'utf8');
    const checks = [...extractSurfaceChecks(sql), extractSequenceCheck(sql)];
    results = await checkDrift(checks, ref, token);
    remedies = new Map(checks.filter((c) => c.remedy).map((c) => [c.description, c.remedy]));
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
    if (state === 'DRIFT' && remedies.has(r.description)) process.stdout.write(`    ${remedies.get(r.description)}\n`);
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
