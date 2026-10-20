import { readdirSync, readFileSync } from 'node:fs';

// Read the definition in effect from the migrations, for drift tests that compare a list restated
// in SQL with its source. The newest migration that defines a thing is the one in effect. Such a
// definition is written in more than one style here: lower case with `$$`, or the
// pg_get_functiondef form, upper case with `$function$`. A pattern that knew one style would pass
// over a newer definition in the other and compare the stale one, so these accept both, and fail
// when the newest definition cannot be read rather than fall back to an older one.

/** Every migration, oldest first. */
export function readMigrations(dirUrl) {
  return readdirSync(dirUrl)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(new URL(name, dirUrl), 'utf8') }));
}

function lastMatch(pattern, sql) {
  return [...sql.matchAll(pattern)].at(-1) ?? null;
}

/** The body of the newest `create [or replace] function <schema>.<name>(`; schema defaults to public. */
export function newestFunctionBody(migrations, name, schema = 'public') {
  const header = new RegExp(`\\bcreate\\s+(?:or\\s+replace\\s+)?function\\s+${schema}\\.${name}\\s*\\(`, 'i');
  const newest = migrations.filter((m) => header.test(m.sql)).at(-1);
  if (!newest) throw new Error(`no migration defines ${schema}.${name}`);
  const definition = new RegExp(`${header.source}[\\s\\S]*?\\bas\\s+(\\$\\w*\\$)([\\s\\S]*?)\\1`, 'gi');
  const match = lastMatch(definition, newest.sql);
  if (!match) throw new Error(`${newest.name} defines ${schema}.${name}, but its body could not be read`);
  return match[2];
}

/**
 * The values of the newest CHECK on `table` that limits `column` to a list, as the table creates
 * it or a later `alter table` adds it. Reads `column in (...)` and Postgres's own
 * `column = any (array[...])`. A CHECK that names the column only as `column is [not] null` limits
 * when it may be set, not which values exist, so it is skipped (GOO-1045, part_visits_kind_shape).
 * `schema` defaults to public.
 */
export function newestCheckValues(migrations, table, column, schema = 'public') {
  const statement = new RegExp(`\\b(?:create|alter)\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?${schema}\\.${table}\\b[^;]*`, 'gi');
  const mentions = new RegExp(`\\bcheck\\b[\\s\\S]*\\b${column}\\b(?!\\s+is\\s+(?:not\\s+)?null\\b)`, 'i');
  const list = new RegExp(`\\b${column}\\s*(?:in\\s*\\(|=\\s*any\\s*\\(\\s*array\\s*\\[)([^)\\]]*)`, 'i');
  let found = null;
  for (const m of migrations) {
    for (const [text] of m.sql.matchAll(statement)) {
      if (mentions.test(text)) found = { name: m.name, text };
    }
  }
  if (!found) throw new Error(`no migration adds a ${column} CHECK to ${schema}.${table}`);
  const values = list.exec(found.text);
  if (!values) throw new Error(`${found.name} checks ${table}.${column}, but its list could not be read`);
  return quoted(values[1]);
}

/** The single-quoted values in a SQL list, sorted; `'x'::text` reads as x. */
export function quoted(list) {
  return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}
