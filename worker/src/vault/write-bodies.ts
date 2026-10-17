/**
 * Reading a write route's JSON body (decision 031, step 11). Each route names the keys it takes;
 * any other key, or a value of the wrong JSON type, is 400 `invalid_request` before PostgREST
 * is called. A key that is absent reads as null, the RPC argument's SQL default.
 *
 * Shape only. The checks that compute on content (letters.ts, import-entry.ts, the transcript
 * and visit checks in writes.ts) answer with the RPC's own refusal codes instead.
 */
import { invalidRequest } from "./errors.ts";

export type JsonObject = Readonly<Record<string, unknown>>;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Refuse any key the route does not take. */
export function onlyKeys(body: JsonObject, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) if (!allowed.includes(key)) throw invalidRequest();
}

function present(body: JsonObject, key: string): unknown {
  return Object.hasOwn(body, key) ? body[key] : null;
}

/** A string, or null when absent or JSON null. */
export function optionalString(body: JsonObject, key: string): string | null {
  const value = present(body, key);
  if (value === null) return null;
  if (typeof value !== "string") throw invalidRequest();
  return value;
}

/** A finite number, or null. */
export function optionalNumber(body: JsonObject, key: string): number | null {
  const value = present(body, key);
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalidRequest();
  return value;
}

/** A uuid, lowercased, or null. */
export function optionalUuid(body: JsonObject, key: string): string | null {
  const value = optionalString(body, key);
  if (value === null) return null;
  return uuidOrInvalid(value);
}

export function uuidOrInvalid(value: string): string {
  if (!UUID.test(value)) throw invalidRequest();
  return value.toLowerCase();
}

/** The key must be present: `{}` is not a way to say null. */
export function requiredNullableString(body: JsonObject, key: string): string | null {
  if (!Object.hasOwn(body, key)) throw invalidRequest();
  return optionalString(body, key);
}
