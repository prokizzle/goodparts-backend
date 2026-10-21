import { describe, expect, it } from "vitest";
import { BodyBudget, type BodyClass, bodyRateDeadlineMs, createVaultLimiters, parseLimit, TokenBucketLimiter, VAULT_LIMITS } from "../../vault/limits.ts";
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
    // GOO-1034 PR1: reviewed before the app's reads move to the vault (decision 031, step-13 notes).
    expect(VAULT_LIMITS.perSub).toEqual({ capacity: 60, refillPerMinute: 120 });
    expect(VAULT_LIMITS.perIp).toEqual({ capacity: 180, refillPerMinute: 360 });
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
    for (let i = 0; i < 60; i++) expect(limiters.perSub.take("u").ok).toBe(true);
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

describe("BodyBudget", () => {
  const options = { totalBytes: 100, importBytes: 60, perSubBytes: 50 };

  it("caps what one sub holds, so one or two tokens cannot fill the pool", () => {
    const budget = new BodyBudget(options);
    const a = budget.tryReserve("s1", 40, false);
    expect(a.ok).toBe(true);
    expect(budget.tryReserve("s1", 11, false)).toEqual({ ok: false, refusal: "sub" });
    expect(budget.tryReserve("s2", 50, false).ok).toBe(true);
    expect(budget.heldBy("s1")).toBe(40);
  });

  it("refuses past the pool, and keeps imports to their share so writes always have room", () => {
    const budget = new BodyBudget(options);
    expect(budget.tryReserve("s1", 50, true).ok).toBe(true);
    expect(budget.tryReserve("s2", 11, true)).toEqual({ ok: false, refusal: "pool" });
    expect(budget.tryReserve("s2", 40, false).ok).toBe(true);
    expect(budget.tryReserve("s3", 11, false)).toEqual({ ok: false, refusal: "pool" });
  });

  it("releases once per reservation, and forgets a sub holding nothing", () => {
    const budget = new BodyBudget(options);
    const a = budget.tryReserve("s1", 30, true);
    const b = budget.tryReserve("s1", 10, false);
    if (!a.ok || !b.ok) throw new Error("expected reservations");
    a.release();
    a.release();
    expect(budget.reserved).toBe(10);
    expect(budget.heldBy("s1")).toBe(10);
    b.release();
    expect(budget.reserved).toBe(0);
    expect(budget.heldBy("s1")).toBe(0);
    expect(budget.tryReserve("s9", 50, true).ok).toBe(true);
  });

  it("has named defaults: 32 MB pool, 24 MB for imports, 5 MB per sub, 10 s idle", () => {
    expect(VAULT_LIMITS.bodyBudgetBytes).toBe(32 * 1024 * 1024);
    expect(VAULT_LIMITS.importBudgetBytes).toBe(24 * 1024 * 1024);
    expect(VAULT_LIMITS.perSubBodyBytes).toBe(5 * 1024 * 1024);
    expect(VAULT_LIMITS.bodyIdleTimeoutMs).toBe(10_000);
    expect(VAULT_LIMITS.perSubBodyBytes).toBeGreaterThanOrEqual(VAULT_LIMITS.maxImportBodyBytes);
  });
});

/** A real uplink: nothing for `stallMs` after the first 1 KB (a radio waking), then `kbitPerSecond`. */
interface Uplink {
  readonly label: string;
  readonly kbitPerSecond: number;
  readonly stallMs: number;
}

/** Bytes an uplink has delivered `ms` after its first byte. */
function deliveredBy(uplink: Uplink, ms: number): number {
  const bytesPerMs = (uplink.kbitPerSecond * 1000) / 8 / 1000;
  return 1024 + Math.floor(Math.max(0, ms - uplink.stallMs) * bytesPerMs);
}

/** The first moment (100 ms steps) the body would be cut off before it finished, else null. */
function firstCutOff(uplink: Uplink, bodyBytes: number, kind: BodyClass): number | null {
  for (let ms = 0; deliveredBy(uplink, ms) < bodyBytes; ms += 100) {
    if (bodyRateDeadlineMs(deliveredBy(uplink, ms), kind) <= ms) return ms;
  }
  return null;
}

// GOO-1124: slow uplinks the app must still serve. Imports are a one-off on-boarding upload;
// writes (a transcript, a letter, a short recording) happen anywhere, 2G included.
const IMPORT_UPLINKS: readonly Uplink[] = [
  { label: "3G at 384 kbit/s", kbitPerSecond: 384, stallMs: 1_000 },
  { label: "a weak 800 kbit/s uplink with a 2 s stall", kbitPerSecond: 800, stallMs: 2_000 },
  { label: "LTE at the cell edge, 1 Mbit/s with a 3 s stall", kbitPerSecond: 1_000, stallMs: 3_000 },
];
const WRITE_UPLINKS: readonly Uplink[] = [
  { label: "EDGE at 120 kbit/s with a 2 s stall", kbitPerSecond: 120, stallMs: 2_000 },
  { label: "GPRS at 80 kbit/s", kbitPerSecond: 80, stallMs: 0 },
  ...IMPORT_UPLINKS,
];

describe("bodyRateDeadlineMs", () => {
  it("gives the first bytes a short grace, then requires the class's minimum average rate", () => {
    expect(VAULT_LIMITS.bodyRateGraceMs).toBe(5_000);
    for (const kind of ["import", "write", "read"] as const) {
      expect(bodyRateDeadlineMs(0, kind)).toBe(VAULT_LIMITS.bodyRateGraceMs);
      expect(bodyRateDeadlineMs(1, kind)).toBe(VAULT_LIMITS.bodyRateGraceMs);
    }
    expect(bodyRateDeadlineMs(10 * VAULT_LIMITS.bodyMinBytesPerSecond, "write")).toBe(10_000);
    expect(bodyRateDeadlineMs(10 * VAULT_LIMITS.bodyMinBytesPerSecond, "read")).toBe(10_000);
    expect(bodyRateDeadlineMs(10 * VAULT_LIMITS.importBodyMinBytesPerSecond, "import")).toBe(10_000);
  });

  it("holds imports to 32 KB/s and other bodies to 8 KB/s", () => {
    expect(VAULT_LIMITS.importBodyMinBytesPerSecond).toBe(32 * 1024);
    expect(VAULT_LIMITS.bodyMinBytesPerSecond).toBe(8 * 1024);
  });

  it.each(IMPORT_UPLINKS)("never cuts off a whole import on $label", (uplink) => {
    expect(firstCutOff(uplink, VAULT_LIMITS.maxImportBodyBytes, "import")).toBeNull();
  });

  it.each(WRITE_UPLINKS)("never cuts off a whole write on $label", (uplink) => {
    expect(firstCutOff(uplink, VAULT_LIMITS.maxWriteBodyBytes, "write")).toBeNull();
  });

  it("does cut off an import trickling below the floor once the grace is over", () => {
    const trickle: Uplink = { label: "2G", kbitPerSecond: 120, stallMs: 0 };
    expect(firstCutOff(trickle, VAULT_LIMITS.maxImportBodyBytes, "import")).toBe(VAULT_LIMITS.bodyRateGraceMs);
  });

  it("makes holding an import's reservation cost most of the upload it reserves", () => {
    // GOO-1124: a sender kept exactly at the floor holds its reservation until the cap. At 8 KB/s
    // that took 0.96 MB of upload per 4.5 MB held (six senders at 48 KB/s filled the import share);
    // at 32 KB/s it takes 3.9 MB, so stalling the share costs about what using it honestly would.
    const sentAtFloor = (VAULT_LIMITS.importBodyMinBytesPerSecond * VAULT_LIMITS.bodyMaxDurationMs) / 1000;
    expect(sentAtFloor / VAULT_LIMITS.maxImportBodyBytes).toBeGreaterThan(0.8);
  });
});

describe("bodyRateDeadlineMs: the absolute cap", () => {
  it("caps a front-loaded body: received bytes cannot buy minutes of drip", () => {
    expect(VAULT_LIMITS.bodyMaxDurationMs).toBe(120_000);
    // 4.4 MB sent fast would earn 550 s against the 8 KB/s floor; the cap holds it to 120 s.
    expect(bodyRateDeadlineMs(4_400_000, "write")).toBe(VAULT_LIMITS.bodyMaxDurationMs);
    expect(bodyRateDeadlineMs(VAULT_LIMITS.maxImportBodyBytes, "import")).toBe(VAULT_LIMITS.bodyMaxDurationMs);
  });

  it("still lets a whole import finish at 384 kbit/s", () => {
    const seconds = VAULT_LIMITS.maxImportBodyBytes / (384_000 / 8);
    expect(seconds * 1000).toBeLessThan(VAULT_LIMITS.bodyMaxDurationMs);
  });
});

describe("TokenBucketLimiter.refund", () => {
  it("gives back one token, never past capacity", () => {
    const limiter = new TokenBucketLimiter({ capacity: 2, refillPerHour: 1, maxKeys: 10, now: () => 0 });
    expect(limiter.take("k").ok).toBe(true);
    expect(limiter.take("k").ok).toBe(true);
    expect(limiter.take("k").ok).toBe(false);
    limiter.refund("k");
    expect(limiter.take("k").ok).toBe(true);
    limiter.refund("k");
    limiter.refund("k");
    limiter.refund("k");
    expect(limiter.take("k").ok).toBe(true);
    expect(limiter.take("k").ok).toBe(true);
    expect(limiter.take("k").ok).toBe(false);
  });
});
