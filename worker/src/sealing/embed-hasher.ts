import { contentHash } from "../crypto/blind-index.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { type EmbedHasher, embedHash } from "../embedding-cache.ts";
import { captureError } from "../sentry.ts";

/**
 * The embedding cache keyed on HMAC(k_hash, text) (decision 031: `embedding*_hash` becomes a
 * keyed hash), still accepting a row's legacy sha256 until the stage rewrites it.
 *
 * Holds the KeySet, so use it synchronously after fetching the keys, as every KeySet must be: a
 * cache eviction zeroes it, and it then throws rather than hash under zeros.
 */
/**
 * Replace legacy cache hashes with keyed ones, for the hits a keyed plan listed in `rehash`.
 * Matches the hash the row was read with, so a concurrent re-embed is never overwritten, and the
 * user whose k_hash made the new hash: claim_anonymous_data can move the row to another account
 * mid-stage, and that account's row must never hold an HMAC under the anonymous user's key.
 * Best-effort, like the stages' own cache writes: a failure leaves the legacy hash, which still
 * matches. Returns how many rows changed.
 */
export async function rewriteLegacyHashes(
  // biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql, as the stages pass it.
  db: any,
  table: "parts" | "persons",
  hashColumn: string,
  userId: string,
  rows: readonly { item: { id: string; embedding_hash: string | null }; hash: string }[],
): Promise<number> {
  let changed = 0;
  for (const { item, hash } of rows) {
    try {
      const updated: unknown[] = await db`
        update ${db("public")}.${db(table)} set ${db(hashColumn)} = ${hash}
         where id = ${item.id} and user_id = ${userId}::uuid and ${db(hashColumn)} = ${item.embedding_hash}
        returning 1
      `;
      changed += updated.length;
    } catch (err) {
      // The legacy hash still matches; the next run tries again.
      captureError(err, { flow: "embeddingCache.rehash", table });
    }
  }
  return changed;
}

/**
 * For a run whose keys cannot be had while sealing is on. The stored hashes may be keyed, and
 * the legacy hasher would read every one of them as a miss: the stage would re-embed the
 * directory and overwrite keyed hashes with sha256 ones. Instead any stored vector is reused for
 * this run (an edited text keeps its old vector until the keys are back), and nothing is
 * rehashed. Nothing is embedded either: a row with no stored vector stays heuristic-only until
 * the keys are back. Storing a plaintext sha256 for it would bring back the guessed-text oracle
 * that k_hash removes.
 */
export const keylessHasher: EmbedHasher = {
  hash: embedHash,
  matches: (stored) => stored !== null,
  rehashes: false,
  embedsMisses: false,
};

export function keyedHasher(keys: KeySet): EmbedHasher {
  return {
    hash: (text) => contentHash(keys, text),
    matches: (stored, text) => stored !== null && (stored === contentHash(keys, text) || stored === embedHash(text)),
  };
}
