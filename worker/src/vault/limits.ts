/**
 * Rate limits and item caps for the vault routes (decision 031 item 7, step 7).
 *
 * In memory: the vault runs on one worker instance. Three token buckets:
 * - per IP, before auth, so a flood of bad tokens cannot make the vault verify signatures
 *   (or fetch the JWKS) without bound;
 * - per verified `sub`, after auth;
 * - a stricter per-`sub` bucket for `/export`, which reads the whole account.
 *
 * Memory is bounded: each limiter tracks at most `maxKeys` buckets, evicting the least
 * recently used, and `sweep` drops buckets that have refilled (they hold no state a fresh
 * bucket would not). Eviction can reset an idle bucket early; for the per-IP bucket an
 * attacker who can rotate addresses bypasses it anyway, and the per-`sub` buckets need a
 * valid token per key.
 */
import { invalidRequest } from "./errors.ts";

export const VAULT_LIMITS = {
  perIp: { capacity: 60, refillPerMinute: 120 },
  perSub: { capacity: 30, refillPerMinute: 60 },
  export: { capacity: 2, refillPerHour: 2 },
  maxTrackedKeys: 10_000,
  /** Sweep refilled buckets this often. */
  sweepIntervalMs: 60_000,
  pageDefault: 50,
  pageMax: 100,
  maxBodyBytes: 16 * 1024,
} as const;

export type LimitResult = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };

export interface BucketOptions {
  readonly capacity: number;
  readonly refillPerMinute?: number;
  readonly refillPerHour?: number;
  readonly maxKeys: number;
  readonly now?: () => number;
}

interface Bucket {
  readonly tokens: number;
  readonly updatedAt: number;
}

export class TokenBucketLimiter {
  readonly #capacity: number;
  /** Milliseconds to earn one token. */
  readonly #msPerToken: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  /** Insertion order is recency order: a touched key is deleted and re-inserted. */
  readonly #buckets = new Map<string, Bucket>();

  constructor(options: BucketOptions) {
    const msPerToken =
      options.refillPerMinute !== undefined
        ? 60_000 / options.refillPerMinute
        : options.refillPerHour !== undefined
          ? 3_600_000 / options.refillPerHour
          : Number.NaN;
    if (!(options.capacity >= 1) || !Number.isInteger(options.capacity)) throw new Error("limits: capacity must be >= 1");
    if (!(msPerToken > 0) || !Number.isFinite(msPerToken)) throw new Error("limits: a positive refill rate is required");
    if (!(options.maxKeys >= 1) || !Number.isInteger(options.maxKeys)) throw new Error("limits: maxKeys must be >= 1");
    this.#capacity = options.capacity;
    this.#msPerToken = msPerToken;
    this.#maxKeys = options.maxKeys;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#buckets.size;
  }

  /** Spend one token for `key`, or say how long until one is available. */
  take(key: string): LimitResult {
    const now = this.#now();
    const tokens = this.#current(this.#buckets.get(key), now);
    this.#buckets.delete(key);
    if (tokens >= 1) {
      this.#store(key, { tokens: tokens - 1, updatedAt: now });
      return { ok: true };
    }
    this.#store(key, { tokens, updatedAt: now });
    // The epsilon absorbs float error, so exactly 1800 s never rounds up to 1801.
    const waitSeconds = ((1 - tokens) * this.#msPerToken) / 1000;
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(waitSeconds - 1e-6)) };
  }

  /** Drop every bucket that has refilled to capacity. */
  sweep(): void {
    const now = this.#now();
    for (const [key, bucket] of [...this.#buckets]) {
      if (this.#current(bucket, now) >= this.#capacity) this.#buckets.delete(key);
    }
  }

  #current(bucket: Bucket | undefined, now: number): number {
    if (!bucket) return this.#capacity;
    const elapsed = Math.max(0, now - bucket.updatedAt);
    return Math.min(this.#capacity, bucket.tokens + elapsed / this.#msPerToken);
  }

  #store(key: string, bucket: Bucket): void {
    this.#buckets.set(key, bucket);
    while (this.#buckets.size > this.#maxKeys) {
      const oldest = this.#buckets.keys().next().value as string;
      this.#buckets.delete(oldest);
    }
  }
}

export interface VaultLimiters {
  readonly perIp: TokenBucketLimiter;
  readonly perSub: TokenBucketLimiter;
  readonly export: TokenBucketLimiter;
}

export function createVaultLimiters(now: () => number = Date.now): VaultLimiters {
  const maxKeys = VAULT_LIMITS.maxTrackedKeys;
  return {
    perIp: new TokenBucketLimiter({ ...VAULT_LIMITS.perIp, maxKeys, now }),
    perSub: new TokenBucketLimiter({ ...VAULT_LIMITS.perSub, maxKeys, now }),
    export: new TokenBucketLimiter({ ...VAULT_LIMITS.export, maxKeys, now }),
  };
}

/** Sweep all three on an unref'd timer; returns the stop function. */
export function startLimiterSweep(limiters: VaultLimiters): () => void {
  const timer = setInterval(() => {
    limiters.perIp.sweep();
    limiters.perSub.sweep();
    limiters.export.sweep();
  }, VAULT_LIMITS.sweepIntervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

const LIMIT_RE = /^[1-9][0-9]{0,2}$/;

/** A list's `limit`: absent means 50; otherwise a plain integer 1..100, or 400. */
export function parseLimit(raw: string | null): number {
  if (raw === null) return VAULT_LIMITS.pageDefault;
  if (!LIMIT_RE.test(raw)) throw invalidRequest();
  const n = Number(raw);
  if (n > VAULT_LIMITS.pageMax) throw invalidRequest();
  return n;
}
