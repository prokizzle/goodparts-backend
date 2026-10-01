// Per-process pause state for the vendor erasure kinds (GOO-883).
//
// The drain retries on the next poll pass, about two seconds later. That is right for a row
// that failed on its own, and wrong when the vendor is the problem: a 429 or a 5xx would burn a
// row's ten attempts in twenty seconds, and a bad key would burn every row's. So a vendor
// failure pauses the whole kind, and a paused kind is left out of the work query like an
// unconfigured one, spending nothing. In memory on purpose: a new revision (which is what a key
// fix is) starts clean, and nothing here is worth a migration.

/** Pause after a transient failure with no Retry-After: doubles per consecutive failure. */
export const VENDOR_BACKOFF_BASE_MS = 30_000;
/** Cap on any pause, Retry-After included, so a hostile or broken header cannot park a kind. */
export const VENDOR_BACKOFF_MAX_MS = 15 * 60 * 1000;

export interface VendorBackoff<K extends string> {
  /** Kinds that must not be called now: suspended, or inside a pause. */
  unavailable(now?: number): K[];
  isUnavailable(kind: K, now?: number): boolean;
  /** Pause after a transient failure; returns the pause in ms. */
  pause(kind: K, retryAfterMs: number | undefined, now?: number): number;
  /** Stop calling the kind for the rest of the process. True the first time only. */
  suspend(kind: K): boolean;
  /** A confirmed erasure: the vendor is healthy, so the doubling starts over. */
  succeeded(kind: K): void;
  reset(): void;
}

export function createVendorBackoff<K extends string>(kinds: readonly K[]): VendorBackoff<K> {
  const pausedUntil = new Map<K, number>();
  const streak = new Map<K, number>();
  const suspended = new Set<K>();

  // The clock is read only when a pause exists: the drain's pass budget reads Date.now() too,
  // and a healthy pass should not add reads to it.
  const isUnavailable = (kind: K, now?: number): boolean => {
    if (suspended.has(kind)) return true;
    const until = pausedUntil.get(kind);
    if (until === undefined) return false;
    if (until > (now ?? Date.now())) return true;
    pausedUntil.delete(kind);
    return false;
  };

  return {
    unavailable: (now) => kinds.filter((k) => isUnavailable(k, now)),
    isUnavailable,
    pause(kind, retryAfterMs, now = Date.now()) {
      const n = (streak.get(kind) ?? 0) + 1;
      streak.set(kind, n);
      const doubling = VENDOR_BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 16);
      const wanted = retryAfterMs ?? doubling;
      const ms = Math.min(Math.max(0, wanted), VENDOR_BACKOFF_MAX_MS);
      pausedUntil.set(kind, now + ms);
      return ms;
    },
    suspend(kind) {
      if (suspended.has(kind)) return false;
      suspended.add(kind);
      return true;
    },
    succeeded(kind) {
      streak.delete(kind);
    },
    reset() {
      pausedUntil.clear();
      streak.clear();
      suspended.clear();
    },
  };
}
