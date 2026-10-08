import { createHmac } from "node:crypto";
import { canonicalizeName } from "./canonicalize.ts";
import { CryptoInputError } from "./errors.ts";
import type { KeySet } from "./keyset.ts";
import { assertIdentifier } from "./validate.ts";

/**
 * Keyed digests that let Postgres compare values it can no longer read (decision 031).
 *
 * A blind index is HMAC-SHA256 under the user's `k_bidx`, truncated to 16 bytes. Equal
 * inputs give equal indexes for one user and key version only: another user's index of the
 * same name is unrelated, so the column shows equality within a user and nothing across
 * users.
 *
 * The HMAC input is `goodparts|bidx|<domain>|<value>`. The domain (`parts.name`,
 * `persons.name`) keeps a part and a person with the same name from sharing an index, which
 * would otherwise show that link to anyone holding the table. Aliases must use the domain
 * of the name they are matched against, so `persons.aliases` is indexed under
 * `persons.name`.
 */

export const BLIND_INDEX_BYTES = 16;

/** A domain is `<table>.<column>`, each part a schema identifier. */
function assertDomain(domain: string): void {
  const parts = domain.split(".");
  if (parts.length !== 2) {
    throw new CryptoInputError("blind index domain must be <table>.<column>");
  }
  assertIdentifier("blind index domain table", parts[0] as string);
  assertIdentifier("blind index domain column", parts[1] as string);
}

/** Blind index of an already-canonical value. */
export function blindIndex(keys: KeySet, domain: string, value: string): Buffer {
  assertDomain(domain);
  return createHmac("sha256", keys.bidxKey)
    .update(`goodparts|bidx|${domain}|${value}`, "utf8")
    .digest()
    .subarray(0, BLIND_INDEX_BYTES);
}

/**
 * Blind index of a part or person name: canonicalise as the SQL does, then index.
 *
 * Returns null for a name that canonicalises to '' — the SQL RPCs treat those as
 * non-canonicalizable and no-op, so there is nothing to index.
 */
export function nameBlindIndex(keys: KeySet, domain: string, name: string | null | undefined): Buffer | null {
  const canonical = canonicalizeName(name);
  if (canonical === "") return null;
  return blindIndex(keys, domain, canonical);
}

/**
 * Keyed content hash, hex: HMAC-SHA256(k_hash, text). Replaces the plain SHA-256 in
 * `embedding*_hash`, which today lets anyone holding the table confirm a guessed text.
 * Hex keeps it a drop-in for the existing text columns.
 */
export function contentHash(keys: KeySet, text: string): string {
  return createHmac("sha256", keys.hashKey).update(text, "utf8").digest("hex");
}
