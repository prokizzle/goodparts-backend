/**
 * Small LRU with a per-entry TTL, for unwrapped key material (decision 031: 500 entries,
 * 10 minutes).
 *
 * `onEvict` runs whenever an entry leaves the cache for any reason (capacity, expiry,
 * delete, clear, or being replaced under the same key), which is where the keyring zeroes
 * the buffers. A Map keeps insertion order, so the first key is always the least recently
 * used once `get` re-inserts on every hit.
 */

export interface LruCacheOptions<V> {
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly now?: () => number;
  readonly onEvict?: (value: V) => void;
}

interface Slot<V> {
  readonly value: V;
  readonly expiresAt: number;
}

export class LruCache<K, V> {
  readonly #slots = new Map<K, Slot<V>>();
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #onEvict: (value: V) => void;

  constructor(options: LruCacheOptions<V>) {
    if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new RangeError("LruCache maxEntries must be a positive integer");
    }
    if (!(options.ttlMs > 0)) {
      throw new RangeError("LruCache ttlMs must be positive");
    }
    this.#maxEntries = options.maxEntries;
    this.#ttlMs = options.ttlMs;
    this.#now = options.now ?? Date.now;
    this.#onEvict = options.onEvict ?? (() => {});
  }

  get size(): number {
    return this.#slots.size;
  }

  /** The live value for `key`, refreshing its recency; undefined if absent or expired. */
  get(key: K): V | undefined {
    const slot = this.#slots.get(key);
    if (slot === undefined) return undefined;
    this.#slots.delete(key);
    if (slot.expiresAt <= this.#now()) {
      this.#onEvict(slot.value);
      return undefined;
    }
    this.#slots.set(key, slot);
    return slot.value;
  }

  /** Insert or replace. Replacing evicts the old value; overflow evicts the oldest. */
  set(key: K, value: V): void {
    const existing = this.#slots.get(key);
    if (existing !== undefined) {
      this.#slots.delete(key);
      if (existing.value !== value) this.#onEvict(existing.value);
    }
    this.#slots.set(key, { value, expiresAt: this.#now() + this.#ttlMs });
    while (this.#slots.size > this.#maxEntries) {
      const [oldestKey, oldest] = this.#slots.entries().next().value as [K, Slot<V>];
      this.#slots.delete(oldestKey);
      this.#onEvict(oldest.value);
    }
  }

  /** Remove one key; true if it was present. */
  delete(key: K): boolean {
    const slot = this.#slots.get(key);
    if (slot === undefined) return false;
    this.#slots.delete(key);
    this.#onEvict(slot.value);
    return true;
  }

  /** Remove every key the predicate selects. */
  deleteWhere(predicate: (key: K) => boolean): void {
    for (const key of [...this.#slots.keys()]) {
      if (predicate(key)) this.delete(key);
    }
  }

  /** Drop expired entries now rather than on their next `get`. */
  prune(): void {
    const now = this.#now();
    for (const [key, slot] of [...this.#slots]) {
      if (slot.expiresAt <= now) this.delete(key);
    }
  }

  clear(): void {
    for (const key of [...this.#slots.keys()]) this.delete(key);
  }
}
