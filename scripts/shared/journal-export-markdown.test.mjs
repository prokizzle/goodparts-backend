import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COUNTED_SECTIONS,
  ExportShapeError,
  entryTime,
  formatTime,
  isEntrypoint,
  main,
  parseExport,
  resolveEntryTokens,
  summarize,
  toMarkdown,
} from './journal-export-markdown.mjs';

// Synthetic fixture only: invented names and text, never production data.
function fixture(overrides = {}) {
  return {
    format: 'goodparts-account-export',
    format_version: 2,
    exported_at: '2026-11-05T12:00:00Z',
    account: { id: '00000000-0000-4000-8000-000000000001', is_anonymous: false },
    entries: [
      {
        id: 'e1',
        title: 'Morning walk',
        created_at: '2026-10-01T07:30:00Z',
        occurred_at: null,
        transcript: 'raw words about the walk',
        cleaned_transcript: 'Cleaned words about the walk.',
        summary: 'A calm start.',
        mood_primary: 'calm',
        themes: ['rest', 'routine'],
        reflection: null,
        source: 'voice',
      },
      {
        id: 'e2',
        title: 'Late\nnight\tthoughts',
        created_at: '2026-10-03T22:00:00Z',
        occurred_at: '2026-10-03T23:15:00Z',
        transcript: 'Only a raw transcript here.',
        cleaned_transcript: null,
        summary: null,
        themes: [],
      },
    ],
    entry_parts: [
      { id: 'ep1', entry_id: 'e1', part_id: 'p1', name: 'The Planner', quote: 'make a list first' },
      { id: 'ep2', entry_id: 'e2', part_id: 'p2', name: 'The Worrier', quote: null },
    ],
    entry_persons: [{ id: 'epn1', entry_id: 'e1', person_id: 'n1', name: 'Avery Sample', context: 'walked together' }],
    parts: [
      { id: 'p1', name: 'The Planner', role_category: 'manager', frequency: 3, first_seen: '2026-09-01T00:00:00Z', description: 'Keeps lists.', triggers: ['deadlines'], beliefs: [] },
      { id: 'p2', name: 'The Worrier', role_category: 'exile', frequency: 5, summary: 'Shows up at night.' },
    ],
    persons: [{ id: 'n1', name: 'Avery Sample', relationship: 'friend', summary: 'A walking partner.' }],
    part_relationships: [
      { id: 'r1', source_part_id: 'p1', target_part_id: 'p2', type: 'protects' },
      { id: 'r2', source_part_id: 'p1', target_part_id: 'missing', type: 'protects' },
    ],
    insights: [{ id: 'i1', title: 'Evenings are harder', body: 'Most worried entries are late.', created_at: '2026-10-04T00:00:00Z' }],
    prompts: [{ id: 'q1', text: 'What helps at night?' }],
    memory: { summary: 'Walks help.', key_insights: ['routine matters'], active_parts: [] },
    ...overrides,
  };
}

function fakeIo(files = {}) {
  const written = {};
  const out = [];
  const err = [];
  return {
    written,
    out,
    err,
    io: {
      readFileSync(path) {
        if (!(path in files)) throw Object.assign(new Error('nope'), { code: 'ENOENT' });
        return files[path];
      },
      writeFileSync(path, data, options) {
        if (path in files || path in written) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        written[path] = { data, options };
      },
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    },
  };
}

test('parseExport accepts a version-2 GoodParts export', () => {
  const doc = parseExport(JSON.stringify(fixture()));
  assert.equal(doc.entries.length, 2);
});

test('parseExport refuses invalid JSON without echoing any of the input', () => {
  const secret = '{"entries": "a private sentence that must not leak"';
  assert.throws(() => parseExport(secret), (error) => {
    assert.ok(error instanceof ExportShapeError);
    assert.equal(error.message, 'not valid JSON');
    return true;
  });
});

test('parseExport refuses other formats, other versions and missing sections', () => {
  assert.throws(() => parseExport('[]'), /not a JSON object/);
  assert.throws(() => parseExport(JSON.stringify(fixture({ format: 'other' }))), /not a GoodParts account export/);
  assert.throws(() => parseExport(JSON.stringify(fixture({ format_version: 3 }))), /unsupported format_version/);
  for (const section of COUNTED_SECTIONS) {
    assert.throws(() => parseExport(JSON.stringify(fixture({ [section]: null }))), new RegExp(`section: ${section}$`));
  }
});

test('summarize counts each section and the unreadable values', () => {
  assert.deepEqual(summarize(fixture()), {
    entries: 2,
    entry_parts: 2,
    entry_persons: 1,
    parts: 2,
    persons: 1,
    part_relationships: 2,
    insights: 1,
    prompts: 1,
    unreadable: 0,
  });
  const withGaps = fixture({ unreadable: [{ section: 'entries', id: 'e1', column: 'transcript', reason: 'does_not_open' }] });
  assert.equal(summarize(withGaps).unreadable, 1);
});

test('formatTime renders UTC minutes and rejects junk', () => {
  assert.equal(formatTime('2026-10-01T07:30:59Z'), '2026-10-01 07:30 UTC');
  assert.equal(formatTime('not a time'), null);
  assert.equal(formatTime(null), null);
});

test('toMarkdown lists entries newest first, by when they happened', () => {
  const md = toMarkdown(fixture());
  assert.ok(md.startsWith('# GoodParts journal\n'));
  assert.ok(md.includes('## Entries (2)'));
  const late = md.indexOf('### 2026-10-03 23:15 UTC: Late night thoughts');
  const morning = md.indexOf('### 2026-10-01 07:30 UTC: Morning walk');
  assert.ok(late !== -1 && morning !== -1 && late < morning);
});

test('toMarkdown orders by parsed time, whole and fractional seconds mixed', () => {
  // PostgreSQL drops the fraction for whole seconds; string order would put .5 first.
  const doc = fixture({
    entries: [
      { id: 'a', title: 'Whole second', created_at: '2026-10-01T07:30:00+00:00' },
      { id: 'b', title: 'Half second later', created_at: '2026-10-01T07:30:00.5+00:00' },
    ],
    entry_parts: [],
    entry_persons: [],
  });
  const md = toMarkdown(doc);
  assert.ok(md.indexOf('Half second later') < md.indexOf('Whole second'));
});

test('an undated import stays undated and sorts last, never taking its import day', () => {
  const doc = fixture({
    entries: [
      { id: 'old', title: 'From a notebook', source: 'import', import_id: 'imp1', occurred_at: null, created_at: '2026-11-04T10:00:00Z' },
      { id: 'dated', title: 'Dated import', source: 'import', import_id: 'imp1', occurred_at: '2026-01-02T08:00:00Z', created_at: '2026-11-04T10:00:00.001Z' },
      { id: 'new', title: 'Voice take', source: 'voice', created_at: '2026-10-01T07:30:00Z' },
    ],
    entry_parts: [],
    entry_persons: [],
  });
  assert.equal(entryTime(doc.entries[0]), null);
  assert.equal(entryTime(doc.entries[2]), '2026-10-01T07:30:00Z');
  const md = toMarkdown(doc);
  assert.ok(md.includes('### Undated: From a notebook'));
  assert.ok(!md.includes('2026-11-04'));
  const order = ['Voice take', 'Dated import', 'From a notebook'].map((t) => md.indexOf(t));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
});

test('insight citation tokens become entry labels, with a placeholder for a missing entry', () => {
  const cited = '11111111-2222-4333-8444-555555555555';
  const missing = '99999999-2222-4333-8444-555555555555';
  const doc = fixture({
    entries: [{ id: cited, title: 'Morning walk', created_at: '2026-10-01T07:30:00Z' }],
    entry_parts: [],
    entry_persons: [],
    insights: [{ id: 'i1', title: 'Walks help', body: `See [entry:${cited}].`, detail_body: `Also [entry:${missing}].`, created_at: '2026-10-04T00:00:00Z' }],
  });
  const md = toMarkdown(doc);
  assert.ok(md.includes('See (entry "Morning walk", 2026-10-01 07:30 UTC).'));
  assert.ok(md.includes('Also (an entry not in this export).'));
  assert.ok(!md.includes('[entry:'));
  assert.equal(resolveEntryTokens('no tokens', new Map()), 'no tokens');
});

test('a parenthesised citation group keeps one pair of parentheses', () => {
  const a = '11111111-2222-4333-8444-555555555555';
  const b = '22222222-2222-4333-8444-555555555555';
  const byId = new Map([
    [a, { id: a, title: 'Morning walk', created_at: '2026-10-01T07:30:00Z' }],
    [b, { id: b, title: 'Long call', created_at: '2026-10-02T19:00:00Z' }],
  ]);
  assert.equal(
    resolveEntryTokens(`Rested ([entry:${a}]).`, byId),
    'Rested (entry "Morning walk", 2026-10-01 07:30 UTC).',
  );
  assert.equal(
    resolveEntryTokens(`Twice ([entry:${a}]; [entry:${b}]) this week.`, byId),
    'Twice (entry "Morning walk", 2026-10-01 07:30 UTC; entry "Long call", 2026-10-02 19:00 UTC) this week.',
  );
  assert.ok(!resolveEntryTokens(`x ([entry:${a}])`, byId).includes('(('));
});

test('an upper-case citation token still resolves', () => {
  const id = 'abcdef12-2222-4333-8444-555555555555';
  const byId = new Map([[id, { id, title: 'Morning walk', created_at: '2026-10-01T07:30:00Z' }]]);
  assert.equal(
    resolveEntryTokens(`Rested ([entry:${id.toUpperCase()}]).`, byId),
    'Rested (entry "Morning walk", 2026-10-01 07:30 UTC).',
  );
});

test('a relationship whose part is missing or unnamed still shows, so counts match', () => {
  const doc = fixture({
    parts: [{ id: 'p1', name: 'The Planner', frequency: 1 }],
    part_relationships: [
      { source_part_id: 'p1', target_part_id: 'p-gone', type: 'protects' },
      { source_part_id: 'p-gone', target_part_id: 'p1' },
    ],
  });
  const md = toMarkdown(doc);
  assert.ok(md.includes('## How parts relate (2)'));
  assert.ok(md.includes('- The Planner → an unnamed part (protects)'));
  assert.ok(md.includes('- an unnamed part → The Planner'));
});

test('toMarkdown prefers the cleaned transcript and falls back to the raw one', () => {
  const md = toMarkdown(fixture());
  assert.ok(md.includes('Cleaned words about the walk.'));
  assert.ok(!md.includes('raw words about the walk'));
  assert.ok(md.includes('Only a raw transcript here.'));
});

test('toMarkdown shows each entry with its facts, parts and people', () => {
  const md = toMarkdown(fixture());
  assert.ok(md.includes('Mood: calm · Themes: rest, routine · Source: voice'));
  assert.ok(md.includes('**Summary**\n\nA calm start.'));
  assert.ok(md.includes('- The Planner: "make a list first"'));
  assert.ok(md.includes('- The Worrier\n'));
  assert.ok(md.includes('- Avery Sample: walked together'));
});

test('toMarkdown lays out parts by frequency, relationships, people, insights and memory', () => {
  const md = toMarkdown(fixture());
  assert.ok(md.indexOf('### The Worrier') < md.indexOf('### The Planner'));
  assert.ok(md.includes('Role: manager · Appearances: 3 · First seen: 2026-09-01'));
  assert.ok(md.includes('Triggers: deadlines'));
  assert.ok(md.includes('## How parts relate (2)\n\n- The Planner → The Worrier (protects)\n- The Planner → an unnamed part (protects)'));
  assert.ok(md.includes('Relationship: friend'));
  assert.ok(md.includes('### Evenings are harder\n\n2026-10-04\n\nMost worried entries are late.'));
  assert.ok(md.includes('## What GoodParts remembered\n\nWalks help.\n\n**Key insights**\n\n- routine matters'));
  assert.ok(!md.includes('Active parts'));
});

test('toMarkdown handles an empty account', () => {
  const empty = fixture({ entries: [], entry_parts: [], entry_persons: [], parts: [], persons: [], part_relationships: [], insights: [], prompts: [], memory: null });
  assert.equal(toMarkdown(empty), '# GoodParts journal\n\nExported 2026-11-05 12:00 UTC. The full data, including every field, is in the JSON file this was made from.\n');
});

test('main writes the Markdown with mode 0600 and prints counts, never content', () => {
  const { io, written, out, err } = fakeIo({ '/tmp/in.json': JSON.stringify(fixture()) });
  assert.equal(main(['/tmp/in.json', '/tmp/out.md'], io), 0);
  assert.deepEqual(err, []);
  assert.deepEqual(written['/tmp/out.md'].options, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  assert.ok(written['/tmp/out.md'].data.includes('Morning walk'));
  assert.deepEqual(out, [
    'entries: 2',
    'entry_parts: 2',
    'entry_persons: 1',
    'parts: 2',
    'persons: 1',
    'part_relationships: 2',
    'insights: 1',
    'prompts: 1',
    'unreadable: 0',
    'wrote /tmp/out.md',
  ]);
  const printed = out.join('\n');
  for (const content of ['Morning walk', 'Cleaned words', 'The Planner', 'Avery Sample', 'Walks help']) {
    assert.ok(!printed.includes(content), `printed "${content}"`);
  }
});

test('main notes unreadable values without naming them', () => {
  const doc = fixture({ unreadable: [{ section: 'entries', id: 'e1', column: 'transcript', reason: 'does_not_open' }] });
  const { io, out } = fakeIo({ '/tmp/in.json': JSON.stringify(doc) });
  assert.equal(main(['/tmp/in.json', '/tmp/out.md'], io), 0);
  assert.ok(out.includes('unreadable: 1'));
  assert.ok(out.at(-1).startsWith('note: the vault could not open some values'));
});

test('main refuses bad arguments, a shared path, a missing file and an existing output', () => {
  const files = { '/tmp/in.json': JSON.stringify(fixture()), '/tmp/taken.md': 'old' };
  let run = fakeIo(files);
  assert.equal(main(['/tmp/in.json'], run.io), 1);
  assert.match(run.err[0], /^usage:/);

  run = fakeIo(files);
  assert.equal(main(['/tmp/in.json', '/tmp/in.json'], run.io), 1);
  assert.match(run.err[0], /must differ/);

  run = fakeIo(files);
  assert.equal(main(['/tmp/missing.json', '/tmp/out.md'], run.io), 1);
  assert.equal(run.err[0], 'could not read the export file (ENOENT)');

  run = fakeIo(files);
  assert.equal(main(['/tmp/in.json', '/tmp/taken.md'], run.io), 1);
  assert.match(run.err[0], /already exists/);
});

test('isEntrypoint matches this script through a symlinked path, and nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-export-'));
  try {
    const script = fileURLToPath(new URL('./journal-export-markdown.mjs', import.meta.url));
    const link = join(dir, 'linked.mjs');
    symlinkSync(script, link);
    const moduleUrl = new URL('./journal-export-markdown.mjs', import.meta.url).href;
    assert.equal(isEntrypoint(script, moduleUrl), true);
    assert.equal(isEntrypoint(link, moduleUrl), true);
    assert.equal(isEntrypoint(join(dir, 'other.mjs'), moduleUrl), false);
    assert.equal(isEntrypoint(undefined, moduleUrl), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the CLI runs when invoked through a symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-export-'));
  try {
    const script = fileURLToPath(new URL('./journal-export-markdown.mjs', import.meta.url));
    const link = join(dir, 'linked.mjs');
    symlinkSync(script, link);
    const result = spawnSync(process.execPath, [link], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^usage:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main refuses a file that is not an export, printing no content', () => {
  const { io, err, out } = fakeIo({ '/tmp/in.json': '{"note": "a private sentence"' });
  assert.equal(main(['/tmp/in.json', '/tmp/out.md'], io), 2);
  assert.deepEqual(err, ['refused: not valid JSON']);
  assert.deepEqual(out, []);
});
