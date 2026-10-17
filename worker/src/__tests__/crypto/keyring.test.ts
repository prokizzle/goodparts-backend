import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CryptoInputError,
  KeyNotFoundError,
  KeySetDestroyedError,
  KeyShreddedError,
  KeysForgottenError,
} from "../../crypto/errors.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { DEFAULT_KEY_CACHE_ENTRIES, DEFAULT_KEY_CACHE_TTL_MS, Keyring } from "../../crypto/keyring.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { LruCache } from "../../crypto/lru-cache.ts";
import { dekEncryptionContext } from "../../crypto/ports.ts";
import { FakeKeyStore, FakeKms, USER_A, USER_B } from "./fakes.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const CTX = { table: "entries", column: "transcript" };

function setup(options: { maxEntries?: number; ttlMs?: number } = {}) {
  let now = 0;
  const kms = new FakeKms();
  const store = new FakeKeyStore();
  const keyring = new Keyring({ kms, store, now: () => now, ...options });
  return {
    kms,
    store,
    keyring,
    advance(ms: number) {
      now += ms;
    },
  };
}

/** Hold every KMS decrypt open until the returned release runs. */
function holdKms(kms: FakeKms): () => void {
  let release!: () => void;
  kms.gate = new Promise((resolve) => {
    release = resolve;
  });
  return () => {
    kms.gate = null;
    release();
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Give USER_A two versions, current = 2, wrapped by the fake KMS. */
function twoVersions(kms: FakeKms, store: FakeKeyStore, userId = USER_A): void {
  const ctx = dekEncryptionContext(userId);
  store.put({
    userId,
    status: "active",
    currentVersion: 2,
    wrappedDeks: new Map([
      [1, kms.wrap(new Uint8Array(32).fill(1), ctx)],
      [2, kms.wrap(new Uint8Array(32).fill(2), ctx)],
    ]),
  });
}

describe("Keyring defaults", () => {
  it("matches decision 031: 500 entries, 10 minutes", () => {
    expect(DEFAULT_KEY_CACHE_ENTRIES).toBe(500);
    expect(DEFAULT_KEY_CACHE_TTL_MS).toBe(600_000);
    // Constructs with real clock and default sizes.
    expect(new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() }).cachedKeySets).toBe(0);
  });
});

describe("Keyring.currentKeys", () => {
  it("creates a version-1 DEK on first use, wrapped with the user's encryption context", async () => {
    const { kms, store, keyring } = setup();
    const keys = await keyring.currentKeys(USER_A);
    expect(keys.version).toBe(1);
    expect(keys.userId).toBe(USER_A);
    expect(kms.generateCalls).toBe(1);
    const record = store.records.get(USER_A);
    expect(record?.currentVersion).toBe(1);
    // The stored blob unwraps only under USER_A's context.
    await expect(kms.decrypt(record?.wrappedDeks.get(1) as Uint8Array, dekEncryptionContext(USER_B))).rejects.toThrow();
  });

  it("zeroes the generated plaintext and every unwrapped DEK", async () => {
    const { kms, keyring } = setup();
    await keyring.currentKeys(USER_A);
    expect(kms.issuedPlaintexts.length).toBe(1);
    expect(kms.unwrappedDeks.length).toBe(1);
    for (const buf of [...kms.issuedPlaintexts, ...kms.unwrappedDeks]) {
      expect(buf.every((b) => b === 0)).toBe(true);
    }
  });

  it("serves later calls from the cache with no KMS or store traffic", async () => {
    const { kms, store, keyring } = setup();
    const first = await keyring.currentKeys(USER_A);
    const getsAfterFirst = store.getCalls;
    const second = await keyring.currentKeys(USER_A);
    expect(second).toBe(first);
    expect(kms.decryptCalls).toBe(1);
    expect(store.getCalls).toBe(getsAfterFirst);
  });

  it("uses the record's current version", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    expect((await keyring.currentKeys(USER_A)).version).toBe(2);
    expect(kms.generateCalls).toBe(0);
  });

  it("converges on the stored DEK when another writer creates the record first", async () => {
    const { kms, store, keyring } = setup();
    const winner = new Uint8Array(32).fill(7);
    store.beforeCreate = () => {
      store.beforeCreate = null;
      store.put({
        userId: USER_A,
        status: "active",
        currentVersion: 1,
        wrappedDeks: new Map([[1, kms.wrap(winner, dekEncryptionContext(USER_A))]]),
      });
    };
    const keys = await keyring.currentKeys(USER_A);
    // Sealed under the winner's DEK: a keyring holding only the stored record opens it.
    const field = sealText(keys, CTX, "x");
    const fresh = new Keyring({ kms, store });
    expect(openText(await fresh.keysFor(USER_A, 1), CTX, field)).toBe("x");
  });

  it("fails clearly if the store loses the record it just created", async () => {
    const { store, keyring } = setup();
    store.forgetOnCreate = true;
    await expect(keyring.currentKeys(USER_A)).rejects.toBeInstanceOf(KeyNotFoundError);
  });

  it("re-reads after the cached key set expires", async () => {
    const { kms, keyring, advance } = setup();
    await keyring.currentKeys(USER_A);
    advance(DEFAULT_KEY_CACHE_TTL_MS);
    await keyring.currentKeys(USER_A);
    expect(kms.decryptCalls).toBe(2);
  });

  it("re-reads when another user's keys evicted this user's", async () => {
    const { kms, keyring } = setup({ maxEntries: 1 });
    await keyring.currentKeys(USER_A);
    await keyring.currentKeys(USER_B); // evicts USER_A's key set and version
    await keyring.currentKeys(USER_A);
    expect(kms.decryptCalls).toBe(3);
  });

  it("re-unwraps when the key set was evicted but the current version is still cached", async () => {
    const { kms, store, keyring } = setup({ maxEntries: 1 });
    twoVersions(kms, store);
    const first = await keyring.currentKeys(USER_A); // keys {A:2}, version {A→2}
    await keyring.keysFor(USER_A, 1); // keys {A:1}; version cache untouched
    const again = await keyring.currentKeys(USER_A);
    expect(first.destroyed).toBe(true);
    expect(again.version).toBe(2);
    expect(kms.decryptCalls).toBe(3);
  });

  it("refuses an invalid user id before any I/O", async () => {
    const { store, keyring } = setup();
    await expect(keyring.currentKeys("nope")).rejects.toBeInstanceOf(CryptoInputError);
    expect(store.getCalls).toBe(0);
  });
});

describe("Keyring.keysFor / keysForField", () => {
  it("opens values sealed under an older version", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    const v1 = await keyring.keysFor(USER_A, 1);
    const field = sealText(v1, CTX, "old value");
    const current = await keyring.currentKeys(USER_A);
    expect(current.version).toBe(2);
    expect(openText(await keyring.keysForField(USER_A, field), CTX, field)).toBe("old value");
  });

  it("caches per (user, version)", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    await keyring.keysFor(USER_A, 1);
    await keyring.keysFor(USER_A, 1);
    await keyring.keysFor(USER_A, 2);
    expect(kms.decryptCalls).toBe(2);
    expect(keyring.cachedKeySets).toBe(2);
  });

  it("shares one KMS call between concurrent misses", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    let release!: () => void;
    kms.gate = new Promise((resolve) => {
      release = resolve;
    });
    const loads = [keyring.keysFor(USER_A, 2), keyring.keysFor(USER_A, 2), keyring.currentKeys(USER_A)];
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [a, b, c] = await Promise.all(loads);
    expect(kms.decryptCalls).toBe(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it("returns keys another call cached while this one was reading the store", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    let release!: () => void;
    store.gate = new Promise((resolve) => {
      release = resolve;
    });
    const slow = keyring.keysFor(USER_A, 2);
    store.gate = null;
    const fast = await keyring.keysFor(USER_A, 2);
    release();
    expect(await slow).toBe(fast);
    expect(kms.decryptCalls).toBe(1);
  });

  it("throws KeyNotFoundError for an unknown user or a missing version", async () => {
    const { kms, store, keyring } = setup();
    await expect(keyring.keysFor(USER_A, 1)).rejects.toBeInstanceOf(KeyNotFoundError);
    twoVersions(kms, store);
    const error = await keyring.keysFor(USER_A, 3).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeyNotFoundError);
    expect((error as KeyNotFoundError).keyVersion).toBe(3);
    expect((error as Error).message).toBe("crypto: no key version 3 for user");
    expect(new KeyNotFoundError(null).message).toBe("crypto: no key for user");
  });

  it("refuses invalid versions and malformed fields before any I/O", async () => {
    const { store, keyring } = setup();
    await expect(keyring.keysFor(USER_A, 0)).rejects.toBeInstanceOf(CryptoInputError);
    await expect(keyring.keysForField(USER_A, new Uint8Array(3))).rejects.toThrow("truncated");
    expect(store.getCalls).toBe(0);
  });

  it("refuses to unwrap for another user's context (wrong-user wrap)", async () => {
    const { kms, store, keyring } = setup();
    // USER_B's record holds a blob wrapped for USER_A: KMS must refuse the context.
    store.put({
      userId: USER_B,
      status: "active",
      currentVersion: 1,
      wrappedDeks: new Map([[1, kms.wrap(new Uint8Array(32), dekEncryptionContext(USER_A))]]),
    });
    await expect(keyring.keysFor(USER_B, 1)).rejects.toThrow();
    expect(keyring.cachedKeySets).toBe(0);
  });
});

describe("crypto-shredding", () => {
  it("refuses to unwrap a deleted user's key and drops anything cached", async () => {
    const { kms, store, keyring } = setup();
    const keys = await keyring.currentKeys(USER_A);
    const record = store.records.get(USER_A);
    store.put({ ...(record as NonNullable<typeof record>), status: "deleted" });
    // Cached keys still answer until forgotten; the deletion flow calls forget.
    keyring.forget(USER_A);
    expect(keys.destroyed).toBe(true);
    expect(() => sealText(keys, CTX, "x")).toThrow(KeySetDestroyedError);
    await expect(keyring.currentKeys(USER_A)).rejects.toBeInstanceOf(KeyShreddedError);
    await expect(keyring.keysFor(USER_A, 1)).rejects.toBeInstanceOf(KeyShreddedError);
    expect(kms.decryptCalls).toBe(1);
  });

  it("shred tombstones the record, zeroes cached keys, and never re-creates a DEK", async () => {
    const { kms, store, keyring } = setup();
    const keys = await keyring.currentKeys(USER_A);
    await keyring.shred(USER_A);
    expect(store.markDeletedCalls).toBe(1);
    expect(keys.destroyed).toBe(true);
    const tombstone = store.records.get(USER_A);
    expect(tombstone?.status).toBe("deleted");
    expect(tombstone?.wrappedDeks.size).toBe(0);
    // A late pipeline, backfill or claim job for the deleted user: refused, nothing minted.
    await expect(keyring.currentKeys(USER_A)).rejects.toBeInstanceOf(KeyShreddedError);
    await expect(keyring.keysFor(USER_A, 1)).rejects.toBeInstanceOf(KeyShreddedError);
    expect(kms.generateCalls).toBe(1);
    expect(store.records.get(USER_A)?.status).toBe("deleted");
  });

  it("a user deleted before ever getting a key (store returned null) never gets one", async () => {
    const { kms, store, keyring } = setup();
    expect(await store.get(USER_A)).toBeNull();
    await keyring.shred(USER_A);
    // The store no longer answers null for the deleted id, so the keyring cannot mistake
    // the user for a new one.
    expect(await store.get(USER_A)).not.toBeNull();
    await expect(keyring.currentKeys(USER_A)).rejects.toBeInstanceOf(KeyShreddedError);
    expect(kms.generateCalls).toBe(0);
    expect(keyring.cachedKeySets).toBe(0);
  });

  it("a deletion landing between the null read and the create wins: the create is refused", async () => {
    const { kms, store, keyring } = setup();
    store.beforeCreate = () => {
      store.records.set(USER_A, { userId: USER_A, status: "deleted", currentVersion: 0, wrappedDeks: new Map() });
    };
    await expect(keyring.currentKeys(USER_A)).rejects.toBeInstanceOf(KeyShreddedError);
    // The DEK generated for the lost create was zeroed and never stored.
    expect(kms.generateCalls).toBe(1);
    expect(kms.issuedPlaintexts[0]?.every((b) => b === 0)).toBe(true);
    expect(store.records.get(USER_A)?.status).toBe("deleted");
    expect(kms.decryptCalls).toBe(0);
  });

  it("shred validates the user id before any I/O", async () => {
    const { store, keyring } = setup();
    await expect(keyring.shred("not-a-uuid")).rejects.toBeInstanceOf(CryptoInputError);
    expect(store.markDeletedCalls).toBe(0);
  });

  it("a load in flight when the user is forgotten rejects, zeroes what it unwrapped, caches nothing", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    const destroy = vi.spyOn(KeySet.prototype, "destroy");
    const release = holdKms(kms);
    const load = keyring.currentKeys(USER_A);
    await tick();
    keyring.forget(USER_A);
    release();
    await expect(load).rejects.toBeInstanceOf(KeysForgottenError);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect((destroy.mock.instances as KeySet[])[0]?.destroyed).toBe(true);
    expect(keyring.cachedKeySets).toBe(0);
  });

  it("an unwrap in flight across shred() never resolves with a live key set", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    const destroy = vi.spyOn(KeySet.prototype, "destroy");
    const release = holdKms(kms);
    const load = keyring.keysFor(USER_A, 1);
    await tick();
    const shredding = keyring.shred(USER_A);
    release();
    await shredding;
    await expect(load).rejects.toBeInstanceOf(KeysForgottenError);
    expect((destroy.mock.instances as KeySet[]).every((keys) => keys.destroyed)).toBe(true);
    expect(destroy).toHaveBeenCalled();
    expect(keyring.cachedKeySets).toBe(0);
    await expect(keyring.keysFor(USER_A, 1)).rejects.toBeInstanceOf(KeyShreddedError);
  });

  it("a forget during the store read rejects the load before any KMS call", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    let release!: () => void;
    store.gate = new Promise((resolve) => {
      release = resolve;
    });
    const load = keyring.keysFor(USER_A, 2);
    keyring.forget(USER_A);
    store.gate = null;
    release();
    await expect(load).rejects.toBeInstanceOf(KeysForgottenError);
    expect(kms.decryptCalls).toBe(0);
    expect(keyring.cachedKeySets).toBe(0);
  });

  it("currentKeys forgotten during the record read rejects and caches no version", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    let release!: () => void;
    store.gate = new Promise((resolve) => {
      release = resolve;
    });
    const load = keyring.currentKeys(USER_A);
    keyring.forget(USER_A);
    store.gate = null;
    release();
    await expect(load).rejects.toBeInstanceOf(KeysForgottenError);
    expect(kms.decryptCalls).toBe(0);
    const reads = store.getCalls;
    await keyring.currentKeys(USER_A);
    expect(store.getCalls).toBe(reads + 1);
  });

  it("a forget between the unwrap finishing and the hand-off still rejects the caller", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    const set = LruCache.prototype.set;
    vi.spyOn(LruCache.prototype, "set").mockImplementation(function (this: LruCache<string, unknown>, key, value) {
      set.call(this, key, value);
      if (value instanceof KeySet) queueMicrotask(() => keyring.forget(USER_A));
    });
    const load = keyring.keysFor(USER_A, 2);
    await expect(load).rejects.toBeInstanceOf(KeysForgottenError);
    expect(keyring.cachedKeySets).toBe(0);
  });

  it("every concurrent loader sharing the in-flight unwrap rejects", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    const release = holdKms(kms);
    const loads = [keyring.keysFor(USER_A, 2), keyring.keysFor(USER_A, 2), keyring.currentKeys(USER_A)];
    await tick();
    expect(kms.decryptCalls).toBe(1);
    keyring.forget(USER_A);
    release();
    const results = await Promise.allSettled(loads);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(KeysForgottenError);
    }
    expect(keyring.cachedKeySets).toBe(0);
  });

  it("a load started after the forget does not join the doomed one and succeeds", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    const release = holdKms(kms);
    const doomed = keyring.keysFor(USER_A, 2);
    await tick();
    keyring.forget(USER_A);
    const fresh = keyring.keysFor(USER_A, 2);
    await tick();
    release();
    await expect(doomed).rejects.toBeInstanceOf(KeysForgottenError);
    const keys = await fresh;
    expect(keys.destroyed).toBe(false);
    expect(kms.decryptCalls).toBe(2);
    expect(keyring.cachedKeySets).toBe(1);
  });

  it("forgetting one user leaves another user's in-flight load alone", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store, USER_A);
    twoVersions(kms, store, USER_B);
    const release = holdKms(kms);
    const a = keyring.currentKeys(USER_A);
    const b = keyring.currentKeys(USER_B);
    await tick();
    keyring.forget(USER_A);
    release();
    await expect(a).rejects.toBeInstanceOf(KeysForgottenError);
    const keysB = await b;
    expect(keysB.destroyed).toBe(false);
    expect(keyring.cachedKeySets).toBe(1);
    expect(await keyring.currentKeys(USER_B)).toBe(keysB);
  });

  it("a user with nothing in flight can be forgotten and loaded again", async () => {
    const { kms, store, keyring } = setup();
    twoVersions(kms, store);
    keyring.forget(USER_A);
    const keys = await keyring.keysFor(USER_A, 2);
    expect(keys.destroyed).toBe(false);
  });

  it("forget leaves other users cached; clear drops and zeroes everyone", async () => {
    const { keyring } = setup();
    const a = await keyring.currentKeys(USER_A);
    const b = await keyring.currentKeys(USER_B);
    keyring.forget(USER_A);
    expect(a.destroyed).toBe(true);
    expect(b.destroyed).toBe(false);
    expect(keyring.cachedKeySets).toBe(1);
    keyring.clear();
    expect(b.destroyed).toBe(true);
    expect(keyring.cachedKeySets).toBe(0);
  });

  it("a load in flight across clear() rejects and caches neither keys nor the version", async () => {
    const { kms, store, keyring } = setup();
    const release = holdKms(kms);
    const load = keyring.currentKeys(USER_A);
    await tick();
    keyring.clear();
    release();
    await expect(load).rejects.toBeInstanceOf(KeysForgottenError);
    expect(keyring.cachedKeySets).toBe(0);
    // The version lookup was not cached either, so the next call reads the store again.
    const reads = store.getCalls;
    await keyring.currentKeys(USER_A);
    expect(store.getCalls).toBeGreaterThan(reads);
    expect(keyring.cachedKeySets).toBe(1);
  });
});

describe("cache eviction zeroes keys", () => {
  it("zeroes a key set evicted by capacity and makes it unusable", async () => {
    const { keyring } = setup({ maxEntries: 1 });
    const a = await keyring.currentKeys(USER_A);
    await keyring.currentKeys(USER_B);
    expect(a.destroyed).toBe(true);
    expect(() => a.encKey).toThrow(KeySetDestroyedError);
  });

  it("zeroes a key set evicted by TTL", async () => {
    const { keyring, advance } = setup();
    const a = await keyring.currentKeys(USER_A);
    advance(DEFAULT_KEY_CACHE_TTL_MS);
    const again = await keyring.currentKeys(USER_A);
    expect(a.destroyed).toBe(true);
    expect(again).not.toBe(a);
    expect(again.destroyed).toBe(false);
  });
});

describe("liveVersions (GOO-1031)", () => {
  it("lists every version the user's record holds, newest first, and caches the answer", async () => {
    const { store, keyring } = setup();
    await keyring.currentKeys(USER_A);
    const v1 = store.records.get(USER_A)!.wrappedDeks.get(1)!;
    store.put({ userId: USER_A, status: "active", currentVersion: 2, wrappedDeks: new Map([[1, v1], [2, v1]]) });
    keyring.forget(USER_A);
    const reads = store.getCalls;
    expect(await keyring.liveVersions(USER_A)).toEqual([2, 1]);
    expect(await keyring.liveVersions(USER_A)).toEqual([2, 1]);
    expect(store.getCalls).toBe(reads + 1);
  });

  it("is empty for a user with no key yet, and creates none", async () => {
    const { store, keyring } = setup();
    expect(await keyring.liveVersions(USER_B)).toEqual([]);
    expect(store.records.has(USER_B)).toBe(false);
  });

  it("refuses a shredded user", async () => {
    const { keyring } = setup();
    await keyring.currentKeys(USER_A);
    await keyring.shred(USER_A);
    await expect(keyring.liveVersions(USER_A)).rejects.toBeInstanceOf(KeyShreddedError);
  });

  it("forget drops the cached list", async () => {
    const { store, keyring } = setup();
    await keyring.currentKeys(USER_A);
    await keyring.liveVersions(USER_A);
    const reads = store.getCalls;
    keyring.forget(USER_A);
    await keyring.liveVersions(USER_A);
    expect(store.getCalls).toBe(reads + 1);
  });

  /** Hold the next store read until the returned release runs. */
  function holdStore(store: FakeKeyStore): () => void {
    let release!: () => void;
    store.gate = new Promise((resolve) => {
      release = resolve;
    });
    return () => {
      store.gate = null;
      release();
    };
  }

  it("a forget during the store read rejects, and the late answer is not cached", async () => {
    const { store, keyring } = setup();
    await keyring.currentKeys(USER_A);
    keyring.forget(USER_A);
    const release = holdStore(store);
    const read = keyring.liveVersions(USER_A);
    keyring.forget(USER_A);
    release();
    await expect(read).rejects.toBeInstanceOf(KeysForgottenError);
    const reads = store.getCalls;
    expect(await keyring.liveVersions(USER_A)).toEqual([1]);
    expect(store.getCalls).toBe(reads + 1);
  });

  it("a shred during the store read never leaves the shredded user's versions behind", async () => {
    const { store, keyring } = setup();
    await keyring.currentKeys(USER_A);
    keyring.forget(USER_A);
    // The store answers with the record as it was before the tombstone, but late.
    let release!: () => void;
    const late = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = store.records.get(USER_A)!;
    vi.spyOn(store, "get").mockImplementationOnce(async () => {
      await late;
      return before;
    });
    const read = keyring.liveVersions(USER_A);
    await keyring.shred(USER_A);
    release();
    await expect(read).rejects.toBeInstanceOf(KeysForgottenError);
    await expect(keyring.liveVersions(USER_A)).rejects.toBeInstanceOf(KeyShreddedError);
  });

  it("a clear during the store read rejects, and the late answer is not cached", async () => {
    const { store, keyring } = setup();
    await keyring.currentKeys(USER_A);
    keyring.clear();
    const release = holdStore(store);
    const read = keyring.liveVersions(USER_A);
    keyring.clear();
    release();
    await expect(read).rejects.toBeInstanceOf(KeysForgottenError);
    const reads = store.getCalls;
    await keyring.liveVersions(USER_A);
    expect(store.getCalls).toBe(reads + 1);
  });
});
