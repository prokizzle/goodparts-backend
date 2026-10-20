import { blindIndex, nameBlindIndex } from "../crypto/blind-index.ts";
import { FieldSealVerifyError } from "../crypto/errors.ts";
import { sealVerified } from "../crypto/field.ts";
import type { KeySet } from "../crypto/keyset.ts";
import type { SealedTable } from "./columns.ts";

/**
 * The pure half of the sealer: one row's plaintext bytes in, every sealed value out.
 *
 * The whole row, but for its sealed-only columns. The seal guard (expand migration, rule C)
 * refuses a key_version change that keeps any old sealed value, and a fresh nonce makes every
 * rewritten value differ, so a whole-row reseal is valid at any version, including a row last
 * sealed under an older one. A sealed-only column (plaintext null, `_enc` set: a tainted model
 * answer, GOO-1146) has no plaintext to reseal from, so its `_enc` is left out and stays as it is;
 * the sealer then keeps the row under the key version that sealed it (sealer.ts).
 */

/** A row as the sweep reads it: each sealed column's plaintext as bytes, or null. */
export interface PlainRow {
  readonly pk: string;
  readonly xmin: string;
  readonly bytes: Readonly<Record<string, Uint8Array | null>>;
  /** Present on tables with a name index. */
  readonly canonicalName?: string | null;
  /** Present on tables with an alias index. */
  readonly nameAliases?: readonly string[] | null;
  /** Columns whose plaintext is null while their `_enc` is set: sealed-only, never resealed. */
  readonly sealedOnly?: readonly string[];
  /** The row's key_version as read; null when nothing of it is sealed. */
  readonly keyVersion?: number | null;
}

export interface SealedRow {
  /**
   * `<column>_enc` for every sealed column, null where the plaintext is null; absent for a
   * sealed-only column, whose sealed copy the write leaves as it is.
   */
  readonly sealed: Readonly<Record<string, Buffer | null>>;
  readonly nameBidx?: Buffer | null;
  /** Null when the aliases are null; empty when no alias canonicalizes to anything. */
  readonly aliasBidx?: readonly Buffer[] | null;
  readonly keyVersion: number;
}

export const ENC_SUFFIX = "_enc";

/**
 * Seal one row. Synchronous on purpose: a KeySet may be zeroed by a cache eviction after any
 * await (crypto/keyring.ts), so the caller fetches keys and calls this with no await between.
 *
 * Every value is checked before it is returned (decision 031 step 8): it is opened again and
 * compared with the plaintext it was sealed from, and a mismatch throws FieldSealVerifyError.
 */
export function sealRowValues(keys: KeySet, spec: SealedTable, row: PlainRow): SealedRow {
  const sealed: Record<string, Buffer | null> = {};
  for (const column of Object.keys(spec.columns)) {
    if (row.sealedOnly?.includes(column)) continue;
    const plain = row.bytes[column] ?? null;
    sealed[`${column}${ENC_SUFFIX}`] = plain === null ? null : sealVerified(keys, { table: spec.table, column }, plain);
  }
  if (!spec.nameIndex) return { sealed, keyVersion: keys.version };

  const { domain, aliases } = spec.nameIndex;
  // From the stored canonical_name, the key the unique constraints already hold: equal blind
  // indexes exactly where canonical names are equal, so the new unique indexes cannot refuse a
  // row the old ones accepted.
  const canonical = row.canonicalName ?? "";
  const nameBidx = canonical === "" ? null : blindIndex(keys, domain, canonical);
  if (!aliases) return { sealed, nameBidx, keyVersion: keys.version };

  let aliasBidx: Buffer[] | null = null;
  if (row.nameAliases !== null && row.nameAliases !== undefined) {
    const seen = new Set<string>();
    aliasBidx = [];
    for (const alias of row.nameAliases) {
      const index = nameBlindIndex(keys, domain, alias);
      if (index === null) continue;
      const hex = index.toString("hex");
      if (seen.has(hex)) continue;
      seen.add(hex);
      aliasBidx.push(index);
    }
  }
  return { sealed, nameBidx, aliasBidx, keyVersion: keys.version };
}

/** One pending row's outcome: its sealed values, or why it is left pending. */
export type SealAttempt =
  | { readonly row: PlainRow; readonly values: SealedRow }
  | { readonly row: PlainRow; readonly failure: "verify_failed" };

/**
 * Seal a chunk's rows. A row whose values fail the round trip is left out (`verify_failed`), so it
 * stays pending and the rest of the chunk is still written. Any other error throws: without
 * usable keys nothing in the chunk can be sealed.
 */
export function sealPendingRows(
  keys: KeySet | ((row: PlainRow) => KeySet),
  spec: SealedTable,
  rows: readonly PlainRow[],
): SealAttempt[] {
  return rows.map((row) => {
    try {
      return { row, values: sealRowValues(typeof keys === "function" ? keys(row) : keys, spec, row) };
    } catch (err) {
      if (err instanceof FieldSealVerifyError) return { row, failure: "verify_failed" as const };
      throw err;
    }
  });
}
