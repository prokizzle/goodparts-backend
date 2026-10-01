// How a vendor erasure failed, so the deletion_register drain can answer each kind of failure
// differently (GOO-883). A plain Error from a vendor helper keeps the old meaning: charge the row
// one attempt and retry on the next pass.

/**
 * - `config`: the credentials are wrong (401/403). Every row of the kind would fail the same
 *   way, so the kind stops for the rest of the process and the failure alerts. No row is
 *   charged: the rows are fine and erase once a revision with a working key serves.
 * - `transient`: the vendor is busy or down (429, 423, 5xx). The row is charged one attempt and
 *   the whole kind waits out the vendor's Retry-After, or a doubling backoff without one.
 * - `permanent`: the vendor refused this one row (any other 4xx), and an identical retry would
 *   be refused the same way. The row goes straight to the attempts ceiling.
 */
export type ErasureDisposition = "config" | "transient" | "permanent";

export class VendorErasureError extends Error {
  readonly disposition: ErasureDisposition;
  readonly status: number;
  /** The vendor's Retry-After, in milliseconds, when it sent a readable one. */
  readonly retryAfterMs: number | undefined;

  constructor(message: string, disposition: ErasureDisposition, status: number, retryAfterMs?: number) {
    super(message);
    this.name = "VendorErasureError";
    this.disposition = disposition;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Retry-After in milliseconds: delay-seconds or an HTTP-date. Undefined when absent or
 * unreadable, and never negative (a date already past means "now").
 */
export function parseRetryAfterMs(raw: string | null | undefined, now: number = Date.now()): number | undefined {
  if (raw == null) return undefined;
  const value = raw.trim();
  if (value === "") return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // An HTTP-date always names a day or month; this keeps "-5" or "1.5" from parsing as a year.
  if (!/[a-z]/i.test(value)) return undefined;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}
