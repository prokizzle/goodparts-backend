import { CryptoInputError } from "./errors.ts";

/**
 * Input checks for everything that ends up inside an AAD, an HKDF info string or a field
 * header. They are strict on purpose: the AAD is a `|`-joined string, so a table name
 * containing `|` or `.` could make two different contexts encode to the same bytes.
 */

/** Largest key version the u16 header field can carry. Version 0 is never issued. */
export const MAX_KEY_VERSION = 0xffff;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * A user id as Postgres prints a uuid: lowercase, hyphenated.
 *
 * Uppercase is refused rather than lowercased. The AAD binds the id byte for byte, and a
 * caller that passes `A1B2...` would seal under one AAD and later open with the database's
 * lowercase spelling, which fails as `auth_failed` far from the bug.
 */
export function assertUserId(userId: string): void {
  if (!UUID_RE.test(userId)) {
    throw new CryptoInputError("user id must be a lowercase uuid");
  }
}

/** A key version: integer in 1..65535. */
export function assertKeyVersion(version: number): void {
  if (!Number.isInteger(version) || version < 1 || version > MAX_KEY_VERSION) {
    throw new CryptoInputError(`key version must be an integer in 1..${MAX_KEY_VERSION}`);
  }
}

/** A Postgres identifier as used in this schema: lowercase snake case, at most 63 bytes. */
export function assertIdentifier(kind: string, value: string): void {
  if (!IDENTIFIER_RE.test(value)) {
    throw new CryptoInputError(`${kind} must be a lowercase snake_case identifier`);
  }
}
