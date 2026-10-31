#!/usr/bin/env node
/**
 * Keeps Supabase's logs past their 7 days (GOO-916, runbook gap 8).
 *
 * Supabase keeps every log source for 7 days and answers at most 24 hours per query. The breach
 * runbook needs evidence that outlives a 60-day scoping window, and Nick chose this daily copy
 * over the $60-a-month native log drain. Once a day (backend-log-archive.yml) `archive` pulls the
 * previous UTC day of every source through the Management API's read-only logs endpoint, the
 * same call the runbook recipe makes by hand, and PUTs each source as one gzip JSON object:
 *
 *   s3://goodparts-audit-logs-063331380238/supabase/<source>/<YYYY-MM-DD>.json.gz
 *
 * The bucket's lifecycle rule expires `supabase/` at 90 days, the period the privacy page states.
 * An empty day is still written (0 rows), so a kept day and a missed day never look the same.
 * After each PUT the object is listed back and its size compared with what was sent; a mismatch
 * fails the run. A day already kept is never replaced (a rerun fills gaps only), a day still in
 * progress is refused, and so is a day older than Supabase's 7-day retention, which could only be
 * written empty. `check`, run later the same day, lists yesterday's object for every source and
 * fails loudly on a missing or empty one: that is the alert for a day the archive did not run at
 * all (runner down, schedule skipped), which a failure step inside the archive job cannot raise.
 *
 * Content: edge_logs carry request paths, IPs and JWT subjects, and postgres_logs can echo SQL
 * literals in error lines (none in the 2026-10-30 pre-flight). The archive is personal data and
 * lives only in the restricted bucket; nothing here prints a log line, only counts and keys.
 *
 * Credentials (environment, never printed): SUPABASE_ACCESS_TOKEN (read-only personal access
 * token, the migration-drift one), AWS_LOG_ARCHIVER_ACCESS_KEY_ID and
 * AWS_LOG_ARCHIVER_SECRET_ACCESS_KEY (IAM user goodparts-log-archiver: s3:PutObject and
 * ListBucket on supabase/* only).
 *
 * Usage:
 *   node scripts/supabase-log-archive.mjs archive [--day YYYY-MM-DD]
 *   node scripts/supabase-log-archive.mjs check   [--day YYYY-MM-DD]
 * Exit 0 only when every source is written and verified (or, for check, present and non-empty).
 */
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { signS3Request } from './s3-sigv4.mjs';

export const PROJECT_REF = 'leedktubqleobkmejral';
export const BUCKET = 'goodparts-audit-logs-063331380238';
export const REGION = 'us-east-1';
export const PREFIX = 'supabase';
export const PAGE = 1000;
/** Every source the runbook evidence table names (context/compliance/breach-runbook.md). */
export const ARCHIVE_SOURCES = Object.freeze([
  'edge_logs', 'auth_logs', 'auth_audit_logs', 'postgres_logs', 'function_edge_logs', 'function_logs',
  'storage_logs', 'postgrest_logs', 'realtime_logs', 'pgbouncer_logs', 'supavisor_logs', 'workflow_run_logs',
]);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE = /^[a-z_]+$/;

export function previousUtcDay(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  return d.toISOString().slice(0, 10);
}

/** [start, end) of a UTC calendar day. Throws on anything but a real YYYY-MM-DD. */
export function dayWindow(day) {
  if (!DAY.test(day)) throw new Error(`day must be YYYY-MM-DD, got ${JSON.stringify(day)}`);
  const start = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== day) throw new Error(`day is not a calendar day: ${day}`);
  return { start, end: new Date(start.getTime() + 864e5) };
}

/** Supabase keeps a log source this many days; an older window reads back empty, not missing. */
export const SUPABASE_RETENTION_DAYS = 7;

/**
 * Why `day` must not be archived now, or null. A day still in progress would be written short and
 * pass verification; a day older than Supabase's retention would be written empty and, on a
 * rerun, could replace real evidence. Both are refused before any network call.
 */
export function archiveWindowProblem(day, now = new Date()) {
  const { start, end } = dayWindow(day);
  if (end.getTime() > now.getTime()) return `${day} has not ended yet (UTC); archive it tomorrow`;
  const oldest = new Date(now.getTime() - SUPABASE_RETENTION_DAYS * 864e5);
  if (start.getTime() < oldest.getTime()) return `${day} is older than Supabase's ${SUPABASE_RETENTION_DAYS}-day retention; it cannot be archived completely and is refused`;
  return null;
}

export function objectKey(source, day) {
  if (!SOURCE.test(source)) throw new Error(`source name refused: ${JSON.stringify(source)}`);
  dayWindow(day);
  return `${PREFIX}/${source}/${day}.json.gz`;
}

/** One source's day as gzip JSON. Rows are stored as the API returned them. */
export function packDay({ ref, source, day, rows }) {
  const { start, end } = dayWindow(day);
  const doc = { ref, source, day, start: start.toISOString(), end: end.toISOString(), row_count: rows.length, rows };
  return gzipSync(Buffer.from(JSON.stringify(doc), 'utf8'), { level: 9 });
}

/** Key and size of every <Contents> entry in a ListObjectsV2 answer. */
export function parseListing(xml) {
  const out = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([^<]*)<\/Key>/.exec(m[1])?.[1];
    const size = /<Size>(\d+)<\/Size>/.exec(m[1])?.[1];
    if (key !== undefined && size !== undefined) out.push({ key: decodeXml(key), size: Number(size) });
  }
  return out;
}

function decodeXml(text) {
  return text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

/** null when `key` is listed, non-empty and (if given) exactly `expectedSize` bytes; else why not. */
export function verifyListing(entries, key, expectedSize) {
  const hit = entries.find((e) => e.key === key);
  if (!hit) return `${key} is missing from the bucket listing`;
  if (hit.size === 0) return `${key} is empty`;
  if (expectedSize !== undefined && hit.size !== expectedSize) return `${key} size ${hit.size} differs from the ${expectedSize} bytes sent`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Network

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; the archive was NOT written`);
  return value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One page of one source through the Management API's logs endpoint. Read-only. */
export async function queryLogs({ token, ref, source, start, end, offset, fetchImpl = fetch }) {
  const url = new URL(`https://api.supabase.com/v1/projects/${ref}/analytics/endpoints/logs`);
  url.searchParams.set('sql', `select id, timestamp, source, event_message, toJSONString(log_attributes) as attrs from logs where source = '${source}' order by timestamp, id limit ${PAGE} offset ${offset}`);
  url.searchParams.set('iso_timestamp_start', start.toISOString());
  url.searchParams.set('iso_timestamp_end', end.toISOString());
  for (let attempt = 1; ; attempt++) {
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
    if ((res.status === 429 || res.status >= 500) && attempt < 6) { await sleep(5000 * attempt); continue; }
    const body = await res.json();
    if (!res.ok || body.error) throw new Error(`logs endpoint ${res.status} for ${source}: ${JSON.stringify(body.error ?? '').slice(0, 200)}`);
    if (!Array.isArray(body.result)) throw new Error(`logs endpoint answer for ${source} is not a list of rows`);
    return body.result;
  }
}

export async function pullDay({ token, ref, source, day, fetchImpl }) {
  const { start, end } = dayWindow(day);
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await queryLogs({ token, ref, source, start, end, offset, fetchImpl });
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

function s3Host() {
  return `${BUCKET}.s3.${REGION}.amazonaws.com`;
}

export async function putObject({ creds, key, body, fetchImpl = fetch }) {
  const { headers } = signS3Request({ ...creds, region: REGION, method: 'PUT', host: s3Host(), path: `/${key}`, body,
    headers: { 'content-type': 'application/gzip', 'content-length': String(body.length) } });
  const res = await fetchImpl(`https://${s3Host()}/${key}`, { method: 'PUT', headers, body });
  if (!res.ok) throw new Error(`PUT ${key} failed with ${res.status}`);
}

export async function listKey({ creds, key, fetchImpl = fetch }) {
  const query = `list-type=2&prefix=${encodeURIComponent(key)}`;
  const { headers } = signS3Request({ ...creds, region: REGION, method: 'GET', host: s3Host(), path: '/', query });
  const res = await fetchImpl(`https://${s3Host()}/?${query}`, { headers });
  if (!res.ok) throw new Error(`ListObjectsV2 for ${key} failed with ${res.status}`);
  return parseListing(await res.text());
}

// ---------------------------------------------------------------------------------------------
// Commands

export async function archive({ day, token, creds, ref = PROJECT_REF, fetchImpl, log = console.log, now = new Date() }) {
  const windowProblem = archiveWindowProblem(day, now);
  if (windowProblem) return ARCHIVE_SOURCES.map((source) => `${objectKey(source, day)}: ${windowProblem}`);
  const failures = [];
  for (const source of ARCHIVE_SOURCES) {
    const key = objectKey(source, day);
    try {
      // A day already kept is evidence; it is never replaced, so a rerun only fills gaps.
      if (verifyListing(await listKey({ creds, key, fetchImpl }), key) === null) {
        log(`${key}: already kept, left as is`);
        continue;
      }
      const rows = await pullDay({ token, ref, source, day, fetchImpl });
      const body = packDay({ ref, source, day, rows });
      await putObject({ creds, key, body, fetchImpl });
      const problem = verifyListing(await listKey({ creds, key, fetchImpl }), key, body.length);
      if (problem) throw new Error(problem);
      log(`${key}: ${rows.length} rows, ${body.length} bytes, verified`);
    } catch (err) {
      failures.push(`${key}: ${err.message}`);
      log(`${key}: FAILED: ${err.message}`);
    }
  }
  return failures;
}

export async function check({ day, creds, fetchImpl, log = console.log }) {
  const failures = [];
  for (const source of ARCHIVE_SOURCES) {
    const key = objectKey(source, day);
    try {
      const problem = verifyListing(await listKey({ creds, key, fetchImpl }), key);
      if (problem) throw new Error(problem);
      log(`${key}: present`);
    } catch (err) {
      failures.push(`${key}: ${err.message}`);
      log(`${key}: FAILED: ${err.message}`);
    }
  }
  return failures;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'archive' && command !== 'check') throw new Error('usage: supabase-log-archive.mjs <archive|check> [--day YYYY-MM-DD]');
  let day = previousUtcDay();
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--day' && rest[i + 1]) { day = rest[++i]; continue; }
    throw new Error(`unknown argument ${rest[i]}`);
  }
  dayWindow(day);
  return { command, day };
}

async function main() {
  const { command, day } = parseArgs(process.argv.slice(2));
  const creds = { accessKeyId: env('AWS_LOG_ARCHIVER_ACCESS_KEY_ID'), secretAccessKey: env('AWS_LOG_ARCHIVER_SECRET_ACCESS_KEY') };
  const failures = command === 'archive'
    ? await archive({ day, token: env('SUPABASE_ACCESS_TOKEN'), creds })
    : await check({ day, creds });
  if (failures.length > 0) {
    console.error(`${command} ${day}: ${failures.length} of ${ARCHIVE_SOURCES.length} sources FAILED; the day is NOT fully kept`);
    process.exit(1);
  }
  console.log(`${command} ${day}: all ${ARCHIVE_SOURCES.length} sources ${command === 'archive' ? 'written and verified' : 'present'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
