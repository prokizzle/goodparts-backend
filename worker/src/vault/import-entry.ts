/**
 * The import checks, ported (decision 031, step 11): `public.parse_import_entry` and the
 * payload checks of `public.import_entries`, both in
 * supabase/migrations/20260929000001_journal_export_provenance.sql. Once transcripts are
 * ciphertext, Postgres cannot read them, so the vault refuses here with the same codes, in the
 * same order, naming the same entry (`entry <n>`, zero-based) where SQL sets DETAIL.
 *
 * Not ported: the checks that need the database (auth, the account lock, withdrawal, the
 * client-key replay, import_limit_reached) and the 4,000,000-octet payload guard, which the RPC
 * keeps. SQL runs the replay lookup between the client-key and kind checks, so a replay with a
 * bad kind or empty entries returns its batch there; a caller must look the key up first.
 *
 * Input is JSON.parse output: plain objects, arrays, strings, numbers, booleans, null.
 */
import { refused } from "./refusals.ts";
import { pgBtrim, pgCharLength, pgNullifBlank, pgWordCount } from "./pg-text.ts";

export const IMPORT_SOURCE_KINDS = ["chatgpt", "text", "file", "journal_export"] as const;
export type ImportSourceKind = (typeof IMPORT_SOURCE_KINDS)[number];

export const IMPORT_LIMITS = {
  maxEntries: 50,
  maxEntryChars: 20_000,
  maxTotalChars: 200_000,
  minWords: 5,
  maxClientKeyChars: 200,
} as const;

export interface ParsedImportEntry {
  readonly transcript: string;
  /** ISO 8601 UTC from `Date.toISOString()`, or null for an undated entry. */
  readonly occurredAt: string | null;
}

/** `c_ws`: btrim's set in parse_import_entry. Not JS `trim()`, which also strips \v, NBSP, ... */
const WS = " \t\r\n";
const EARLIEST_MS = Date.UTC(2000, 0, 1);
const SKEW_MS = 5 * 60_000;
const DAY_MICROS = 86_400_000_000;
/** The SQL pattern verbatim. Postgres `\d` also matches non-ASCII digits, which timestamptz input then refuses, so ASCII `\d` gives the same answer. */
const OCCURRED_AT =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|([+-])(\d{2})(?::?(\d{2}))?)$/;

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `p_entry -> key`: own keys only, so `__proto__` and inherited names read as absent. */
function field(entry: JsonObject, key: string): unknown {
  return Object.hasOwn(entry, key) ? entry[key] : undefined;
}

function onlyKeys(entry: JsonObject, allowed: readonly string[]): boolean {
  return Object.keys(entry).every((k) => allowed.includes(k));
}

function isKind(value: unknown): value is ImportSourceKind {
  return typeof value === "string" && (IMPORT_SOURCE_KINDS as readonly string[]).includes(value);
}

/** 017 §3: only turns whose role is exactly 'user', btrim'd, blank ones dropped, in order. */
function chatTranscript(entry: JsonObject, index: number): string | null {
  const turns = field(entry, "turns");
  if (!onlyKeys(entry, ["turns", "occurred_at"]) || !Array.isArray(turns)) throw refused("invalid_import_entry", index);
  const valid = turns.every(
    (t) => isObject(t) && typeof field(t, "role") === "string" && typeof field(t, "text") === "string",
  );
  if (!valid) throw refused("invalid_import_entry", index);
  const kept = (turns as readonly JsonObject[])
    .filter((t) => field(t, "role") === "user")
    .map((t) => pgBtrim(field(t, "text") as string, WS))
    .filter((text) => text !== "");
  // string_agg over no rows is NULL.
  return kept.length === 0 ? null : kept.join("\n\n");
}

function plainTranscript(entry: JsonObject, index: number): string {
  const text = field(entry, "text");
  if (!onlyKeys(entry, ["text", "occurred_at"]) || typeof text !== "string") throw refused("invalid_import_entry", index);
  return pgBtrim(text, WS);
}

function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] as number;
}

/**
 * The pattern, then `pg_input_is_valid(raw, 'timestamptz')`, then `::timestamptz`, as measured
 * on PG 17: a real Gregorian date (year 0 refused); hour <= 24, minute <= 59, second <= 60, and
 * the time of day at most 24:00:00 exactly, so 24:00:00 and :60 roll over but 24:00:00.5 and
 * 23:59:60.000001 are refused; offset hours <= 15, minutes <= 59.
 * Returns epoch milliseconds plus the sub-millisecond microseconds, or null when invalid.
 */
function parseTimestamptz(raw: string): { readonly ms: number; readonly subMicros: number } | null {
  const m = OCCURRED_AT.exec(raw);
  if (m === null) return null;
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number) as [number, number, number, number, number];
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const micros = m[7] === undefined ? 0 : Number(m[7].padEnd(6, "0"));
  if (year === 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 24 || minute > 59 || second > 60) return null;
  if (((hour * 60 + minute) * 60 + second) * 1_000_000 + micros > DAY_MICROS) return null;
  let offsetMinutes = 0;
  if (m[8] !== "Z") {
    const offHours = Number(m[10]);
    const offMinutes = m[11] === undefined ? 0 : Number(m[11]);
    if (offHours > 15 || offMinutes > 59) return null;
    offsetMinutes = (m[9] === "-" ? -1 : 1) * (offHours * 60 + offMinutes);
  }
  // Date.UTC reads years 0-99 as 1900-1999, so 0099-12-31T24:00 would roll into 2000. Every such
  // date is before 2000 in Postgres, so it is refused here, before Date.UTC can misread it.
  if (year < 100) return null;
  // Hour 24 and second 60 overflow into the next minute or day, as Postgres rolls them.
  const ms =
    Date.UTC(year, month - 1, day, hour, minute, second, Math.floor(micros / 1000)) - offsetMinutes * 60_000;
  return { ms, subMicros: micros % 1000 };
}

/** occurred_at: absent or JSON null is undated; a string must parse and sit in [2000, now + 5 min]. */
function occurredAt(entry: JsonObject, index: number, nowMs: number): string | null {
  const raw = field(entry, "occurred_at");
  // jsonb_typeof(absent) is NULL, and NULL not in (...) is NULL: no raise.
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw refused("invalid_import_occurred_at", index);
  const parsed = parseTimestamptz(raw);
  if (parsed === null) throw refused("invalid_import_occurred_at", index);
  // Compared at Postgres' microsecond precision; now() has microseconds, nowMs does not.
  const limitMs = nowMs + SKEW_MS;
  const late = parsed.ms > limitMs || (parsed.ms === limitMs && parsed.subMicros > 0);
  if (parsed.ms < EARLIEST_MS || late) throw refused("invalid_import_occurred_at", index);
  // JS Date holds milliseconds: the microseconds Postgres would store are truncated.
  return new Date(parsed.ms).toISOString();
}

/** parse_import_entry: throws refused(code, index). */
export function parseImportEntry(sourceKind: string, entry: unknown, index: number, nowMs: number): ParsedImportEntry {
  if (!isObject(entry)) throw refused("invalid_import_entry", index);
  let transcript: string | null;
  if (sourceKind === "chatgpt") transcript = chatTranscript(entry, index);
  else if (sourceKind === "text" || sourceKind === "file" || sourceKind === "journal_export")
    transcript = plainTranscript(entry, index);
  else throw refused("invalid_import_kind");

  if (transcript === null || transcript === "") throw refused("import_entry_empty", index);
  if (pgCharLength(transcript) > IMPORT_LIMITS.maxEntryChars) throw refused("import_entry_too_long", index);
  if (pgWordCount(transcript) < IMPORT_LIMITS.minWords) throw refused("import_entry_too_short", index);
  return { transcript, occurredAt: occurredAt(entry, index, nowMs) };
}

/**
 * import_entries' payload checks in SQL order: client key, kind, entries array, entry count,
 * each entry, then the total. The client key is `nullif(btrim(key), '')` (spaces only), at most
 * 200 code points; a non-string reads as NULL.
 */
export function parseImportBatch(
  sourceKind: unknown,
  entries: unknown,
  clientKey: unknown,
  nowMs: number,
): readonly ParsedImportEntry[] {
  const key = typeof clientKey === "string" ? pgNullifBlank(clientKey) : null;
  if (key === null || pgCharLength(key) > IMPORT_LIMITS.maxClientKeyChars) throw refused("invalid_import_client_key");
  if (!isKind(sourceKind)) throw refused("invalid_import_kind");
  if (!Array.isArray(entries) || entries.length === 0) throw refused("invalid_import_entries");
  if (entries.length > IMPORT_LIMITS.maxEntries) throw refused("import_too_many_entries");

  const parsed = entries.map((entry, index) => parseImportEntry(sourceKind, entry, index, nowMs));
  const total = parsed.reduce((sum, p) => sum + pgCharLength(p.transcript), 0);
  if (total > IMPORT_LIMITS.maxTotalChars) throw refused("import_too_large");
  return parsed;
}
