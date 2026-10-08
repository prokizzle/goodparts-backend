import { describe, expect, it } from "vitest";
import { LruCache } from "../../crypto/lru-cache.ts";

function makeCache(maxEntries = 3, ttlMs = 1000) {
  let now = 0;
  const evicted: string[] = [];
  const cache = new LruCache<string, string>({
    maxEntries,
    ttlMs,
    now: () => now,
    onEvict: (value) => evicted.push(value),
  });
  return {
    cache,
    evicted,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("LruCache", () => {
  it("evicts the least recently used entry on overflow", () => {
    const { cache, evicted } = makeCache(2);
    cache.set("a", "A");
    cache.set("b", "B");
    expect(cache.get("a")).toBe("A"); // a is now most recent
    cache.set("c", "C");
    expect(evicted).toEqual(["B"]);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("A");
    expect(cache.get("c")).toBe("C");
    expect(cache.size).toBe(2);
  });

  it("expires entries after the TTL and evicts them on read", () => {
    const { cache, evicted, advance } = makeCache();
    cache.set("a", "A");
    advance(999);
    expect(cache.get("a")).toBe("A");
    advance(1);
    expect(cache.get("a")).toBeUndefined();
    expect(evicted).toEqual(["A"]);
    expect(cache.size).toBe(0);
  });

  it("does not extend the TTL on read", () => {
    const { cache, advance } = makeCache();
    cache.set("a", "A");
    advance(600);
    cache.get("a");
    advance(400);
    expect(cache.get("a")).toBeUndefined();
  });

  it("evicts the old value when a key is replaced, but not when the same value is re-set", () => {
    const { cache, evicted } = makeCache();
    cache.set("a", "A1");
    cache.set("a", "A2");
    expect(evicted).toEqual(["A1"]);
    cache.set("a", "A2");
    expect(evicted).toEqual(["A1"]);
    expect(cache.get("a")).toBe("A2");
  });

  it("deletes one key, by predicate, and all keys, evicting each", () => {
    const { cache, evicted } = makeCache(5);
    cache.set("u1:1", "x");
    cache.set("u1:2", "y");
    cache.set("u2:1", "z");
    expect(cache.delete("missing")).toBe(false);
    cache.deleteWhere((k) => k.startsWith("u1:"));
    expect(evicted).toEqual(["x", "y"]);
    expect(cache.delete("u2:1")).toBe(true);
    cache.set("w", "W");
    cache.clear();
    expect(evicted).toEqual(["x", "y", "z", "W"]);
    expect(cache.size).toBe(0);
  });

  it("prunes only expired entries", () => {
    const { cache, evicted, advance } = makeCache();
    cache.set("old", "O");
    advance(500);
    cache.set("new", "N");
    advance(500);
    cache.prune();
    expect(evicted).toEqual(["O"]);
    expect(cache.get("new")).toBe("N");
  });

  it("works without onEvict and with the real clock", () => {
    const cache = new LruCache<string, number>({ maxEntries: 1, ttlMs: 60_000 });
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(2);
  });

  it("rejects nonsense sizes and TTLs", () => {
    expect(() => new LruCache({ maxEntries: 0, ttlMs: 1 })).toThrow(RangeError);
    expect(() => new LruCache({ maxEntries: 1.5, ttlMs: 1 })).toThrow(RangeError);
    expect(() => new LruCache({ maxEntries: 1, ttlMs: 0 })).toThrow(RangeError);
    expect(() => new LruCache({ maxEntries: 1, ttlMs: Number.NaN })).toThrow(RangeError);
  });
});
