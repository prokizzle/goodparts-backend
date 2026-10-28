/**
 * Rate limits and item caps for the vault routes (decision 031 item 7, step 7).
 *
 * In memory: the vault runs on one worker instance. Three token buckets:
 * - per IP, before auth, so a flood of bad tokens cannot make the vault verify signatures
 *   (or fetch the JWKS) without bound;
 * - per verified `sub`, after auth;
 * - a stricter per-`sub` bucket for `/export`, which reads the whole account;
 * - a stricter per-`sub` bucket for `/imports`, which writes up to 50 entries (step 11).
 *
 * Memory is bounded: each limiter tracks at most `maxKeys` buckets, evicting the least
 * recently used, and `sweep` drops buckets that have refilled (they hold no state a fresh
 * bucket would not). Eviction can reset an idle bucket early; for the per-IP bucket an
 * attacker who can rotate addresses bypasses it anyway, and the per-`sub` buckets need a
 * valid token per key.
 */
import { invalidRequest } from "./errors.ts";

export const VAULT_LIMITS = {
  // GOO-1034 PR1: reviewed before the app's reads moved here (decision 031, step-13 notes). A cold
  // start fans out about eight reads and a screen change two to four, so a burst of 30 fit one
  // start and a little browsing; 60 fits a start plus a few screens with pages, and two
  // refills a second keeps up with any human pace. Per IP, a shared network carries several
  // callers at once, so it holds three such bursts.
  perIp: { capacity: 180, refillPerMinute: 360 },
  perSub: { capacity: 60, refillPerMinute: 120 },
  export: { capacity: 2, refillPerHour: 2 },
  import: { capacity: 3, refillPerHour: 6 },
  maxTrackedKeys: 10_000,
  /** Sweep refilled buckets this often. */
  sweepIntervalMs: 60_000,
  pageDefault: 50,
  pageMax: 100,
  /** Ids one review-facts read may name per list: a single entry's parts or its persons. */
  reviewIdsMax: 100,
  maxBodyBytes: 16 * 1024,
  /** A write's body: a transcript, a letter or a visit note (step 11). */
  maxWriteBodyBytes: 256 * 1024,
  /** An import's body: import_entries itself refuses a payload above 4,000,000 octets. */
  maxImportBodyBytes: 4_500_000,
  /**
   * Body bytes all vault requests may hold at once, reserved before a body is read and held until
   * the response has left (http.ts). Without it, one token could open hundreds of 4.5 MB
   * imports and exhaust the worker's memory.
   */
  bodyBudgetBytes: 32 * 1024 * 1024,
  /** The share imports may hold, so they can never starve the small writes: 8 MB stays theirs. */
  importBudgetBytes: 24 * 1024 * 1024,
  /** What one `sub` may hold at once: one import plus a little, so one or two tokens cannot fill the pool. */
  perSubBodyBytes: 5 * 1024 * 1024,
  /** No body byte for this long and the request is abandoned: an idle sender frees its bytes early. */
  bodyIdleTimeoutMs: 10_000,
  /**
   * The slowest average rate kept for a write or read body, measured from its first byte once
   * `bodyRateGraceMs` has passed (http.ts). A trickle that keeps just inside the idle timeout is
   * refused at the grace, whatever length it declares. Low enough for 2G: a write is at most
   * 256 KB, so holding one costs a sender little reservation and a stalled write little memory.
   */
  bodyMinBytesPerSecond: 8 * 1024,
  /**
   * An import's floor (GOO-1124). Held at 8 KB/s until the cap, a 4.5 MB reservation cost its
   * sender under 1 MB of upload, and six such senders filled `importBudgetBytes`. At 32 KB/s the
   * same hold costs 3.9 MB, near the upload it reserves. 3G (384 kbit/s, 48 KB/s) stays above it.
   */
  importBodyMinBytesPerSecond: 32 * 1024,
  /** From the first byte, how long a body may run before its average rate is held to the floor. */
  bodyRateGraceMs: 5_000,
  /**
   * From the first byte, the longest any body may take. The average-rate floor alone lets a body
   * that sends 4.4 MB at once and then drips under the idle timer hold its reservation for nine
   * minutes; this ends it. A whole 4.5 MB import at 800 kbit/s takes about 45 s.
   */
  bodyMaxDurationMs: 120_000,
} as const;

/** What a path's body is: an import, another write, or a read (16 KB cap). */
export type BodyClass = "import" | "write" | "read";

/**
 * A request target's path as the router matches it: parsed by `new URL`, so dot segments (`..`,
 * `%2e%2e`) are resolved and the query dropped. Null for a target that does not parse, which the
 * router answers with 404. Body caps and the import share read the same path, so a request is
 * never capped as one route and served as another.
 */
export function vaultPathname(url: string): string | null {
  try {
    return new URL(url, "http://vault.invalid").pathname;
  } catch {
    return null;
  }
}

export function bodyClassFor(url: string): BodyClass {
  const path = vaultPathname(url) ?? "";
  if (path === "/vault/v1/imports") return "import";
  return WRITE_PATH.test(path) ? "write" : "read";
}

/**
 * Ms after the first byte by which a body of class `kind` that has `receivedBytes` so far must
 * have sent more: the grace, or the moment its average falls below the class's floor, whichever
 * is later, and never past the absolute cap.
 */
export function bodyRateDeadlineMs(
  receivedBytes: number,
  kind: BodyClass,
  limits: Pick<
    BodyLimits,
    "bodyMinBytesPerSecond" | "importBodyMinBytesPerSecond" | "bodyRateGraceMs" | "bodyMaxDurationMs"
  > = VAULT_LIMITS,
): number {
  const floor = kind === "import" ? limits.importBodyMinBytesPerSecond : limits.bodyMinBytesPerSecond;
  const byRate = Math.max(limits.bodyRateGraceMs, Math.floor((receivedBytes / floor) * 1000));
  return Math.min(byRate, limits.bodyMaxDurationMs);
}

export interface BodyLimits {
  readonly bodyBudgetBytes: number;
  readonly importBudgetBytes: number;
  readonly perSubBodyBytes: number;
  readonly bodyIdleTimeoutMs: number;
  readonly bodyMinBytesPerSecond: number;
  readonly importBodyMinBytesPerSecond: number;
  readonly bodyRateGraceMs: number;
  readonly bodyMaxDurationMs: number;
}

/** Why a reservation was refused: the shared pool (or imports' share of it) or the caller's own cap. */
export type ReserveRefusal = "pool" | "sub";

export interface BodyBudgetOptions {
  readonly totalBytes: number;
  /** Imports' share of the total. */
  readonly importBytes: number;
  readonly perSubBytes: number;
}

/**
 * The in-flight body budget: reserved bytes against the pool, imports' share of it, and each
 * `sub`'s own cap. A reservation's release is idempotent, so every exit path may call it.
 */
export class BodyBudget {
  readonly #options: BodyBudgetOptions;
  #reserved = 0;
  #importReserved = 0;
  /** Only subs holding bytes; an entry goes when its last reservation is released. */
  readonly #perSub = new Map<string, number>();

  constructor(options: BodyBudgetOptions) {
    for (const value of [options.totalBytes, options.importBytes, options.perSubBytes]) {
      if (!(value >= 0) || !Number.isSafeInteger(value)) throw new Error("limits: a byte budget is required");
    }
    this.#options = options;
  }

  get reserved(): number {
    return this.#reserved;
  }

  heldBy(sub: string): number {
    return this.#perSub.get(sub) ?? 0;
  }

  /** Reserve `bytes` for `sub`, or say which limit refused them. */
  tryReserve(
    sub: string,
    bytes: number,
    isImport: boolean,
  ): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly refusal: ReserveRefusal } {
    const held = this.heldBy(sub);
    if (held + bytes > this.#options.perSubBytes) return { ok: false, refusal: "sub" };
    if (this.#reserved + bytes > this.#options.totalBytes) return { ok: false, refusal: "pool" };
    if (isImport && this.#importReserved + bytes > this.#options.importBytes) return { ok: false, refusal: "pool" };
    this.#reserved += bytes;
    if (isImport) this.#importReserved += bytes;
    this.#perSub.set(sub, held + bytes);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#reserved -= bytes;
      if (isImport) this.#importReserved -= bytes;
      const left = this.heldBy(sub) - bytes;
      if (left > 0) this.#perSub.set(sub, left);
      else this.#perSub.delete(sub);
    };
    return { ok: true, release };
  }
}

/** The paths that take a write body; every other path keeps the 16 KB read cap. */
const WRITE_PATH =
  /^\/vault\/v1\/(entries(\/audio)?|visits|prompts\/[^/]+\/resolve|persons\/[^/]+\/(relationship|rename|merge|delete)|parts\/[^/]+\/(rename|merge|delete)|part-merges\/[^/]+\/undo|part-suggestions\/[^/]+\/confirm)$/;

/** The body cap for a request path (and query, which is ignored), read before anything else. */
export function maxBodyBytesFor(url: string): number {
  const kind = bodyClassFor(url);
  if (kind === "import") return VAULT_LIMITS.maxImportBodyBytes;
  return kind === "write" ? VAULT_LIMITS.maxWriteBodyBytes : VAULT_LIMITS.maxBodyBytes;
}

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

  /** Give back one token `take` spent, when the request it paid for was refused unread. */
  refund(key: string): void {
    const now = this.#now();
    const bucket = this.#buckets.get(key);
    if (!bucket) return;
    this.#store(key, { tokens: Math.min(this.#capacity, this.#current(bucket, now) + 1), updatedAt: now });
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
  readonly import: TokenBucketLimiter;
}

export function createVaultLimiters(now: () => number = Date.now): VaultLimiters {
  const maxKeys = VAULT_LIMITS.maxTrackedKeys;
  return {
    perIp: new TokenBucketLimiter({ ...VAULT_LIMITS.perIp, maxKeys, now }),
    perSub: new TokenBucketLimiter({ ...VAULT_LIMITS.perSub, maxKeys, now }),
    export: new TokenBucketLimiter({ ...VAULT_LIMITS.export, maxKeys, now }),
    import: new TokenBucketLimiter({ ...VAULT_LIMITS.import, maxKeys, now }),
  };
}

/** Sweep every bucket on an unref'd timer; returns the stop function. */
export function startLimiterSweep(limiters: VaultLimiters): () => void {
  const timer = setInterval(() => {
    limiters.perIp.sweep();
    limiters.perSub.sweep();
    limiters.export.sweep();
    limiters.import.sweep();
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
