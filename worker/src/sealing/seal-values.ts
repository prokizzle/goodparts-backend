import { blindIndex, nameBlindIndex } from "../crypto/blind-index.ts";
import { seal } from "../crypto/field.ts";
import type { KeySet } from "../crypto/keyset.ts";
import type { SealedTable } from "./columns.ts";

/**
 * The pure half of the sealer: one row's plaintext bytes in, every sealed value out.
 *
 * Always the whole row. The seal guard (expand migration, rule C) refuses a key_version change
 * that keeps any old sealed value, and a fresh nonce makes every rewritten value differ, so a
 * whole-row reseal is valid at any version, including a row last sealed under an older one.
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
}

export interface SealedRow {
  /** `<column>_enc` for every sealed column, null where the plaintext is null. */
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
 */
export function sealRowValues(keys: KeySet, spec: SealedTable, row: PlainRow): SealedRow {
  const sealed: Record<string, Buffer | null> = {};
  for (const column of Object.keys(spec.columns)) {
    const plain = row.bytes[column] ?? null;
    sealed[`${column}${ENC_SUFFIX}`] = plain === null ? null : seal(keys, { table: spec.table, column }, plain);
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
