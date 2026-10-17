import { KeyNotFoundError, KeyShreddedError, KeysForgottenError } from "./errors.ts";
import { readKeyVersion } from "./field.ts";
import { KeySet } from "./keyset.ts";
import { LruCache } from "./lru-cache.ts";
import { dekEncryptionContext, type KmsPort, type UserKeyRecord, type UserKeyStore } from "./ports.ts";
import { assertKeyVersion, assertUserId } from "./validate.ts";

/**
 * Per-user key access (decision 031, "Caching").
 *
 * Unwrapped keys live only here: derived sub-keys in an LRU of `maxEntries` (500) with a
 * `ttlMs` (10 minutes) lifetime, zeroed when evicted. The DEK itself is zeroed as soon as
 * its sub-keys are derived. Concurrent misses for the same (user, version) share one KMS
 * call, so a pipeline run unwraps each user's key once.
 *
 * `forget`, `shred` and `clear` bump the affected users' load generation. A load captures
 * its user's generation when it starts; if that changed by the time the load finishes, the
 * load zeroes what it unwrapped and rejects with `KeysForgottenError`, so a deleted user's
 * keys never reach a caller. Generations are per user: forgetting one user leaves every
 * other user's loads alone.
 *
 * A KeySet handed out here can be zeroed by a later eviction; it then throws on use rather
 * than encrypting under zeros. Fetch keys, seal or open synchronously, and fetch again
 * after any await.
 */

export const DEFAULT_KEY_CACHE_ENTRIES = 500;
export const DEFAULT_KEY_CACHE_TTL_MS = 10 * 60 * 1000;

export interface KeyringOptions {
  readonly kms: KmsPort;
  readonly store: UserKeyStore;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

/** One user's loads in flight: the generation they started under, and how many hold it. */
interface LoadGeneration {
  readonly generation: number;
  readonly holders: number;
}

/** What a load captured when it started, to check against the user's generation later. */
interface LoadTicket {
  readonly userId: string;
  readonly generation: number;
}

function cacheKey(userId: string, version: number): string {
  return `${userId}:${version}`;
}

export class Keyring {
  readonly #kms: KmsPort;
  readonly #store: UserKeyStore;
  readonly #keys: LruCache<string, KeySet>;
  /** Which version a user seals under. Holds no key material, so nothing to zero. */
  readonly #currentVersion: LruCache<string, number>;
  /** Each user's live key versions, newest first. Holds no key material. */
  readonly #liveVersions: LruCache<string, readonly number[]>;
  readonly #pending = new Map<string, Promise<KeySet>>();
  /**
   * Per-user load generations, bumped by `forget` and `clear`. An entry lives only while a
   * load for that user is in flight: with none in flight there is no ticket to invalidate,
   * so the map stays bounded by concurrent loads rather than growing with every deletion.
   */
  readonly #generations = new Map<string, LoadGeneration>();

  constructor(options: KeyringOptions) {
    this.#kms = options.kms;
    this.#store = options.store;
    const cacheOptions = {
      maxEntries: options.maxEntries ?? DEFAULT_KEY_CACHE_ENTRIES,
      ttlMs: options.ttlMs ?? DEFAULT_KEY_CACHE_TTL_MS,
      ...(options.now ? { now: options.now } : {}),
    };
    this.#keys = new LruCache<string, KeySet>({ ...cacheOptions, onEvict: (keys) => keys.destroy() });
    this.#currentVersion = new LruCache<string, number>(cacheOptions);
    this.#liveVersions = new LruCache<string, readonly number[]>(cacheOptions);
  }

  /** Number of (user, version) key sets currently cached. */
  get cachedKeySets(): number {
    return this.#keys.size;
  }

  /**
   * Keys to seal new values with: the user's current version. Creates the user's DEK
   * (version 1) on first use, but never for a deleted user: the store keeps a tombstone, the
   * conditional create fails on it, and the re-read returns it.
   */
  async currentKeys(userId: string): Promise<KeySet> {
    assertUserId(userId);
    const version = this.#currentVersion.get(userId);
    if (version !== undefined) {
      const cached = this.#keys.get(cacheKey(userId, version));
      if (cached) return cached;
    }
    return this.#guarded(userId, async (ticket) => {
      const record = await this.#loadOrCreateRecord(userId);
      if (this.#isCurrent(ticket)) this.#currentVersion.set(userId, record.currentVersion);
      return this.#versionKeys(record, record.currentVersion, ticket);
    });
  }

  /** Keys for one version, to open values sealed under it. */
  async keysFor(userId: string, version: number): Promise<KeySet> {
    assertUserId(userId);
    assertKeyVersion(version);
    const cached = this.#keys.get(cacheKey(userId, version));
    if (cached) return cached;
    return this.#guarded(userId, async (ticket) => {
      const record = await this.#store.get(userId);
      if (record === null) throw new KeyNotFoundError(version);
      return this.#versionKeys(record, version, ticket);
    });
  }

  /**
   * Every key version the user's record holds, newest first (GOO-1031). Blind indexes are per
   * version, so a lookup must try each live one until rekey_user leaves one. Empty for a user
   * with no key yet (nothing of theirs is sealed); never creates one. Cached like the current
   * version; `forget` drops it.
   */
  async liveVersions(userId: string): Promise<number[]> {
    assertUserId(userId);
    const cached = this.#liveVersions.get(userId);
    if (cached !== undefined) return [...cached];
    // Under a ticket like the key loads: a forget, clear or shred that lands during the store
    // read rejects this call, and its late answer never repopulates the cache.
    return this.#guarded(userId, async (ticket) => {
      const record = await this.#store.get(userId);
      if (record === null) return [];
      if (record.status === "deleted") {
        this.forget(userId);
        throw new KeyShreddedError();
      }
      const versions = [...record.wrappedDeks.keys()].sort((a, b) => b - a);
      if (this.#isCurrent(ticket)) this.#liveVersions.set(userId, versions);
      return [...versions];
    });
  }

  /** Keys for the version a sealed field's header names. */
  async keysForField(userId: string, field: Uint8Array): Promise<KeySet> {
    return this.keysFor(userId, readKeyVersion(field));
  }

  /**
   * Crypto-shred one user: write the permanent tombstone, then drop their cached keys. After
   * this, `currentKeys` and `keysFor` throw `KeyShreddedError` and no new DEK is ever created
   * for the id. Forgets before the write too, so cached keys stop answering at once.
   */
  async shred(userId: string): Promise<void> {
    assertUserId(userId);
    this.forget(userId);
    await this.#store.markDeleted(userId);
    this.forget(userId);
  }

  /**
   * Drop and zero every cached key of one user, and make every load of theirs in flight
   * reject. Account deletion uses `shred`, which calls this.
   */
  forget(userId: string): void {
    this.#bumpGeneration(userId);
    const prefix = `${userId}:`;
    for (const key of [...this.#pending.keys()]) {
      if (key.startsWith(prefix)) this.#pending.delete(key);
    }
    this.#keys.deleteWhere((key) => key.startsWith(prefix));
    this.#currentVersion.delete(userId);
    this.#liveVersions.delete(userId);
  }

  /** Drop and zero every cached key, and make every load in flight reject. */
  clear(): void {
    for (const userId of [...this.#generations.keys()]) this.#bumpGeneration(userId);
    this.#pending.clear();
    this.#keys.clear();
    this.#currentVersion.clear();
    this.#liveVersions.clear();
  }

  /** Run one public load under a ticket; reject if the user was forgotten meanwhile. */
  async #guarded<T>(userId: string, load: (ticket: LoadTicket) => Promise<T>): Promise<T> {
    const entry = this.#generations.get(userId) ?? { generation: 0, holders: 0 };
    this.#generations.set(userId, { ...entry, holders: entry.holders + 1 });
    const ticket: LoadTicket = { userId, generation: entry.generation };
    try {
      const result = await load(ticket);
      // Keys from the cache or a load started after the forget are valid for later callers,
      // so they are not zeroed here; this caller asked before the forget and gets nothing.
      if (!this.#isCurrent(ticket)) throw new KeysForgottenError();
      return result;
    } finally {
      this.#release(userId);
    }
  }

  #isCurrent(ticket: LoadTicket): boolean {
    return this.#generations.get(ticket.userId)?.generation === ticket.generation;
  }

  #bumpGeneration(userId: string): void {
    const entry = this.#generations.get(userId);
    if (entry) this.#generations.set(userId, { ...entry, generation: entry.generation + 1 });
  }

  #release(userId: string): void {
    // #guarded holds the entry, so it exists until the last holder releases it.
    const entry = this.#generations.get(userId) as LoadGeneration;
    if (entry.holders === 1) this.#generations.delete(userId);
    else this.#generations.set(userId, { ...entry, holders: entry.holders - 1 });
  }

  async #loadOrCreateRecord(userId: string): Promise<UserKeyRecord> {
    const existing = await this.#store.get(userId);
    if (existing !== null) return existing;
    const context = dekEncryptionContext(userId);
    const { plaintext, wrapped } = await this.#kms.generateDataKey(context);
    // Never seal with this plaintext directly: whichever writer wins the conditional put,
    // every caller unwraps the stored blob, so all of them derive from the same DEK.
    plaintext.fill(0);
    // False when another writer, or a deletion's tombstone, got there first. Either way the
    // re-read returns that item, and #versionKeys refuses a tombstone.
    await this.#store.createIfAbsent(userId, wrapped);
    const record = await this.#store.get(userId);
    if (record === null) throw new KeyNotFoundError(null);
    return record;
  }

  /**
   * Unwrap one version, sharing the KMS call with any concurrent caller. `ticket` was taken
   * when the public call began, so a forget during the store read counts too: a stale caller
   * never starts or joins an unwrap, so every unwrap in flight began under a current ticket.
   */
  #versionKeys(record: UserKeyRecord, version: number, ticket: LoadTicket): Promise<KeySet> {
    if (record.status === "deleted") {
      this.forget(record.userId);
      return Promise.reject(new KeyShreddedError());
    }
    if (!this.#isCurrent(ticket)) return Promise.reject(new KeysForgottenError());
    const key = cacheKey(record.userId, version);
    const cached = this.#keys.get(key);
    if (cached) return Promise.resolve(cached);
    const inFlight = this.#pending.get(key);
    if (inFlight) return inFlight;
    const load: Promise<KeySet> = this.#unwrap(record, version, ticket).finally(() => {
      // A forget may have dropped this load and a fresh one taken its slot; leave that one.
      if (this.#pending.get(key) === load) this.#pending.delete(key);
    });
    this.#pending.set(key, load);
    return load;
  }

  async #unwrap(record: UserKeyRecord, version: number, ticket: LoadTicket): Promise<KeySet> {
    const wrapped = record.wrappedDeks.get(version);
    if (wrapped === undefined) throw new KeyNotFoundError(version);
    const dek = await this.#kms.decrypt(wrapped, dekEncryptionContext(record.userId));
    let keys: KeySet;
    try {
      keys = KeySet.fromDek(dek, record.userId, version);
    } finally {
      dek.fill(0);
    }
    // Forgotten while KMS answered (a shred, say): zero the keys and reject every caller
    // sharing this load, rather than hand a deleted user's live keys to anyone.
    if (!this.#isCurrent(ticket)) {
      keys.destroy();
      throw new KeysForgottenError();
    }
    this.#keys.set(cacheKey(record.userId, version), keys);
    return keys;
  }
}
