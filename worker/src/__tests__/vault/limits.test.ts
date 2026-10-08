import { describe, expect, it } from "vitest";
import { createVaultLimiters, parseLimit, TokenBucketLimiter, VAULT_LIMITS } from "../../vault/limits.ts";
import { VaultHttpError } from "../../vault/errors.ts";

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("TokenBucketLimiter", () => {
  it("allows a burst up to capacity, then refuses with a Retry-After", () => {
    const c = clock();
    const limiter = new TokenBucketLimiter({ capacity: 3, refillPerMinute: 60, maxKeys: 10, now: c.now });
    expect([1, 2, 3].map(() => limiter.take("k").ok)).toEqual([true, true, true]);
    const refused = limiter.take("k");
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 1 });
  });

  it("refills over time, never above capacity", () => {
    const c = clock();
    const limiter = new TokenBucketLimiter({ capacity: 2, refillPerMinute: 60, maxKeys: 10, now: c.now });
    limiter.take("k");
    limiter.take("k");
    expect(limiter.take("k").ok).toBe(false);
    c.advance(1000);
    expect(limiter.take("k").ok).toBe(true);
    expect(limiter.take("k").ok).toBe(false);
    c.advance(60 * 60 * 1000);
    expect([1, 2, 3].map(() => limiter.take("k").ok)).toEqual([true, true, false]);
  });

  it("keeps keys apart", () => {
    const c = clock();
    const limiter = new TokenBucketLimiter({ capacity: 1, refillPerMinute: 1, maxKeys: 10, now: c.now });
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(false);
    expect(limiter.take("b").ok).toBe(true);
  });

  it("rounds Retry-After up to whole seconds and at least 1", () => {
    const c = clock();
    const limiter = new TokenBucketLimiter({ capacity: 2, refillPerHour: 2, maxKeys: 10, now: c.now });
    limiter.take("k");
    limiter.take("k");
    expect(limiter.take("k")).toEqual({ ok: false, retryAfterSeconds: 1800 });
    c.advance(1_799_500);
    expect(limiter.take("k")).toEqual({ ok: false, retryAfterSeconds: 1 });
  });

  it("does not spend a token on a refused request", () => {
    const c = clock();
    const limiter = new TokenBucketLimiter({ capacity: 1, refillPerMinute: 60, maxKeys: 10, now: c.now });
    limiter.take("k");
    for (let i = 0; i < 5; i++) limiter.take("k");
    c.advance(1000);
    expect(limiter.take("k").ok).toBe(true);
  });

  it("bounds memory: tracks at most maxKeys, evicting the least recently used", () => {
    const c = clock();
    const limiter = new TokenBucketLimiter({ capacity: 1, refillPerMinute: 1, maxKeys: 3, now: c.now });
    for (const key of ["a", "b", "c"]) limiter.take(key);
    limiter.take("a"); // a is now the most recent
    limiter.take("d"); // evicts b
    expect(limiter.size).toBe(3);
    expect(limiter.take("a").ok).toBe(false); // still tracked, still empty
    expect(limiter.take("b").ok).toBe(true); // evicted, so starts full
    for (let i = 0; i < 1000; i++) limiter.take(`k${i}`);
    expect(limiter.size).toBe(3);
  });

  it("sweeps buckets that have refilled to capacity", () => {
    const c = clock();
    const limiter = new TokenBucketLimiter({ capacity: 2, refillPerMinute: 60, maxKeys: 100, now: c.now });
    for (const key of ["a", "b", "c"]) limiter.take(key);
    expect(limiter.size).toBe(3);
    c.advance(5000);
    limiter.sweep();
    expect(limiter.size).toBe(0);
  });

  it("refuses a nonsensical configuration", () => {
    expect(() => new TokenBucketLimiter({ capacity: 0, refillPerMinute: 1, maxKeys: 1 })).toThrow();
    expect(() => new TokenBucketLimiter({ capacity: 1, refillPerMinute: 0, maxKeys: 1 })).toThrow();
    expect(() => new TokenBucketLimiter({ capacity: 1, refillPerMinute: 1, maxKeys: 0 })).toThrow();
    expect(() => new TokenBucketLimiter({ capacity: 1, maxKeys: 1 } as never)).toThrow();
  });
});

describe("VAULT_LIMITS", () => {
  it("pins the constants the contract names", () => {
    expect(VAULT_LIMITS.perSub).toEqual({ capacity: 30, refillPerMinute: 60 });
    expect(VAULT_LIMITS.export).toEqual({ capacity: 2, refillPerHour: 2 });
    expect(VAULT_LIMITS.pageDefault).toBe(50);
    expect(VAULT_LIMITS.pageMax).toBe(100);
    expect(VAULT_LIMITS.maxBodyBytes).toBe(16 * 1024);
    expect(VAULT_LIMITS.perIp.capacity).toBeGreaterThanOrEqual(VAULT_LIMITS.perSub.capacity);
  });

  it("builds the three limiters with a shared clock", () => {
    const c = clock();
    const limiters = createVaultLimiters(c.now);
    for (let i = 0; i < 2; i++) expect(limiters.export.take("u").ok).toBe(true);
    expect(limiters.export.take("u").ok).toBe(false);
    for (let i = 0; i < 30; i++) expect(limiters.perSub.take("u").ok).toBe(true);
    expect(limiters.perSub.take("u").ok).toBe(false);
    expect(limiters.perIp.take("1.2.3.4").ok).toBe(true);
  });
});

describe("parseLimit", () => {
  it("defaults to 50", () => {
    expect(parseLimit(null)).toBe(50);
  });

  it("accepts 1..100", () => {
    expect(parseLimit("1")).toBe(1);
    expect(parseLimit("100")).toBe(100);
    expect(parseLimit("37")).toBe(37);
  });

  it.each(["0", "101", "-1", "1.5", "1e2", "abc", "", " 5", "05", "0x10", "9999999999999999999"])(
    "refuses %j with 400 invalid_request",
    (raw) => {
      let caught: unknown;
      try {
        parseLimit(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(VaultHttpError);
      expect((caught as VaultHttpError).status).toBe(400);
      expect((caught as VaultHttpError).code).toBe("invalid_request");
    },
  );
});
