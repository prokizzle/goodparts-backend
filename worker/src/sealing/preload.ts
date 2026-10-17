import type { KeySet } from "../crypto/keyset.ts";
import { sql } from "../db.ts";
import type { SealedTableName } from "./columns.ts";
import { isSealingEnabled } from "./enabled.ts";
import type { OpenerDeps } from "./opener.ts";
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
 */

/** The distinct key versions of the user's rows in `tables`. */
export type KeyVersionReader = (userId: string, tables: readonly SealedTableName[]) => Promise<number[]>;

/** Raised inside the transaction for a key that was not loaded before it; the opener reports it once. */
export class KeyNotPreloadedError extends Error {
  constructor() {
    super("key not preloaded for this transaction");
    this.name = "KeyNotPreloadedError";
  }
}

const readKeyVersions: KeyVersionReader = async (userId, tables) => {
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

export async function preloadedOpenerDeps(
  userId: string,
  tables: readonly SealedTableName[],
  deps: OpenerDeps = {},
  readVersions: KeyVersionReader = readKeyVersions,
): Promise<PreloadedOpenerDeps> {
  if (!(deps.enabled ?? isSealingEnabled())) return { enabled: false, release: () => {} };
  const keysFor = deps.keysFor ?? ((id: string, version: number) => sharedKeyring().keysFor(id, version));
  const keys = new Map<number, KeySet>();
  for (const version of await readVersions(userId, tables)) {
    try {
      keys.set(version, await loadCopy(keysFor, userId, version));
    } catch {
      // Left out: the opener inside the transaction reports it, by code, when a value needs it.
    }
  }
  return {
    enabled: true,
    keysFor: async (id, version) => {
      const keySet = id === userId ? keys.get(version) : undefined;
      if (keySet === undefined || keySet.destroyed) throw new KeyNotPreloadedError();
      return keySet;
    },
    release: () => {
      for (const keySet of keys.values()) keySet.destroy();
    },
  };
}
