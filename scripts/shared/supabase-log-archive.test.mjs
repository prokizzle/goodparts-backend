import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import {
  ARCHIVE_SOURCES,
  BUCKET,
  REGION,
  dayWindow,
  objectKey,
  packDay,
  parseListing,
  previousUtcDay,
  verifyListing,
} from './supabase-log-archive.mjs';

test('previousUtcDay is the UTC calendar day before now', () => {
  assert.equal(previousUtcDay(new Date('2026-10-30T23:59:59Z')), '2026-10-29');
  assert.equal(previousUtcDay(new Date('2026-11-01T00:00:01Z')), '2026-10-31');
});

test('dayWindow is the whole UTC day, start inclusive, end exclusive', () => {
  const { start, end } = dayWindow('2026-10-29');
  assert.equal(start.toISOString(), '2026-10-29T00:00:00.000Z');
  assert.equal(end.toISOString(), '2026-10-30T00:00:00.000Z');
  assert.throws(() => dayWindow('2026-13-01'), /day/);
  assert.throws(() => dayWindow('yesterday'), /day/);
});

test('objectKey puts each source under supabase/<source>/<day>.json.gz', () => {
  assert.equal(objectKey('edge_logs', '2026-10-29'), 'supabase/edge_logs/2026-10-29.json.gz');
  assert.throws(() => objectKey('edge_logs; drop', '2026-10-29'), /source/);
});

test('ARCHIVE_SOURCES covers every source the evidence table names and nothing unknown', () => {
  for (const s of ['edge_logs', 'auth_logs', 'auth_audit_logs', 'postgres_logs', 'function_edge_logs', 'function_logs', 'storage_logs', 'postgrest_logs', 'realtime_logs', 'pgbouncer_logs', 'supavisor_logs', 'workflow_run_logs']) {
    assert.ok(ARCHIVE_SOURCES.includes(s), s);
  }
  assert.equal(new Set(ARCHIVE_SOURCES).size, ARCHIVE_SOURCES.length);
  assert.equal(BUCKET, 'goodparts-audit-logs-063331380238');
  assert.equal(REGION, 'us-east-1');
});

test('packDay gzips a self-describing JSON document, rows untouched', () => {
  const rows = [{ id: 'a', timestamp: 1, event_message: 'checkpoint starting: time', attrs: '{}' }];
  const packed = packDay({ ref: 'r', source: 'postgres_logs', day: '2026-10-29', rows });
  const doc = JSON.parse(gunzipSync(packed).toString('utf8'));
  assert.deepEqual(doc.rows, rows);
  assert.equal(doc.source, 'postgres_logs');
  assert.equal(doc.day, '2026-10-29');
  assert.equal(doc.row_count, 1);
  assert.equal(doc.start, '2026-10-29T00:00:00.000Z');
  assert.equal(doc.end, '2026-10-30T00:00:00.000Z');
});

const LISTING = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><Prefix>supabase/edge_logs/2026-10-29.json.gz</Prefix><KeyCount>1</KeyCount>
<Contents><Key>supabase/edge_logs/2026-10-29.json.gz</Key><LastModified>2026-10-30T05:31:00.000Z</LastModified><ETag>"x"</ETag><Size>1234</Size><StorageClass>STANDARD</StorageClass></Contents></ListBucketResult>`;

test('parseListing reads key and size from ListObjectsV2 XML', () => {
  assert.deepEqual(parseListing(LISTING), [{ key: 'supabase/edge_logs/2026-10-29.json.gz', size: 1234 }]);
  assert.deepEqual(parseListing('<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>'), []);
});

test('verifyListing accepts the exact key with the uploaded size and refuses anything else', () => {
  const key = 'supabase/edge_logs/2026-10-29.json.gz';
  assert.equal(verifyListing(parseListing(LISTING), key, 1234), null);
  assert.match(verifyListing(parseListing(LISTING), key, 999), /size/);
  assert.match(verifyListing([], key, 1234), /missing/);
  assert.match(verifyListing([{ key, size: 0 }], key), /empty/);
  // The watchdog passes no expected size: any non-empty object is a kept day.
  assert.equal(verifyListing([{ key, size: 7 }], key), null);
});

// ---------------------------------------------------------------------------------------------
// The network paths, with an injected fetch (review threads on #1287).

import { archive, archiveWindowProblem, check, PAGE } from './supabase-log-archive.mjs';

const NOW = new Date('2026-10-31T05:30:00Z');
const CREDS = { accessKeyId: 'AKID', secretAccessKey: 'secret' };

test('archiveWindowProblem refuses a day in progress and a day past Supabase retention', () => {
  assert.equal(archiveWindowProblem('2026-10-30', NOW), null);
  assert.equal(archiveWindowProblem('2026-10-25', NOW), null, 'the oldest day still whole inside the 7 days');
  assert.match(archiveWindowProblem('2026-10-31', NOW), /not ended/);
  assert.match(archiveWindowProblem('2026-10-24', NOW), /older than Supabase/, 'its first hours have already aged out');
});

/** A fake S3 + Management API. `plan` maps a source to its page sizes or an error; S3 is a Map. */
function fakeWorld({ plan = {}, s3 = new Map(), failPutFor = new Set(), failListOnce = false } = {}) {
  const calls = [];
  let listFailures = failListOnce ? 1 : 0;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push(`${init.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (url.host === 'api.supabase.com') {
      const source = /source = '([a-z_]+)'/.exec(url.searchParams.get('sql'))[1];
      const offset = Number(/offset (\d+)/.exec(url.searchParams.get('sql'))[1]);
      const spec = plan[source] ?? [0];
      if (spec === 'boom') return { status: 500, ok: false, json: async () => ({ error: 'boom' }) };
      const pageSize = spec[offset / PAGE] ?? 0;
      return { status: 200, ok: true, json: async () => ({ result: Array.from({ length: pageSize }, (_, i) => ({ id: `${source}-${offset + i}` })) }) };
    }
    const key = decodeURIComponent(url.pathname.slice(1));
    if (init.method === 'PUT') {
      if (failPutFor.has(key)) return { status: 403, ok: false, text: async () => '' };
      s3.set(key, init.body.length);
      return { status: 200, ok: true, text: async () => '' };
    }
    if (listFailures > 0) { listFailures -= 1; return { status: 500, ok: false, text: async () => '' }; }
    const prefix = url.searchParams.get('prefix');
    const hits = [...s3].filter(([k]) => k.startsWith(prefix)).map(([k, size]) => `<Contents><Key>${k}</Key><Size>${size}</Size></Contents>`).join('');
    return { status: 200, ok: true, text: async () => `<ListBucketResult>${hits}</ListBucketResult>` };
  };
  return { fetchImpl, calls, s3 };
}

test('archive pages a source past a full page, uploads every source (empty days too) and verifies each', async () => {
  const world = fakeWorld({ plan: { postgres_logs: [PAGE, 7] } });
  const failures = await archive({ day: '2026-10-30', token: 't', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {}, now: NOW });
  assert.deepEqual(failures, []);
  assert.equal(world.s3.size, ARCHIVE_SOURCES.length);
  assert.equal(world.calls.filter((c) => c.includes('api.supabase.com')).length, ARCHIVE_SOURCES.length + 1, 'postgres_logs took two pages');
  assert.ok(world.s3.get('supabase/edge_logs/2026-10-30.json.gz') > 0, 'an empty day is still an object');
});

test('a failed page stops that source before any PUT, and the other sources still run', async () => {
  const world = fakeWorld({ plan: { auth_logs: 'boom' } });
  const failures = await archive({ day: '2026-10-30', token: 't', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {}, now: NOW });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /auth_logs.*500/);
  assert.ok(!world.s3.has('supabase/auth_logs/2026-10-30.json.gz'));
  assert.equal(world.s3.size, ARCHIVE_SOURCES.length - 1);
});

test('a refused PUT and a listing failure are reported while later sources continue', async () => {
  // The first listing (edge_logs' kept-day pre-check) fails; auth_logs' PUT is refused.
  const world = fakeWorld({ failPutFor: new Set(['supabase/auth_logs/2026-10-30.json.gz']), failListOnce: true });
  const failures = await archive({ day: '2026-10-30', token: 't', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {}, now: NOW });
  assert.equal(failures.length, 2, failures.join('\n'));
  assert.match(failures[0], /edge_logs.*ListObjectsV2.*500/);
  assert.match(failures[1], /auth_logs.*PUT.*403/);
  assert.ok(world.s3.has('supabase/postgres_logs/2026-10-30.json.gz'));
});

test('archive never replaces a day already kept', async () => {
  const world = fakeWorld({ plan: { edge_logs: [3] } });
  world.s3.set('supabase/edge_logs/2026-10-30.json.gz', 999);
  const failures = await archive({ day: '2026-10-30', token: 't', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {}, now: NOW });
  assert.deepEqual(failures, []);
  assert.equal(world.s3.get('supabase/edge_logs/2026-10-30.json.gz'), 999);
  assert.ok(!world.calls.some((c) => c.startsWith('PUT') && c.includes('/edge_logs/')), 'no PUT for the kept source');
});

test('archive refuses an unarchivable day without touching the network', async () => {
  const world = fakeWorld();
  const failures = await archive({ day: '2026-10-31', token: 't', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {}, now: NOW });
  assert.equal(failures.length, ARCHIVE_SOURCES.length);
  assert.deepEqual(world.calls, []);
});

test('check reports every missing or empty source and passes when all are kept', async () => {
  const world = fakeWorld();
  let failures = await check({ day: '2026-10-30', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {} });
  assert.equal(failures.length, ARCHIVE_SOURCES.length);
  for (const s of ARCHIVE_SOURCES) world.s3.set(objectKey(s, '2026-10-30'), 10);
  world.s3.set(objectKey('storage_logs', '2026-10-30'), 0);
  failures = await check({ day: '2026-10-30', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {} });
  assert.deepEqual(failures.map((f) => f.split(':')[0]), [objectKey('storage_logs', '2026-10-30')]);
  world.s3.set(objectKey('storage_logs', '2026-10-30'), 10);
  assert.deepEqual(await check({ day: '2026-10-30', creds: CREDS, fetchImpl: world.fetchImpl, log: () => {} }), []);
});
