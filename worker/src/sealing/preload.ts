import type { KeySet } from "../crypto/keyset.ts";
import { sql } from "../db.ts";
import { type ClaimSourcesReader, listedClaimSources } from "./claim-sources.ts";
import type { SealedTableName } from "./columns.ts";
import { isSealingEnabled } from "./enabled.ts";
import { isPermanentKeyFailure, KeyNotPreloadedError, type OpenerDeps } from "./opener.ts";
import { sharedKeyring } from "./shared-keyring.ts";

/**
 * Keys for a locked transaction (decision 031 step 9b, GOO-1120 review). On a keyring miss,
 * `openerFor` waits on a DynamoDB read and a KMS unwrap (5 s timeout each). Inside a transaction
 * that holds `lock_account_for_write`, that wait holds the account lock past the app RPCs' 8 s
 * lock wait (renames, merges, entry deletes).
 *
 * So a writer that reads sealed values under the lock calls this first, outside the transaction:
 * it reads which key versions the user's rows in `tables` carry (no content, no keys), loads each
 * key, and returns OpenerDeps that serve only those. An opener built from them inside the
 * transaction never calls out. A value under a version it did not preload (sealed after the
 * probe), or a key that could not be had, falls back to its plaintext like any unopenable value
 * (opener.ts) until step 15.
 *
 * The keys are COPIES (KeySet.clone). The keyring's LRU zeroes its own KeySet on TTL expiry or
 * eviction, and another job's load can trigger that while this transaction waits on a lock or
 * the fence. A copy taken right after the load stays whole until the caller calls `release()`,
 * which it must, in a `finally` around the transaction.
 *
 * A claimed row read before its rekey holds values under its source's key (GOO-1154), so the
 * listed claim sources' keys at the same versions are copied too, and the opener tries them after
 * the user's own (GOO-1158). A source's key that cannot be had is left out, never thrown here; a
 * read that asks for it gets the load's own failure, so a strict read can tell one that may pass
 * from a key that is gone for good.
 */

/** The distinct key versions of the user's rows in `tables`. */
export type KeyVersionReader = (userId: string, tables: readonly SealedTableName[]) => Promise<number[]>;

// Defined beside the opener, which tells it apart from a failure that may pass (GOO-1139).
export { KeyNotPreloadedError } from "./opener.ts";

export const readKeyVersions: KeyVersionReader = async (userId, tables) => {
  const versions = new Set<number>();
  for (const table of tables) {
    const rows = await sql<{ key_version: number }[]>`
      select distinct key_version from ${sql(`public.${table}`)}
       where user_id = ${userId} and key_version is not null
    `;
    for (const row of rows) versions.add(Number(row.key_version));
  }
  return [...versions];
};

/** OpenerDeps over its own copies of the keys; `release()` zeroes them and is idempotent. */
export interface PreloadedOpenerDeps extends OpenerDeps {
  release(): void;
}

/** A copy of a loaded key set, loading again if the cache zeroed it before the copy was taken. */
async function loadCopy(
  keysFor: NonNullable<OpenerDeps["keysFor"]>,
  userId: string,
  version: number,
): Promise<KeySet> {
  for (let attempt = 0; ; attempt++) {
    const loaded = await keysFor(userId, version);
    if (!loaded.destroyed) return loaded.clone();
    if (attempt > 0) throw new KeyNotPreloadedError();
  }
}

/**
 * The listed claim sources: read when the keys come from the keyring (or a reader is given), none
 * when `keysFor` is injected. A failed read throws, as a failed read of the versions does.
 */
async function claimSources(userId: string, deps: OpenerDeps, read?: ClaimSourcesReader): Promise<readonly string[]> {
  const reader = read ?? (deps.keysFor === undefined ? listedClaimSources : undefined);
  return reader === undefined ? [] : reader(userId);
}

export async function preloadedOpenerDeps(
  userId: string,
  tables: readonly SealedTableName[],
  deps: OpenerDeps = {},
  readVersions: KeyVersionReader = readKeyVersions,
  readSources?: ClaimSourcesReader,
): Promise<PreloadedOpenerDeps> {
  if (!(deps.enabled ?? isSealingEnabled())) return { enabled: false, release: () => {} };
  const keysFor = deps.keysFor ?? ((id: string, version: number) => sharedKeyring().keysFor(id, version));
  const versions = await readVersions(userId, tables);
  // Each owner's copies by version: the user's, then each listed claim source's.
  const owners = [userId, ...(versions.length === 0 ? [] : await claimSources(userId, deps, readSources))];
  const keys = new Map<string, Map<number, KeySet>>();
  // A source's first failure that may pass (else its first): what a read of its missing key gets.
  const failures = new Map<string, unknown>();
  for (const owner of owners) {
    const byVersion = new Map<number, KeySet>();
    keys.set(owner, byVersion);
    for (const version of versions) {
      try {
        byVersion.set(version, await loadCopy(keysFor, owner, version));
      } catch (err) {
        // The user's own is left out: the opener inside the transaction reports it, by code, when
        // a value needs it. A source's is kept, so a strict read can tell what kind it was.
        if (owner === userId) continue;
        const kept = failures.get(owner);
        if (kept === undefined || (isPermanentKeyFailure(kept) && !isPermanentKeyFailure(err))) failures.set(owner, err);
      }
    }
  }
  return {
    enabled: true,
    claimSources: owners.slice(1),
    keysFor: async (id, version) => {
      const keySet = keys.get(id)?.get(version);
      if (keySet !== undefined) {
        if (keySet.destroyed) throw new KeyNotPreloadedError();
        return keySet;
      }
      const failure = failures.get(id);
      if (failure !== undefined) throw failure;
      throw new KeyNotPreloadedError();
    },
    release: () => {
      for (const byVersion of keys.values()) for (const keySet of byVersion.values()) keySet.destroy();
    },
  };
}
