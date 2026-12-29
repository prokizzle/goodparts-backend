#!/usr/bin/env node
/**
 * The migration checks that need no production access.
 *
 * `scripts/check-migrations-applied.mjs` answers "does the database have what this
 * checkout has?" and needs to reach the database to do it. This file answers the
 * questions that can be settled from the repo alone, and therefore can run on every
 * PR without trusting CI with any credential:
 *
 *   1. Every migration file on disk is tracked by git.
 *   2. No two migrations share a version.
 *   3. Every filename parses as `<version>_<name>.sql`.
 *   4. No migration is being ADDED with a version older than one already on the
 *      base branch.
 *   5. Every rejection the admit RPCs can raise is classified in
 *      `supabase/manifests/admit-rejection-codes.json`.
 *
 * Check 5 is GOO-429's. The mobile client deletes a just-uploaded audio object when the
 * admit RPC's rejection proves no entry row references it, and the list of such codes
 * lives in the client as a hand-written Set. That list is a mirror of a server fact with
 * no mechanism behind it — the sync obligation was recorded in a comment, one author
 * wrote both halves in a single sitting, and the halves still came apart. A comment
 * cannot fail. This can: it replays the migrations, extracts every `raise exception`
 * message literal reachable from the current effective definitions of `submit_entry`,
 * `submit_audio_entry` and `assert_subject_owned`, and fails when one of them is not in
 * the manifest. Adding a rejection now means classifying it, in the same PR, or CI goes
 * red — and because the wrong classification costs a user their recording, the manifest
 * carries the reasoning next to the verdict rather than only the verdict.
 *
 * A raise this cannot parse is a FAILURE, never a skip. An extractor that quietly
 * ignores the forms it does not recognise guarantees nothing at all, which is worse than
 * having no extractor, because it looks like it guarantees something.
 *
 * Check 4 is the one GOO-347 is really about. `supabase db push` refuses an
 * out-of-order migration outright:
 *
 *     LegacyDbPushMissingRemoteError: Found local migration files to be inserted
 *     before the last migration on remote database.
 *
 * Two migrations merged in that state in July, the push that would have applied them
 * failed and did nothing, and production sat four migrations behind for five days —
 * long enough for `20260730000001_cache_entity_embeddings` to break duplicate
 * detection on every entry. The guard worked; there was simply nothing upstream of it
 * that would notice. This is that upstream thing, and it fires at review time, when
 * renaming the file is free, rather than at deploy time, when someone is already
 * mid-deploy and reading an error about a "legacy" push.
 *
 * Check 1 is the other half of how the repo and production come apart. A migration
 * applied straight to the database (the Supabase dashboard, an MCP `apply_migration`)
 * leaves a file that is easy not to commit — production then runs SQL that no
 * checkout contains, and a rebuild from migrations would silently lack it. Only the
 * working tree can see that, so it earns its keep in the pre-push hook rather than in
 * CI, where a fresh clone has no untracked files by construction.
 *
 * Usage:
 *   node scripts/check-migration-hygiene.mjs [base-ref]     # default: origin/main
 *
 * Exit codes: 0 clean, 1 a problem was found (or the repo could not be inspected —
 * an unverifiable tree must never read as a verified one).
 */

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MIGRATIONS_DIR = 'supabase/migrations';
const BACKFILLED_FILE = 'supabase/backfilled-versions.txt';
const MANIFEST_FILE = 'supabase/manifests/admit-rejection-codes.json';

/**
 * The functions whose rejections the client acts on. `assert_subject_owned` is here in
 * its own right rather than only through its callers: it is where the `_no_entry` suffix
 * is decided, and its raises never appear in an admit RPC's body. `assert_expected_caller`
 * is here for the same reason: both admit RPCs call it, and its `session_mismatch` raise
 * appears only in its own body (GOO-557).
 */
const ADMIT_FUNCTIONS = [
  'submit_entry',
  'submit_audio_entry',
  'assert_subject_owned',
  'assert_expected_caller',
  // GOO-786: the letter doors call the two admit RPCs above and then assert_letter_addressee,
  // whose raises appear only in its own body, as assert_subject_owned's do.
  'submit_letter_entry',
  'submit_audio_letter_entry',
  'assert_letter_addressee',
  // GOO-1121 11b-1: the sealed forms hold the bodies now; the plaintext twins above call them with
  // no sealed form, so the raises the client acts on appear in these bodies.
  'submit_entry_sealed',
  'submit_letter_entry_sealed',
  'submit_audio_letter_entry_sealed',
];

/** Values `noEntryRowProof` may take; see the manifest's own `fields` block for what each means. */
const PROOF_KINDS = new Set(['ordering', 'rollback', 'none']);

/**
 * `<14-digit version>_<name>.sql`, which is what the Supabase CLI generates and what
 * its ordering assumes. Anchored at both ends: a filename that merely CONTAINS a
 * timestamp sorts by its full string, so `copy_of_20260101000000_x.sql` would order
 * nowhere near where its author expected.
 */
const FILENAME = /^(\d{14})_[A-Za-z0-9][A-Za-z0-9_-]*\.sql$/;

/** The version prefix, or null when the name is not a migration filename at all. */
export function parseVersion(filename) {
  const match = FILENAME.exec(filename);
  return match ? match[1] : null;
}

/** Filenames that do not parse. Returned rather than thrown so all are reported at once. */
export function findMalformed(filenames) {
  return filenames.filter((name) => parseVersion(name) === null);
}

/**
 * Versions claimed by more than one file.
 *
 * Two files with one version is not a cosmetic problem: `supabase migration list`
 * keys on the version, so the second is indistinguishable from the first once
 * applied, and whichever ran is unknowable afterwards.
 */
export function findDuplicateVersions(filenames) {
  const seen = new Map();
  for (const name of filenames) {
    const version = parseVersion(name);
    if (version === null) continue;
    seen.set(version, [...(seen.get(version) ?? []), name]);
  }
  return [...seen.entries()]
    .filter(([, files]) => files.length > 1)
    .map(([version, files]) => ({ version, files: [...files].sort() }));
}

/**
 * Versions a human has asserted are already applied to production.
 *
 * The out-of-order check asks "will `supabase db push` refuse this?", and push refuses
 * a PENDING migration older than the remote tip. A migration production has already run
 * is not pending, so pushing it is a no-op and the answer is no — but this script has no
 * production access, by design, so it cannot tell the two apart.
 *
 * That gap is not hypothetical. Recovering SQL that was applied by hand (the Supabase
 * dashboard, an MCP `apply_migration`) means committing a file with the version
 * production recorded, which is by definition older than master's tip. Renaming it to
 * satisfy the check is the ONE thing that must not happen: production would then see a
 * pending migration and re-run it.
 *
 * So the escape is an explicit, reviewable assertion rather than a silent exemption.
 * Lines are versions; `#` starts a comment. Anything that is not a bare 14-digit version
 * is ignored rather than guessed at.
 */
export function parseBackfilledVersions(text) {
  const versions = new Set();
  for (const line of String(text).split('\n')) {
    const bare = line.split('#')[0].trim();
    if (/^\d{14}$/.test(bare)) versions.add(bare);
  }
  return versions;
}

/**
 * Migrations on disk that the base does not have, by filename.
 *
 * A file renamed in place (same version, new name, the old name gone from disk) is not
 * added: the migration runner keys on the version, so a database that applied the old
 * name already has it, and one rebuilt from migrations applies the new name once. Only a
 * base version that no longer has its own file on disk counts as renamed, so a second
 * file minted with an existing version is still reported as a collision.
 */
export function findAdded(baseFilenames, onDisk) {
  const present = new Set(onDisk);
  const renamedVersions = new Set(
    baseFilenames.filter((name) => !present.has(name)).map(parseVersion).filter((v) => v !== null),
  );
  const base = new Set(baseFilenames);
  return onDisk.filter((name) => !base.has(name) && !renamedVersions.has(parseVersion(name)));
}

/**
 * Added migrations that sort at or before the newest migration already on the base.
 *
 * "At or before", not "before": an added file that ties the base tip is the duplicate
 * case from the database's point of view, and `db push` treats it the same way.
 *
 * An empty base is not a failure — the first migration in a repo has nothing to be
 * out of order with. Neither is a version listed in `backfilled`; see
 * {@link parseBackfilledVersions} for why that escape exists and why renaming is not it.
 */
export function findOutOfOrder(baseFilenames, addedFilenames, backfilled = new Set()) {
  const baseVersions = baseFilenames
    .map(parseVersion)
    .filter((v) => v !== null)
    .sort();
  const tip = baseVersions[baseVersions.length - 1];
  if (tip === undefined) return [];
  const baseSet = new Set(baseVersions);
  return addedFilenames
    .map((name) => ({ name, version: parseVersion(name) }))
    .filter((m) => m.version !== null && m.version <= tip && !backfilled.has(m.version))
    .map((m) => ({
      ...m,
      tip,
      // The two ways a version can sort at-or-before the base tip are different
      // failures with different repairs, and GOO-434's second incident showed the
      // generic "inserted before the remote tip" message sending the repair the wrong
      // way for one of them:
      //
      //   'version-collision' — an added file whose VERSION already exists on the base
      //     under a different filename. The migration runner keys
      //     supabase_migrations.schema_migrations on version alone, so applying both
      //     raises duplicate key 23505 (GOO-434 incident 2: two branches both minted
      //     20260813000002 while both were open; the second to merge detonated in CI).
      //     A base file with the SAME name is not "added" and never reaches here.
      //
      //   'behind-tip' — a version older than the tip and colliding with nothing.
      //     `db push` refuses the whole batch (GOO-434 incident 1 / GOO-347's shape).
      kind: baseSet.has(m.version) ? 'version-collision' : 'behind-tip',
    }));
}

/** Migration files present on disk that git does not track. */
export function findUntracked(onDisk, tracked) {
  const known = new Set(tracked);
  return onDisk.filter((name) => !known.has(name));
}

// --- the admit-rejection manifest -----------------------------------------------------
//
// Everything below answers one question: which message literals can the admit path raise
// today? "Today" is load-bearing — a migration directory is a replay log, not a
// description, so the answer is whatever survives applying the files in version order.
//
// The parsing is deliberately narrow. Each helper recognises exactly the shapes this
// repo's migrations use and throws on anything else, and every throw reaches the top of
// the check as a failure. Narrow-and-loud beats broad-and-quiet here: the whole point of
// the check is that a rejection nobody classified cannot slip through, and a parser that
// shrugs at an unfamiliar `raise` lets exactly that happen while still printing a pass.

/**
 * Index just past the literal that starts with the `'` at `open`.
 *
 * Every scanner below needs this and none of them may get it wrong: a `--`, a `)`, a `,`
 * or a `;` inside a string literal is data, and treating one as syntax silently shifts
 * every boundary after it. Only `''` counts as an escape — this repo uses no `E'...\\''`
 * strings, and one appearing would read as an unterminated literal, which surfaces as a
 * parse failure rather than as a quietly wrong answer.
 */
function skipLiteral(text, open) {
  let i = open + 1;
  while (i < text.length) {
    if (text[i] === "'" && text[i + 1] === "'") i += 2;
    else if (text[i] === "'") return i + 1;
    else i += 1;
  }
  return i;
}

/**
 * SQL with `--` line comments and block comments removed, string literals left intact.
 *
 * Necessary rather than tidy: a commented-out `create function` must not register as a
 * definition, and the prose in these migrations discusses the very raises being extracted.
 */
export function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const nl = sql.indexOf('\n', i);
      if (nl === -1) break;
      i = nl; // keep the newline itself
      continue;
    }
    if (two === '/*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
      continue;
    }
    if (sql[i] === "'") {
      const end = skipLiteral(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    out += sql[i];
    i += 1;
  }
  return out;
}

/** Index just past the `)` matching the `(` at `open`, or -1. */
function matchParen(sql, open) {
  let depth = 0;
  let i = open;
  while (i < sql.length) {
    if (sql[i] === "'") {
      i = skipLiteral(sql, i);
      continue;
    }
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** Split on commas at paren depth 0, outside string literals. */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === "'") {
      const end = skipLiteral(text, i);
      current += text.slice(i, end);
      i = end;
      continue;
    }
    const ch = text[i];
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
    i += 1;
  }
  if (current.trim() !== '') parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p !== '');
}

const NORMALIZE_TYPE = (t) => t.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Argument types from a DECLARATION's parameter list: `p_kind text, p_id uuid default null`
 * -> `['text', 'uuid']`.
 *
 * Types are taken as "everything after the parameter name", so multi-word types
 * (`timestamp with time zone`) survive. A parameter mode (`in`/`out`/`variadic`) throws
 * rather than being guessed at: this repo uses none, and misreading `out v_x uuid` as a
 * parameter named `out` of type `v_x uuid` would silently key the definition wrong.
 */
export function parseParamTypes(paramText) {
  return splitTopLevel(paramText).map((raw) => {
    const withoutDefault = raw.replace(/\s+default\s[\s\S]*$/i, '').trim();
    const tokens = withoutDefault.split(/\s+/);
    if (/^(in|out|inout|variadic)$/i.test(tokens[0])) {
      throw new Error(`parameter modes are not supported, and this one has "${tokens[0]}": ${raw}`);
    }
    if (tokens.length < 2) {
      throw new Error(`cannot read a name and a type from parameter: ${raw}`);
    }
    return NORMALIZE_TYPE(tokens.slice(1).join(' '));
  });
}

/** Argument types from a REFERENCE's list, which names no parameters: `text, uuid, uuid`. */
export function parseRefTypes(argText) {
  return splitTopLevel(argText).map(NORMALIZE_TYPE);
}

/** `name(type, type)` — Postgres identity for an overload, and the key definitions are tracked by. */
function signature(name, types) {
  return `${name}(${types.join(', ')})`;
}

const DEFINE_HEAD = /\bcreate\s+(?:or\s+replace\s+)?function\s+public\.([a-z_][a-z0-9_]*)\s*\(/gi;
const DROP_HEAD = /\bdrop\s+function\s+(?:if\s+exists\s+)?public\.([a-z_][a-z0-9_]*)\s*\(/gi;
const BODY_OPEN = /\bas\s+(\$[a-z0-9_]*\$)/i;

/**
 * The `create` and `drop` statements for the named functions in one file, in source order.
 *
 * Order within a file matters as much as order between files: 20260808000002 drops the
 * four-argument `submit_entry` and creates the six-argument one further down, and
 * replaying those two backwards would leave the wrong overload live.
 */
export function scanFunctionEvents(sql, names, file = '<sql>') {
  const clean = stripSqlComments(sql);
  const tracked = new Set(names);
  const events = [];

  for (const match of clean.matchAll(DROP_HEAD)) {
    const name = match[1].toLowerCase();
    if (!tracked.has(name)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchParen(clean, open);
    if (close === -1) throw new Error(`${file}: unterminated argument list on "drop function public.${name}("`);
    const types = parseRefTypes(clean.slice(open + 1, close - 1));
    events.push({ at: match.index, kind: 'drop', name, key: signature(name, types) });
  }

  for (const match of clean.matchAll(DEFINE_HEAD)) {
    const name = match[1].toLowerCase();
    if (!tracked.has(name)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchParen(clean, open);
    if (close === -1) throw new Error(`${file}: unterminated parameter list on "create function public.${name}("`);
    const types = parseParamTypes(clean.slice(open + 1, close - 1));

    const rest = clean.slice(close);
    const opener = BODY_OPEN.exec(rest);
    if (opener === null) {
      throw new Error(`${file}: no dollar-quoted body found after "create function public.${name}(...)"`);
    }
    const bodyStart = close + opener.index + opener[0].length;
    const bodyEnd = clean.indexOf(opener[1], bodyStart);
    if (bodyEnd === -1) {
      throw new Error(`${file}: body of public.${name} is never closed by ${opener[1]}`);
    }
    events.push({
      at: match.index,
      kind: 'define',
      name,
      key: signature(name, types),
      body: clean.slice(bodyStart, bodyEnd),
    });
  }

  return events.sort((a, b) => a.at - b.at);
}

/**
 * The definitions still live after replaying `files` (which MUST be in version order).
 *
 * Keyed by signature rather than by name, because that is what Postgres does: `create or
 * replace` of one overload leaves the others untouched, and `submit_entry` currently has
 * two live forms — the six-argument implementation and a three-argument `language sql`
 * delegator. The delegator raises nothing today, so name-keying would happen to give the
 * same answer; that is luck, and an overload added later with its own raises would be
 * missed by it entirely.
 */
export function resolveEffectiveDefinitions(files, names = ADMIT_FUNCTIONS) {
  const live = new Map();
  for (const { file, sql } of files) {
    for (const event of scanFunctionEvents(sql, names, file)) {
      if (event.kind === 'drop') live.delete(event.key);
      else live.set(event.key, { name: event.name, key: event.key, file, body: event.body });
    }
  }
  return live;
}

/** All single-quoted literals in `text`, with `''` unescaped. */
function stringLiterals(text) {
  return [...text.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
}

/**
 * The values a suffix variable can hold, read out of its DECLARE initialiser.
 *
 * Read rather than hardcoded, so that changing
 *   `v_suffix text := case when p_entry_exists then '' else '_no_entry' end;`
 * changes the codes this check demands. Hardcoding `['', '_no_entry']` would make the
 * check agree with a manifest that no longer matches the SQL, which is the exact failure
 * mode it exists to prevent.
 *
 * Every literal in the initialiser is taken as reachable. That over-collects if a branch
 * is dead, and over-collecting only ever demands MORE classification.
 */
export function resolveSuffixValues(body, varName) {
  const declaration = new RegExp(`\\b${varName}\\b[^;:=]*:=([^;]*);`, 'i').exec(body);
  if (declaration === null) {
    throw new Error(`a raise concatenates ${varName}, but no "${varName} ... := ...;" declaration was found`);
  }
  const values = stringLiterals(declaration[1]);
  if (values.length === 0) {
    throw new Error(`cannot resolve ${varName} to literals from: ${declaration[1].trim()}`);
  }
  return values;
}

/** The text of the statement beginning at `from`, up to its terminating `;`. */
function readStatement(body, from) {
  let i = from;
  while (i < body.length) {
    if (body[i] === "'") {
      i = skipLiteral(body, i);
      continue;
    }
    if (body[i] === ';') return body.slice(from, i);
    i += 1;
  }
  return null;
}

// The two forms this codebase raises in. Both are anchored end to end: a partial match is
// a form the extractor does not actually understand, and understanding half of a raise is
// not understanding it.
const RAISE_LITERAL = /^raise\s+exception\s+'((?:[^']|'')*)'\s+using\s+errcode\s*=\s*'([^']*)'$/i;
const RAISE_SUFFIXED =
  /^raise\s+exception\s+using\s+message\s*=\s*'((?:[^']|'')*)'\s*\|\|\s*([a-z_][a-z0-9_]*)\s*,\s*errcode\s*=\s*'([^']*)'$/i;

/**
 * Every `raise exception` in a function body, resolved to concrete message literals.
 *
 * The suffixed form yields one entry per suffix value, so
 * `'subject_not_owned' || v_suffix` becomes both `subject_not_owned` and
 * `subject_not_owned_no_entry` — which is the whole reason this file exists, since those
 * two mean opposite things to the client holding an uploaded audio object.
 *
 * Throws on a raise it cannot read. That includes an entirely reasonable one such as
 * `raise exception 'x';` with no errcode: extending the two patterns is a two-line
 * change, and being made to make it is the point.
 */
export function extractRaises(body) {
  const raises = [];
  for (const match of body.matchAll(/\braise\s+exception\b/gi)) {
    const statement = readStatement(body, match.index);
    if (statement === null) {
      throw new Error(`a "raise exception" has no terminating semicolon: ${body.slice(match.index, match.index + 80)}`);
    }
    const normalized = statement.replace(/\s+/g, ' ').trim();

    const literal = RAISE_LITERAL.exec(normalized);
    if (literal !== null) {
      raises.push({ codes: [literal[1].replace(/''/g, "'")], sqlstate: literal[2], statement: normalized });
      continue;
    }

    const suffixed = RAISE_SUFFIXED.exec(normalized);
    if (suffixed !== null) {
      const stem = suffixed[1].replace(/''/g, "'");
      raises.push({
        codes: resolveSuffixValues(body, suffixed[2]).map((s) => stem + s),
        sqlstate: suffixed[3],
        statement: normalized,
      });
      continue;
    }

    throw new Error(
      `cannot read this raise, so it was NOT checked against the manifest: ${normalized}\n` +
        '    Supported forms are:\n' +
        "      raise exception '<code>' using errcode = '<sqlstate>';\n" +
        "      raise exception using message = '<stem>' || <var>, errcode = '<sqlstate>';\n" +
        '    Teach scripts/check-migration-hygiene.mjs the new form rather than working around it.',
    );
  }
  return raises;
}

/**
 * Every rejection code the live definitions can raise, with the sqlstate(s) and the
 * function bodies each came from.
 *
 * sqlstates is a Set, not a string: one code raised with two different errcodes is a
 * server bug the manifest cannot describe, and collecting rather than throwing lets it be
 * reported alongside everything else instead of aborting the run.
 */
export function extractRejectionCodes(definitions) {
  const codes = new Map();
  for (const definition of [...definitions.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    let raises;
    try {
      raises = extractRaises(definition.body);
    } catch (err) {
      throw new Error(`${definition.file}: in public.${definition.key}: ${err.message}`);
    }
    for (const raise of raises) {
      for (const code of raise.codes) {
        const entry = codes.get(code) ?? { sqlstates: new Set(), raisedIn: new Set() };
        entry.sqlstates.add(raise.sqlstate);
        entry.raisedIn.add(definition.name);
        codes.set(code, entry);
      }
    }
  }
  return codes;
}

/**
 * How the manifest differs from what the SQL actually raises.
 *
 * `missing` is the failure this check was written for. The other three matter because a
 * manifest nobody can trust is no better than the comment it replaced: `stale` is a code
 * the client may still be whitelisting after the server stopped raising it, `mismatched`
 * catches an errcode or a call site drifting, and `invalid` catches the one internal
 * contradiction that is actually dangerous — claiming a rejection proves no row exists
 * while admitting the proof rests on the transaction rolling back.
 */
export function compareToManifest(extracted, manifest) {
  const missing = [];
  const stale = [];
  const mismatched = [];
  const invalid = [];

  const declared = manifest?.codes;
  if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) {
    return { missing: [], stale: [], mismatched: [], invalid: ['the manifest has no "codes" object'] };
  }

  for (const [code, found] of [...extracted].sort(([a], [b]) => a.localeCompare(b))) {
    const entry = declared[code];
    if (entry === undefined) {
      missing.push(`${code} (sqlstate ${[...found.sqlstates].join('/')}, raised in ${[...found.raisedIn].sort().join(', ')})`);
      continue;
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      invalid.push(`${code}: entry is not an object`);
      continue;
    }

    if (typeof entry.sqlstate !== 'string') invalid.push(`${code}: "sqlstate" must be a string`);
    else if (found.sqlstates.size !== 1 || !found.sqlstates.has(entry.sqlstate)) {
      mismatched.push(`${code}: manifest says sqlstate ${entry.sqlstate}, SQL raises ${[...found.sqlstates].sort().join('/')}`);
    }

    if (typeof entry.provesNoEntryRow !== 'boolean') invalid.push(`${code}: "provesNoEntryRow" must be true or false`);
    if (!PROOF_KINDS.has(entry.noEntryRowProof)) {
      invalid.push(`${code}: "noEntryRowProof" must be one of ${[...PROOF_KINDS].join(', ')}`);
    } else if (entry.provesNoEntryRow === true && entry.noEntryRowProof !== 'ordering') {
      invalid.push(
        `${code}: claims provesNoEntryRow with proof "${entry.noEntryRowProof}" — only "ordering" proves it, ` +
          'because a rollback proof stops holding the moment the insert sits inside a block with an EXCEPTION clause',
      );
    }
    if (typeof entry.why !== 'string' || entry.why.trim() === '') invalid.push(`${code}: "why" must say why`);

    if (!Array.isArray(entry.raisedIn) || entry.raisedIn.some((n) => typeof n !== 'string')) {
      invalid.push(`${code}: "raisedIn" must be an array of function names`);
    } else {
      const declaredIn = [...new Set(entry.raisedIn)].sort().join(', ');
      const actuallyIn = [...found.raisedIn].sort().join(', ');
      if (declaredIn !== actuallyIn) {
        mismatched.push(`${code}: manifest says raised in [${declaredIn}], SQL raises it in [${actuallyIn}]`);
      }
    }
  }

  for (const code of Object.keys(declared).sort()) {
    if (!extracted.has(code)) stale.push(code);
  }

  return { missing, stale, mismatched, invalid };
}

/** Basenames only — every comparison here is by filename, never by path. */
function basenames(paths) {
  return paths
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => p.slice(p.lastIndexOf('/') + 1));
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * The migrations the base ref has, or null when the base cannot be resolved.
 *
 * null is NOT "no migrations". A shallow clone or an unfetched ref both produce a
 * missing base, and reading that as an empty list would make every added migration
 * look like the first one in the repo — the out-of-order check would pass on every
 * PR forever, which is worse than not having it.
 */
function baseMigrations(baseRef) {
  let mergeBase;
  try {
    mergeBase = git(['merge-base', baseRef, 'HEAD']).trim();
  } catch {
    return null;
  }
  try {
    return basenames(git(['ls-tree', '-r', '--name-only', mergeBase, MIGRATIONS_DIR]).split('\n'));
  } catch {
    return null;
  }
}

function report(title, lines) {
  console.error(`\n${title}`);
  for (const line of lines) console.error(`  - ${line}`);
}

function main(argv = process.argv.slice(2)) {
  const baseRef = argv[0] ?? 'origin/main';
  let failed = false;

  let onDisk;
  try {
    onDisk = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'));
  } catch (err) {
    console.error(`Could not read ${MIGRATIONS_DIR} — the migrations were NOT checked.`);
    console.error(String(err.message ?? err));
    process.exit(1);
  }

  let tracked;
  try {
    tracked = basenames(git(['ls-files', `${MIGRATIONS_DIR}/*.sql`]).split('\n'));
  } catch (err) {
    console.error('Could not list tracked migrations — the migrations were NOT checked.');
    console.error(String(err.message ?? err));
    process.exit(1);
  }

  const malformed = findMalformed(onDisk);
  if (malformed.length > 0) {
    failed = true;
    report('Migration filenames that do not parse as <14-digit version>_<name>.sql:', malformed);
    console.error('  The CLI orders migrations by this prefix; a name it cannot read sorts arbitrarily.');
  }

  const duplicates = findDuplicateVersions(onDisk);
  if (duplicates.length > 0) {
    failed = true;
    report(
      'Migration versions claimed by more than one file:',
      duplicates.map((d) => `${d.version}: ${d.files.join(', ')}`),
    );
    console.error('  `supabase migration list` keys on the version, so only one of each pair can ever be recorded.');
  }

  const untracked = findUntracked(onDisk, tracked);
  if (untracked.length > 0) {
    failed = true;
    report('Migration files that git does not track:', untracked);
    console.error('  A migration applied straight to the database (dashboard, MCP apply_migration) leaves');
    console.error('  exactly this. Production runs SQL no checkout contains, and a rebuild would lack it.');
    console.error('  Commit them:  git add supabase/migrations');
  }

  // Absent is the normal case and means "nothing has been asserted", not an error —
  // most repos never need this file. A read failure for any OTHER reason is also
  // treated as empty, which is the strict direction: the check stays on.
  let backfilled = new Set();
  try {
    backfilled = parseBackfilledVersions(readFileSync(BACKFILLED_FILE, 'utf8'));
  } catch {
    /* no assertions on file */
  }

  const base = baseMigrations(baseRef);
  if (base === null) {
    failed = true;
    console.error(`\nCould not resolve a merge base against ${baseRef} — order was NOT checked.`);
    console.error('  Fetch it first (a shallow clone cannot answer this):  git fetch origin main');
  } else {
    const added = findAdded(base, onDisk);
    const outOfOrder = findOutOfOrder(base, added, backfilled);
    const collisions = outOfOrder.filter((m) => m.kind === 'version-collision');
    const behind = outOfOrder.filter((m) => m.kind === 'behind-tip');

    if (collisions.length > 0) {
      failed = true;
      report(
        `Migration version collisions with ${baseRef} (same version, different filename):`,
        collisions.map((m) => `${m.name} — version ${m.version} already exists on ${baseRef}`),
      );
      console.error('\n  The migration runner keys schema_migrations on VERSION alone, so applying');
      console.error('  both files raises `duplicate key value violates unique constraint');
      console.error('  "schema_migrations_pkey" (23505)` — pgTAP, SQL integration, and any db reset');
      console.error('  fail on every run once the other file is on the base (GOO-434, incident 2:');
      console.error('  two open branches both minted the same version; the second to merge found out');
      console.error('  in CI).');
      console.error('\n  Fix: rename the file to a version AFTER the base tip. Then, if a Supabase');
      console.error('  preview branch already applied the OLD version, reset that preview branch —');
      console.error('  it will otherwise report "Remote migration versions not found in local');
      console.error('  migrations directory" until torn down (both GOO-434 incidents needed this).');
    }

    if (behind.length > 0) {
      failed = true;
      report(
        `Migrations added out of order (the newest on ${baseRef} is ${outOfOrder[0].tip}):`,
        behind.map((m) => m.name),
      );
      console.error('\n  `supabase db push` REFUSES this and applies nothing:');
      console.error('      LegacyDbPushMissingRemoteError: Found local migration files to be');
      console.error('      inserted before the last migration on remote database.');
      console.error('  That is what left production four migrations behind for five days (GOO-347).');
      console.error('\n  Which fix depends on whether the database has already recorded this version:');
      console.error('    not applied anywhere  -> rename the file to a version after the base tip.');
      console.error('    already in production -> do NOT rename. A rename makes an applied migration');
      console.error('                             look pending, and the next push re-runs it. Record');
      console.error('                             it instead:  supabase migration repair --status applied');
      console.error('  `node scripts/check-migration-drift.mjs` answers which case this is.');
      console.error(`  For the second case, record the assertion in ${BACKFILLED_FILE} so this`);
      console.error('  check stops asking and the reason is on the record.');
    }
  }

  // The admit-rejection manifest (GOO-429). Uses the same files, replayed in version
  // order — malformed names are already reported above and are dropped here rather than
  // guessed into a position in the sequence.
  let codeCount = 0;
  try {
    const replay = onDisk
      .filter((name) => parseVersion(name) !== null)
      .sort((a, b) => parseVersion(a).localeCompare(parseVersion(b)))
      .map((name) => ({ file: name, sql: readFileSync(`${MIGRATIONS_DIR}/${name}`, 'utf8') }));

    const definitions = resolveEffectiveDefinitions(replay);

    // Canary. Every failure below is "the manifest disagrees with the SQL", and an
    // extractor that found no SQL at all would report perfect agreement with anything.
    const found = new Set([...definitions.values()].map((d) => d.name));
    const absent = ADMIT_FUNCTIONS.filter((name) => !found.has(name));
    if (absent.length > 0) {
      throw new Error(
        `no live definition was found for: ${absent.join(', ')}.\n` +
          '    Either they were dropped, or this scanner no longer recognises how they are declared.',
      );
    }

    const extracted = extractRejectionCodes(definitions);
    codeCount = extracted.size;
    const { missing, stale, mismatched, invalid } = compareToManifest(
      extracted,
      JSON.parse(readFileSync(MANIFEST_FILE, 'utf8')),
    );

    if (missing.length > 0) {
      failed = true;
      report(`Admit rejections the SQL raises that ${MANIFEST_FILE} does not classify:`, missing);
      console.error('\n  The client deletes a just-uploaded audio object on rejections that PROVE no entry');
      console.error('  row references it (goodparts/src/services/audioCleanupPolicy.ts). An unclassified');
      console.error('  code is one nobody has decided that question for.');
      console.error('  Add each to the manifest with its sqlstate, where it is raised, a noEntryRowProof');
      console.error('  and one sentence of why. If you cannot PROVE no row exists, provesNoEntryRow is');
      console.error('  false: a wrong false strands one object in a private bucket, a wrong true costs');
      console.error('  the user their recording.');
    }

    if (stale.length > 0) {
      failed = true;
      report(`Codes ${MANIFEST_FILE} classifies that no live definition raises:`, stale);
      console.error('  The manifest claims to be exhaustive, and the client may still be whitelisting');
      console.error('  these. Remove them, or restore the raise they describe.');
    }

    if (mismatched.length > 0) {
      failed = true;
      report('Manifest entries that no longer match the SQL:', mismatched);
    }

    if (invalid.length > 0) {
      failed = true;
      report(`Manifest entries that do not hold together in ${MANIFEST_FILE}:`, invalid);
    }
  } catch (err) {
    // Reached by a parse failure, an unreadable manifest, or the canary. All mean the
    // same thing and it is not "fine": the rejections were not checked, so the run must
    // not read as one where they were.
    failed = true;
    console.error(`\nAdmit rejections were NOT checked against ${MANIFEST_FILE}:`);
    console.error(`  ${String(err.message ?? err)}`);
  }

  if (failed) process.exit(1);
  console.log(
    `Migrations look consistent — ${onDisk.length} file(s), all tracked and in order; ` +
      `${codeCount} admit rejection(s) classified.`,
  );
}

// Only run when invoked directly, so the pure helpers above can be imported by the test
// without the check firing. pathToFileURL, not a `file://` template: the naive form
// compares an encoded URL against a raw path, so a repo path containing a space makes
// the comparison false, main() never runs, and the check silently exits 0. Same reasoning
// as check-migrations-applied.mjs — a gate that quietly reports success is the failure
// these files exist to prevent.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
