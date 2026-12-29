import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { readMigrations } from './sql-definitions.mjs';

/**
 * A new client-callable SECURITY DEFINER function checks the session's app (GOO-856).
 *
 * 20261008000130 made private.require_app(...) the first declaration or statement of every
 * SECURITY DEFINER function in public that anon or authenticated can execute. The pgTAP coverage
 * test (definer_require_app_coverage_test.sql) holds that on a stack built from the migrations;
 * this one reads the migration text, so it fails without a database, on the PR that adds the
 * function. It flags, in any migration after the guard's:
 *
 *   a `create [or replace] function public.<name>` that is SECURITY DEFINER, whose body does not
 *     call private.require_app( as code, unless the same migration revokes EXECUTE from both anon
 *     and authenticated (Supabase's default privileges grant both, so revoking from PUBLIC alone
 *     is not enough) and grants it back to neither;
 *   an `alter function public.<name> ... security definer`, whose body this cannot see.
 *
 * Rewriting an existing function from an old copy is the likeliest way to lose the guard, and a
 * CREATE OR REPLACE keeps the function's grants, so that is flagged too.
 *
 * It also holds the guard migration's own target list to the classes the pgTAP test pins.
 */

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
const COVERAGE_TEST = new URL('../../supabase/tests/definer_require_app_coverage_test.sql', import.meta.url);
// Found by name, not by version: the version is renumbered to the next free slot when the branch
// is rebased onto main, and a pinned version would then fail as missing.
const GUARD_SUFFIX = '_definer_functions_require_app.sql';
const guardFiles = readdirSync(MIGRATIONS).filter((name) => name.endsWith(GUARD_SUFFIX));
if (guardFiles.length !== 1) {
  throw new Error(`expected exactly one *${GUARD_SUFFIX} migration, found ${guardFiles.length}`);
}
export const GUARD_MIGRATION = guardFiles[0];

/** Client-callable definer functions that need no app guard, and why. */
export const EXEMPT = {
  connector_session_live: 'The GOO-935 liveness probe RLS calls for a connector token; it reads no data.',
  app_session_live: 'The GOO-1170 session-liveness probe storage RLS calls for every app token; it reads no data and must not refuse other apps.',
  rls_auto_enable: "Supabase platform's event-trigger helper (check-grant-drift.mjs PLATFORM_ROWS).",
};

const GUARD = /(?:^|\n)[ \t]*(?:\w+\s+constant\s+boolean\s*:=\s*|select\s+)private\.require_app\(/i;

/** The text up to the parenthesis that closes one already opened, or null when it never closes. */
function untilClose(text) {
  let depth = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && --depth === 0) return text.slice(0, i);
  }
  return null;
}

/** Split on top-level commas only, so numeric(10,2) stays one argument. */
function splitArgs(list) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === '(') depth += 1;
    else if (list[i] === ')') depth -= 1;
    else if (list[i] === ',' && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

const TYPE_ALIASES = {
  timestamptz: 'timestamp with time zone',
  timestamp: 'timestamp without time zone',
  timetz: 'time with time zone',
  int: 'integer',
  int4: 'integer',
  int8: 'bigint',
  int2: 'smallint',
  bool: 'boolean',
  varchar: 'character varying',
  float8: 'double precision',
  float4: 'real',
  decimal: 'numeric',
};
/** First words of the built-in types that are written as several words. */
const MULTIWORD_TYPE_STARTS = new Set(['timestamp', 'time', 'double', 'character', 'bit', 'national']);
const ARG_MODES = new Set(['in', 'out', 'inout', 'variadic']);

/**
 * The identity signature of an argument list, the way Postgres matches overloads: each input
 * argument's type, without its name, mode or default, with common type aliases unified. OUT
 * arguments are not part of a function's identity, so they are dropped.
 */
export function signatureOf(list) {
  return splitArgs(list)
    .map((arg) => {
      const withoutDefault = arg.replace(/\s+(?:default\b|=)[\s\S]*$/i, '');
      let words = withoutDefault.trim().toLowerCase().split(/\s+/);
      if (words[0] === 'out') return null;
      if (ARG_MODES.has(words[0])) words = words.slice(1);
      const typeStart = words[0].replace(/\[\]$|\(.*$/, '');
      if (words.length > 1 && !MULTIWORD_TYPE_STARTS.has(typeStart)) words = words.slice(1);
      const type = words.join(' ');
      const base = type.replace(/(\[\])+$/, '');
      const arrays = type.slice(base.length);
      return (TYPE_ALIASES[base] ?? base) + arrays;
    })
    .filter((type) => type !== null)
    .join(',');
}

/** Every `create [or replace] function public.<name>(...)` in a migration, with its parts. */
export function functionDefinitions(sql) {
  const found = [];
  const header = /\bcreate\s+(?:or\s+replace\s+)?function\s+public\.([a-z0-9_]+)\s*\(/gi;
  for (const match of sql.matchAll(header)) {
    const rest = sql.slice(match.index + match[0].length);
    const args = untilClose(rest);
    if (args === null) throw new Error(`public.${match[1]}: argument list is not closed`);
    const open = /\bas\s+(\$\w*\$)/i.exec(rest);
    if (!open) throw new Error(`public.${match[1]}: no dollar-quoted body found`);
    const bodyStart = open.index + open[0].length;
    const close = rest.indexOf(open[1], bodyStart);
    if (close < 0) throw new Error(`public.${match[1]}: body is not closed`);
    const end = rest.indexOf(';', close + open[1].length);
    found.push({
      name: match[1].toLowerCase(),
      signature: signatureOf(args),
      offset: match.index,
      attributes: rest.slice(0, open.index) + ' ' + rest.slice(close + open[1].length, end < 0 ? undefined : end),
      body: rest.slice(bodyStart, close),
    });
  }
  return found;
}

/**
 * The roles a statement list grants or revokes on one overload of public.<name>, after `offset`.
 * A statement with an argument list applies only to the overload whose signature it names; one
 * without an argument list applies to every overload of the name.
 */
function rolesFor(sql, verb, name, signature, offset) {
  const preposition = verb === 'revoke' ? 'from' : 'to';
  const pattern = new RegExp(
    `\\b${verb}\\s+(?:all|execute)(?:\\s+privileges)?\\s+on\\s+function\\s+public\\.${name}\\b\\s*(\\(([^;]*?)\\))?\\s+${preposition}\\s+([^;]+);`,
    'gi');
  const roles = new Set();
  for (const m of sql.matchAll(pattern)) {
    if (m.index < offset) continue;
    if (m[1] !== undefined && signatureOf(m[2]) !== signature) continue;
    for (const role of m[3].split(',')) roles.add(role.trim().toLowerCase());
  }
  return roles;
}

/**
 * Whether a migration leaves one overload of public.<name> executable by anon or authenticated.
 * New functions in public carry EXECUTE for PUBLIC (and Supabase's default privileges for anon and
 * authenticated), so only a revoke from all three locks one down, and a later grant to any of them
 * reopens it.
 */
export function clientCallable(sql, name, signature, offset) {
  const revoked = rolesFor(sql, 'revoke', name, signature, offset);
  const granted = rolesFor(sql, 'grant', name, signature, offset);
  if (['anon', 'authenticated', 'public'].some((role) => granted.has(role))) return true;
  return !(revoked.has('public') && revoked.has('anon') && revoked.has('authenticated'));
}

/** Violations in one migration: `<file>: public.<name> <why>`. */
export function violations({ name: file, sql }) {
  const out = [];
  for (const def of functionDefinitions(sql)) {
    if (!/\bsecurity\s+definer\b/i.test(def.attributes)) continue;
    if (Object.hasOwn(EXEMPT, def.name)) continue;
    if (!clientCallable(sql, def.name, def.signature, def.offset)) continue;
    if (!GUARD.test(def.body)) {
      out.push(`${file}: public.${def.name} is a client-callable SECURITY DEFINER function without private.require_app()`);
    }
  }
  const alter = /\balter\s+function\s+public\.([a-z0-9_]+)\s*(?:\([^)]*\))?[^;]*\bsecurity\s+definer\b/gi;
  for (const [, name] of sql.matchAll(alter)) {
    if (!Object.hasOwn(EXEMPT, name.toLowerCase())) {
      out.push(`${file}: public.${name} is made SECURITY DEFINER by ALTER, so its guard cannot be checked; redefine it with private.require_app()`);
    }
  }
  return out;
}

/** Violations across every migration after the guard migration. */
export function laterViolations(migrations) {
  return migrations.filter((m) => m.name > GUARD_MIGRATION).flatMap(violations);
}

// ---- The migrations ----------------------------------------------------------------------------

test('every client-callable SECURITY DEFINER function a later migration defines calls private.require_app', () => {
  const migrations = readMigrations(MIGRATIONS);
  assert.ok(migrations.some((m) => m.name === GUARD_MIGRATION), `${GUARD_MIGRATION} is missing`);
  assert.deepEqual(laterViolations(migrations), []);
});

/**
 * The client-callable definer functions migrations after the guard's add, as `<class> <sig>`: the
 * class their guard names (`all` when it admits becomingone, else `gp`).
 */
export function laterTargets(migrations, known) {
  // sig -> { name, signature, cls, open }, in migration order. A later migration that does not
  // redefine a function can still open it with a grant or close it with a revoke (GOO-1040's
  // begin_entry_delete is revoked where it is defined and granted by a migration of its own).
  const defs = new Map();
  const later = migrations.filter((m) => m.name > GUARD_MIGRATION).sort((a, b) => a.name.localeCompare(b.name));
  for (const { sql } of later) {
    const defined = new Set();
    for (const def of functionDefinitions(sql)) {
      const sig = `${def.name}(${def.signature})`;
      const apps = /private\.require_app\(([^)]*)\)/i.exec(def.body)?.[1];
      defined.add(sig);
      if (!apps || known.has(sig)) { defs.delete(sig); continue; }
      defs.set(sig, {
        name: def.name, signature: def.signature, cls: apps.includes('becomingone') ? 'all' : 'gp',
        open: clientCallable(sql, def.name, def.signature, def.offset),
      });
    }
    for (const [sig, def] of defs) {
      if (defined.has(sig)) continue;
      const granted = rolesFor(sql, 'grant', def.name, def.signature, 0);
      const revoked = rolesFor(sql, 'revoke', def.name, def.signature, 0);
      const clientRoles = ['anon', 'authenticated', 'public'];
      if (clientRoles.some((role) => granted.has(role))) defs.set(sig, { ...def, open: true });
      else if (clientRoles.every((role) => revoked.has(role))) defs.set(sig, { ...def, open: false });
    }
  }
  return [...defs].filter(([, def]) => def.open).map(([sig, def]) => `${def.cls} ${sig}`);
}

/**
 * The public functions migrations after the guard's drop and never create again, by signature: a
 * guarded target that is gone is no longer a target (GOO-1045 replaced create_visit's 9-argument
 * overload with a 10-argument one).
 */
export function laterDrops(migrations) {
  const gone = new Set();
  for (const { sql } of migrations.filter((m) => m.name > GUARD_MIGRATION).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const events = [
      ...[...sql.matchAll(/\bdrop\s+function\s+(?:if\s+exists\s+)?public\.([a-z0-9_]+)\s*\(([^)]*)\)/gi)]
        .map((m) => ({ at: m.index, sig: `${m[1].toLowerCase()}(${signatureOf(m[2])})`, dropped: true })),
      ...functionDefinitions(sql).map((def) => ({ at: def.offset, sig: `${def.name}(${def.signature})`, dropped: false })),
    ].sort((a, b) => a.at - b.at);
    for (const { sig, dropped } of events) {
      if (dropped) gone.add(sig);
      else gone.delete(sig);
    }
  }
  return gone;
}

test("the guard migration's targets, and those added since, are the pgTAP coverage test's two classes", () => {
  const guard = readFileSync(new URL(GUARD_MIGRATION, MIGRATIONS), 'utf8');
  const guarded = [...guard.matchAll(/array\['public\.([^']+)', '(gp|all)'/g)];
  const migrations = readMigrations(MIGRATIONS);
  const added = laterTargets(migrations, new Set(guarded.map(([, sig]) => sig)));
  const dropped = laterDrops(migrations);
  assert.equal(guarded.length, 58);
  const targets = [...guarded.map(([, sig, cls]) => `${cls} ${sig}`), ...added]
    .filter((target) => !dropped.has(target.slice(target.indexOf(' ') + 1))).sort();
  const coverage = readFileSync(COVERAGE_TEST, 'utf8');
  const classes = [...coverage.matchAll(/goo856_apps\(f\) = '([^$]*?)' \$\$,\s*array\[([\s\S]*?)\n\s*\]/g)];
  assert.equal(classes.length, 2, 'the coverage test pins two classes');
  const pinned = classes.flatMap(([, apps, list]) => {
    const cls = apps.includes('becomingone') ? 'all' : 'gp';
    return [...list.matchAll(/'([^']+)'/g)].map(([, sig]) => `${cls} ${sig}`);
  }).sort();
  assert.deepEqual(targets, pinned);
});

test('a later guarded client-callable function joins its class; a known or closed one does not', () => {
  const fn = (name, apps, grants) => `create function public.${name}(p text) returns int language plpgsql security definer as $$
declare
  goo856_app constant boolean := private.require_app(${apps});
begin
  return 1;
end;
$$;
${grants}`;
  const closed = (name) => `revoke all on function public.${name}(text) from public, anon, authenticated;`;
  const migrations = [
    { name: '00000000000000_early.sql', sql: fn('early', "'goodparts'", '') },
    { name: '20991231000000_later.sql', sql: [fn('wide', "'goodparts', 'becomingone'", ''), fn('narrow', "'goodparts'", ''),
      fn('known', "'goodparts'", ''), fn('shut', "'goodparts'", closed('shut')),
      fn('opened', "'goodparts'", closed('opened')), fn('reshut', "'goodparts'", '')].join('\n') },
    // GOO-1040: a function closed where it is defined and opened by a later grant-only migration
    // (begin_entry_delete), and one a later migration closes.
    { name: '20991231000001_grant.sql', sql: 'grant execute on function public.opened(text) to authenticated;\n'
      + 'revoke execute on function public.reshut(text) from public, anon, authenticated;' },
  ];
  assert.deepEqual(laterTargets(migrations, new Set(['known(text)'])).sort(),
    ['all wide(text)', 'gp narrow(text)', 'gp opened(text)']);
});

test('a function dropped after the guard leaves its class, unless a later migration creates it again', () => {
  const body = 'returns int language sql as $$ select 1 $$;';
  const migrations = [
    { name: '20991231000001_drop.sql', sql: `drop function public.gone(text, timestamptz);\ndrop function if exists public.back(text);` },
    { name: '20991231000002_back.sql', sql: `create function public.back(p text) ${body}` },
  ];
  assert.deepEqual([...laterDrops(migrations)], ['gone(text,timestamp with time zone)']);
});

// ---- The checker -------------------------------------------------------------------------------

const later = (sql) => ({ name: '20261009000001_later.sql', sql });

test('flags a new definer function with no guard', () => {
  const sql = `create or replace function public.leak(p uuid) returns int language plpgsql security definer
set search_path = '' as $$
begin
  return 1;
end;
$$;`;
  assert.deepEqual(violations(later(sql)), [
    '20261009000001_later.sql: public.leak is a client-callable SECURITY DEFINER function without private.require_app()',
  ]);
});

test('passes a guarded plpgsql declaration and a guarded sql statement', () => {
  const sql = `create function public.ok_plpgsql() returns int language plpgsql security definer as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
begin
  return 1;
end;
$$;
CREATE OR REPLACE FUNCTION public.ok_sql()
 RETURNS integer
 LANGUAGE sql
 SECURITY DEFINER
AS $function$
select private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
select 1;
$function$;`;
  assert.deepEqual(violations(later(sql)), []);
});

test('reads SECURITY DEFINER written after the body', () => {
  const sql = 'create function public.trailing() returns int as $$ select 1 $$ language sql security definer;';
  assert.equal(violations(later(sql)).length, 1);
});

test('the helper named in a comment is not the guard', () => {
  const sql = `create function public.commented() returns int language plpgsql security definer as $$
begin
  -- private.require_app('goodparts');
  return 1;
end;
$$;`;
  assert.equal(violations(later(sql)).length, 1);
});

test('ignores SECURITY INVOKER functions and the exempt list', () => {
  const sql = `create function public.invoker() returns int language sql as $$ select 1 $$;
create or replace function public.connector_session_live() returns boolean language plpgsql security definer as $$
begin return true; end;
$$;`;
  assert.deepEqual(violations(later(sql)), []);
});

test('passes a definer no client role can execute, and only then', () => {
  const body = `create function public.internal(p uuid) returns int language plpgsql security definer as $$
begin return 1; end;
$$;`;
  assert.deepEqual(violations(later(`${body}
revoke all on function public.internal(uuid) from public, anon, authenticated;`)), []);
  assert.equal(violations(later(`${body}
revoke execute on function public.internal from anon;
revoke execute on function public.internal from authenticated;
grant execute on function public.internal(uuid) to service_role;`)).length, 1,
  'PUBLIC keeps its default EXECUTE, so anon and authenticated can still call it');
  assert.deepEqual(violations(later(`${body}
revoke execute on function public.internal from public, anon, authenticated;
grant execute on function public.internal(uuid) to service_role;`)), []);
  assert.equal(violations(later(`${body}
revoke all on function public.internal(uuid) from public;`)).length, 1,
  'revoking from PUBLIC leaves the default grants to anon and authenticated');
  assert.equal(violations(later(`${body}
revoke all on function public.internal(uuid) from public, anon, authenticated;
grant execute on function public.internal(uuid) to authenticated;`)).length, 1,
  'granted back to authenticated');
});

test('matches grants and revokes per overload, not per name', () => {
  const both = `create function public.pair(p_id uuid) returns int language plpgsql security definer as $$
begin return 1; end;
$$;
create function public.pair(p_label text default null) returns int language plpgsql security definer as $$
begin return 2; end;
$$;`;
  // Only the uuid overload is locked down; the text one is still callable and unguarded.
  assert.equal(violations(later(`${both}
revoke all on function public.pair(uuid) from public, anon, authenticated;`)).length, 1);
  // Both locked down: nothing to flag.
  assert.deepEqual(violations(later(`${both}
revoke all on function public.pair(uuid) from public, anon, authenticated;
revoke all on function public.pair(text) from public, anon, authenticated;`)), []);
  // No argument list names every overload.
  assert.deepEqual(violations(later(`${both}
revoke all on function public.pair from public, anon, authenticated;`)), []);
  // A grant back on one overload only re-exposes that one.
  assert.equal(violations(later(`${both}
revoke all on function public.pair from public, anon, authenticated;
grant execute on function public.pair(text) to authenticated;`)).length, 1);
});

test('compares argument types, not their spelling', () => {
  const def = `create function public.when_(p_at timestamptz, VARIADIC p_tags text[], p_n int = 3) returns int
language plpgsql security definer as $$ begin return 1; end; $$;`;
  assert.deepEqual(violations(later(`${def}
revoke all on function public.when_(timestamp with time zone, text[], integer) from public, anon, authenticated;`)), []);
  assert.equal(violations(later(`${def}
revoke all on function public.when_(timestamp with time zone, text[], bigint) from public, anon, authenticated;`)).length, 1,
  'a different overload signature does not lock this one down');
});

test('flags ALTER FUNCTION ... SECURITY DEFINER', () => {
  assert.equal(violations(later('alter function public.leak(uuid) security definer;')).length, 1);
});

test('ignores migrations up to and including the guard migration', () => {
  const sql = 'create function public.old() returns int language sql security definer as $$ select 1 $$;';
  assert.deepEqual(laterViolations([
    { name: '20261001000001_old.sql', sql },
    { name: GUARD_MIGRATION, sql },
  ]), []);
  assert.equal(laterViolations([{ name: '20261009000001_new.sql', sql }]).length, 1);
});
