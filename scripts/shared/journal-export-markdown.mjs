#!/usr/bin/env node
/**
 * Turns a GoodParts account export into a readable Markdown journal (goodparts-vsjn).
 *
 *   node backend/scripts/journal-export-markdown.mjs <export.json> <journal.md>
 *
 * The export is the file the app's Settings > Export your data or the web export
 * (/account/export) saves: the vault's opened export, `format: goodparts-account-export`,
 * `format_version: 2` (POST /vault/v1/export, GOO-1153). Every sealed field in it is already
 * decrypted, so this script only lays it out. It needs nothing beyond Node's standard library
 * and makes no network call.
 *
 * It is built so that the person running it, and anyone watching the terminal, sees counts and
 * never content:
 * - Standard output is the count of each section and of the values the vault could not open.
 * - Errors name the problem by structure only ("not valid JSON", "missing entries"). A parse
 *   error's own message is never printed, because Node's SyntaxError quotes a slice of the input.
 * - The output file is created with mode 0600 and never overwrites an existing file.
 */
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPORT_FORMAT = 'goodparts-account-export';
export const EXPORT_FORMAT_VERSION = 2;

/** The sections this script lays out, in the order the counts are printed. */
export const COUNTED_SECTIONS = [
  'entries',
  'entry_parts',
  'entry_persons',
  'parts',
  'persons',
  'part_relationships',
  'insights',
  'prompts',
];

/** A refusal whose message is safe to print: it never carries export content. */
export class ExportShapeError extends Error {}

/**
 * Parses and checks the export. Throws ExportShapeError, with a content-free message, when the
 * file is not an export this script knows.
 */
export function parseExport(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ExportShapeError('not valid JSON');
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new ExportShapeError('not a JSON object');
  }
  if (doc.format !== EXPORT_FORMAT) {
    throw new ExportShapeError(`not a GoodParts account export (format is not "${EXPORT_FORMAT}")`);
  }
  if (doc.format_version !== EXPORT_FORMAT_VERSION) {
    throw new ExportShapeError(`unsupported format_version (this script reads ${EXPORT_FORMAT_VERSION})`);
  }
  for (const section of COUNTED_SECTIONS) {
    if (!Array.isArray(doc[section])) throw new ExportShapeError(`missing or malformed section: ${section}`);
  }
  return doc;
}

/** Counts per section, plus `unreadable`: the values the vault could not open. */
export function summarize(doc) {
  const counts = {};
  for (const section of COUNTED_SECTIONS) counts[section] = doc[section].length;
  counts.unreadable = Array.isArray(doc.unreadable) ? doc.unreadable.length : 0;
  return counts;
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** One line, for headings and list items: Markdown headings cannot span lines. */
function oneLine(value) {
  const t = text(value);
  return t === null ? null : t.replace(/\s+/g, ' ');
}

function list(value) {
  return Array.isArray(value) ? value.map(oneLine).filter((v) => v !== null) : [];
}

/** `2026-10-01 07:30 UTC`, or null for a missing or unparseable time. */
export function formatTime(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** `2026-10-01`, or null. */
function day(value) {
  const t = formatTime(value);
  return t === null ? null : t.slice(0, 10);
}

function groupBy(rows, key) {
  const out = new Map();
  for (const row of rows) {
    const k = row?.[key];
    if (typeof k !== 'string') continue;
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(row);
  }
  return out;
}

function byId(rows) {
  return new Map(rows.filter((r) => typeof r?.id === 'string').map((r) => [r.id, r]));
}

function isImport(entry) {
  return entry.source === 'import' || typeof entry.import_id === 'string';
}

/**
 * When the entry happened. An imported entry's created_at is only the batch's admission time
 * (migration 20261018002500_sealed_import_entries.sql), so an import with no occurred_at stays
 * undated rather than taking the import day.
 */
export function entryTime(entry) {
  if (entry.occurred_at != null) return entry.occurred_at;
  return isImport(entry) ? null : entry.created_at ?? null;
}

/** Epoch ms, or null for a missing or unparseable time. */
function epoch(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Newest first by parsed time, so "07:30:00+00:00" and "07:30:00.5+00:00" order correctly; undated last. */
function newestFirst(a, b) {
  const ta = epoch(entryTime(a));
  const tb = epoch(entryTime(b));
  if (ta === null && tb === null) return 0;
  if (ta === null) return 1;
  if (tb === null) return -1;
  return tb - ta;
}

const UNNAMED_PART = 'an unnamed part';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ENTRY_TOKEN = new RegExp(`\\[entry:(${UUID})\\]`, 'gi');
/** A parenthesised citation group, as tokenizeEntryRefs writes it: `([entry:a]; [entry:b])`. */
const ENTRY_GROUP = new RegExp(`\\(\\s*\\[entry:${UUID}\\](?:\\s*[;,]\\s*\\[entry:${UUID}\\])*\\s*\\)`, 'gi');

function entryLabel(id, entriesById) {
  const entry = entriesById.get(id.toLowerCase());
  if (!entry) return 'an entry not in this export';
  const when = formatTime(entryTime(entry)) ?? 'undated';
  return `entry "${oneLine(entry.title) ?? 'Untitled'}", ${when}`;
}

/**
 * Insight text cites entries as `[entry:<uuid>]` (worker stage synthesize-memory,
 * tokenizeEntryRefs), usually inside its own parentheses: `([entry:a]; [entry:b])`. The journal
 * shows entries by time and title, never by id. A group keeps its one pair of parentheses with
 * each token turned into a label; a bare token gets parentheses of its own. A cited entry
 * missing from the export gets a plain placeholder.
 */
export function resolveEntryTokens(value, entriesById) {
  const grouped = value.replace(ENTRY_GROUP, (group) => {
    const ids = [...group.matchAll(ENTRY_TOKEN)].map((m) => m[1]);
    return `(${ids.map((id) => entryLabel(id, entriesById)).join('; ')})`;
  });
  return grouped.replace(ENTRY_TOKEN, (_, id) => `(${entryLabel(id, entriesById)})`);
}

function renderEntry(entry, partsByEntry, personsByEntry) {
  const lines = [];
  const when = formatTime(entryTime(entry)) ?? 'Undated';
  lines.push(`### ${when}: ${oneLine(entry.title) ?? 'Untitled'}`, '');

  const facts = [];
  if (text(entry.mood_primary)) facts.push(`Mood: ${oneLine(entry.mood_primary)}`);
  const themes = list(entry.themes);
  if (themes.length > 0) facts.push(`Themes: ${themes.join(', ')}`);
  if (text(entry.source)) facts.push(`Source: ${oneLine(entry.source)}`);
  if (facts.length > 0) lines.push(facts.join(' · '), '');

  const summary = text(entry.summary);
  if (summary) lines.push('**Summary**', '', summary, '');

  const transcript = text(entry.cleaned_transcript) ?? text(entry.transcript);
  if (transcript) lines.push('**Transcript**', '', transcript, '');

  const reflection = text(entry.reflection);
  if (reflection) lines.push('**Reflection**', '', reflection, '');

  const parts = partsByEntry.get(entry.id) ?? [];
  if (parts.length > 0) {
    lines.push('**Parts**', '');
    for (const p of parts) {
      const quote = oneLine(p.quote);
      lines.push(`- ${oneLine(p.name) ?? 'Unnamed part'}${quote ? `: "${quote}"` : ''}`);
    }
    lines.push('');
  }

  const persons = personsByEntry.get(entry.id) ?? [];
  if (persons.length > 0) {
    lines.push('**People**', '');
    for (const p of persons) {
      const context = oneLine(p.context);
      lines.push(`- ${oneLine(p.name) ?? 'Unnamed person'}${context ? `: ${context}` : ''}`);
    }
    lines.push('');
  }
  return lines;
}

function renderPart(part) {
  const lines = [`### ${oneLine(part.name) ?? 'Unnamed part'}`, ''];
  const facts = [];
  if (text(part.role_category)) facts.push(`Role: ${oneLine(part.role_category)}`);
  if (Number.isInteger(part.frequency)) facts.push(`Appearances: ${part.frequency}`);
  const first = day(part.first_seen);
  const last = day(part.last_seen);
  if (first) facts.push(`First seen: ${first}`);
  if (last) facts.push(`Last seen: ${last}`);
  if (facts.length > 0) lines.push(facts.join(' · '), '');
  for (const field of ['description', 'summary']) {
    const t = text(part[field]);
    if (t) lines.push(t, '');
  }
  for (const [label, field] of [['Triggers', 'triggers'], ['Beliefs', 'beliefs'], ['Also called', 'name_aliases']]) {
    const items = list(part[field]);
    if (items.length > 0) lines.push(`${label}: ${items.join('; ')}`, '');
  }
  return lines;
}

function renderPerson(person) {
  const lines = [`### ${oneLine(person.name) ?? 'Unnamed person'}`, ''];
  if (text(person.relationship)) lines.push(`Relationship: ${oneLine(person.relationship)}`, '');
  const summary = text(person.summary);
  if (summary) lines.push(summary, '');
  return lines;
}

function renderInsight(insight, entriesById) {
  const when = day(insight.created_at);
  const lines = [`### ${oneLine(insight.title) ?? 'Untitled insight'}`, ''];
  if (when) lines.push(`${when}`, '');
  for (const field of ['body', 'detail_body']) {
    const t = text(insight[field]);
    if (t) lines.push(resolveEntryTokens(t, entriesById), '');
  }
  return lines;
}

function renderMemory(memory) {
  if (memory === null || typeof memory !== 'object') return [];
  const lines = ['## What GoodParts remembered', ''];
  const summary = text(memory.summary);
  if (summary) lines.push(summary, '');
  for (const [label, field] of [
    ['Key insights', 'key_insights'],
    ['Active parts', 'active_parts'],
    ['Recurring themes', 'recurring_themes'],
    ['Trigger patterns', 'trigger_patterns'],
    ['Growth areas', 'growth_areas'],
  ]) {
    const items = list(memory[field]);
    if (items.length > 0) lines.push(`**${label}**`, '', ...items.map((i) => `- ${i}`), '');
  }
  return lines.length > 2 ? lines : [];
}

function section(title, rows, render) {
  if (rows.length === 0) return [];
  return [`## ${title} (${rows.length})`, '', ...rows.flatMap(render)];
}

/** The whole export as Markdown: entries newest first, then parts, people, insights, memory. */
export function toMarkdown(doc) {
  const partsByEntry = groupBy(doc.entry_parts, 'entry_id');
  const personsByEntry = groupBy(doc.entry_persons, 'entry_id');
  const partsById = byId(doc.parts);
  const entriesById = byId(doc.entries);
  const entries = [...doc.entries].sort(newestFirst);
  const parts = [...doc.parts].sort((a, b) => (b.frequency ?? 0) - (a.frequency ?? 0));

  const relationships = doc.part_relationships
    .map((r) => {
      // A part missing from the export, or one whose sealed name could not be opened, still
      // shows, so the heading's count matches the export's part_relationships count.
      const source = oneLine(partsById.get(r.source_part_id)?.name) ?? UNNAMED_PART;
      const target = oneLine(partsById.get(r.target_part_id)?.name) ?? UNNAMED_PART;
      return `- ${source} → ${target}${text(r.type) ? ` (${oneLine(r.type)})` : ''}`;
    });

  const exportedAt = formatTime(doc.exported_at);
  const lines = [
    '# GoodParts journal',
    '',
    `Exported ${exportedAt ?? 'at an unknown time'}. The full data, including every field, is in the JSON file this was made from.`,
    '',
    ...section('Entries', entries, (e) => renderEntry(e, partsByEntry, personsByEntry)),
    ...section('Parts', parts, renderPart),
    ...(relationships.length > 0 ? [`## How parts relate (${relationships.length})`, '', ...relationships, ''] : []),
    ...section('People', doc.persons, renderPerson),
    ...section('Insights', doc.insights, (i) => renderInsight(i, entriesById)),
    ...renderMemory(doc.memory),
  ];
  return `${lines.join('\n').trimEnd()}\n`;
}

export const USAGE = 'usage: node backend/scripts/journal-export-markdown.mjs <export.json> <journal.md>';

/**
 * Runs the conversion. Returns the exit code; prints only counts, paths and content-free errors.
 * `io` is injectable so tests never touch real files or the console.
 */
export function main(argv, io = { readFileSync, writeFileSync, log: console.log, error: console.error }) {
  if (argv.length !== 2) {
    io.error(USAGE);
    return 1;
  }
  const [input, output] = argv.map((p) => resolve(p));
  if (input === output) {
    io.error('the output path must differ from the export file');
    return 1;
  }
  let raw;
  try {
    raw = io.readFileSync(input, 'utf8');
  } catch (error) {
    io.error(`could not read the export file (${error?.code ?? 'error'})`);
    return 1;
  }
  let doc;
  try {
    doc = parseExport(raw);
  } catch (error) {
    if (error instanceof ExportShapeError) {
      io.error(`refused: ${error.message}`);
      return 2;
    }
    throw error;
  }
  try {
    io.writeFileSync(output, toMarkdown(doc), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (error) {
    const why = error?.code === 'EEXIST' ? 'it already exists; choose a new path' : (error?.code ?? 'error');
    io.error(`could not write the Markdown file: ${why}`);
    return 1;
  }
  const counts = summarize(doc);
  for (const [name, n] of Object.entries(counts)) io.log(`${name}: ${n}`);
  io.log(`wrote ${output}`);
  if (counts.unreadable > 0) io.log('note: the vault could not open some values; they are null in both files');
  return 0;
}

/**
 * Whether `scriptPath` (process.argv[1]) is this module. Both sides go through realpath:
 * import.meta.url is already resolved through symlinks, and argv[1] is not, so a run through a
 * symlinked folder (macOS /tmp, a linked checkout) would otherwise do nothing, silently.
 */
export function isEntrypoint(scriptPath, moduleUrl) {
  if (!scriptPath) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(scriptPath) === real(fileURLToPath(moduleUrl));
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
