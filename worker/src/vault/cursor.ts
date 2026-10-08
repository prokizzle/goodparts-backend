/**
 * Opaque keyset cursors for the vault's list routes.
 *
 * A cursor is base64url JSON naming its kind and the last row's sort key. The client only
 * echoes it back. Decoding validates every value strictly (uuid, ISO timestamp, safe integer)
 * because the values are interpolated into a fixed PostgREST filter (queries.ts): nothing else
 * from the client reaches PostgREST. Anything off is 400 `invalid_request`.
 */
import { invalidRequest } from "./errors.ts";

export const MAX_CURSOR_CHARS = 512;

export interface CreatedCursor {
  readonly c: string;
  readonly i: string;
}
export interface FrequencyCursor {
  readonly f: number;
  readonly i: string;
}
export interface PromptCursor {
  readonly p: number;
  readonly c: string;
  readonly i: string;
}

export interface CursorValues {
  created: CreatedCursor;
  frequency: FrequencyCursor;
  prompt: PromptCursor;
}
export type CursorKind = keyof CursorValues;

const TAGS: Record<CursorKind, string> = { created: "c", frequency: "f", prompt: "p" };
const FIELDS: Record<CursorKind, readonly string[]> = {
  created: ["k", "c", "i"],
  frequency: ["k", "f", "i"],
  prompt: ["k", "p", "c", "i"],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A timestamptz as PostgREST prints it: no quotes, parens or commas can get through. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function isCursorUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function isCursorTimestamp(value: unknown): value is string {
  return typeof value === "string" && TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function isSafeInt(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function valid<K extends CursorKind>(kind: K, obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj).sort();
  if (keys.join(",") !== [...FIELDS[kind]].sort().join(",")) return false;
  if (obj.k !== TAGS[kind] || !isCursorUuid(obj.i)) return false;
  if (kind === "created") return isCursorTimestamp(obj.c);
  if (kind === "frequency") return isSafeInt(obj.f, 0);
  return isSafeInt(obj.p, Number.MIN_SAFE_INTEGER) && isCursorTimestamp(obj.c);
}

export function encodeCursor<K extends CursorKind>(kind: K, values: CursorValues[K]): string {
  const obj = { k: TAGS[kind], ...values } as Record<string, unknown>;
  if (!valid(kind, obj)) throw new Error("cursor: refusing to encode an invalid sort key");
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

export function decodeCursor<K extends CursorKind>(kind: K, raw: string): CursorValues[K] {
  if (raw.length === 0 || raw.length > MAX_CURSOR_CHARS || !BASE64URL.test(raw)) throw invalidRequest();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidRequest();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalidRequest();
  const obj = parsed as Record<string, unknown>;
  if (!valid(kind, obj)) throw invalidRequest();
  const { k: _tag, ...values } = obj;
  return values as unknown as CursorValues[K];
}
