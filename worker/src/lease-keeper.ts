import { config } from "./config.ts";
import * as db from "./db.ts";
import type { Lease } from "./db.ts";

/**
 * Keep a leased batch leased while the drain works through it (GOO-751).
 *
 * pgmq.read leases each message for PGMQ_VT_SECONDS and nothing used to extend it. A run
 * that outlived the lease, or a message still waiting behind its user's earlier ones in
 * processGroupSerially, became visible again while this worker still held it:
 * - pgmq redelivered it at the same generation. claimJob refused that copy, because the
 *   running worker had already advanced the attempt, and the copy was archived. The running
 *   worker's own handOffMessage then found nothing to archive.
 * - claim_anonymous_data treats an expired lease as unleased (GOO-748), so it deleted the
 *   message and re-sent it at the old generation, which claimJob refused too.
 * Either way, a run that noticed a re-own mid-run and handed off left nothing driving the
 * entry until a recovery sweep found it.
 *
 * Renewing on a third of the lease keeps the batch leased as long as the drain is alive.
 * Renewal stops at a maximum lifetime, so a run that hangs inside a live process is still
 * redelivered eventually, as it was before. A renewal that fails is logged and retried on
 * the next tick: a missed renewal costs only the protection this adds, never the run.
 *
 * Renewing a message that was already archived or handed off is harmless: it matches no row.
 * Each renewal is fenced on the read_ct its read left (db.renewLeases), so a keeper whose lease
 * lapsed during an outage cannot extend the lease of a worker that read the message since.
 *
 * The policy (cadence, cap, fencing) is recorded in context/decisions/003-queue-architecture.md.
 */

export type RenewLeases = (queue: string, leases: Lease[], vtSec: number) => Promise<void>;

export interface LeaseOptions {
  renew: RenewLeases;
  vtSec: number;
  intervalMs: number;
  maxLifetimeMs: number;
}

export interface LeaseKeeper {
  /** Stop renewing. Resolves once any renewal already in flight has settled. */
  stop(): Promise<void>;
}

function defaultOptions(): LeaseOptions {
  const vtSec = config.visibilityTimeoutSec;
  return {
    // Read at call time, not import time, so a test that mocks db.ts without this export is
    // only affected if a renewal actually fires.
    renew: (queue, leases, sec) => db.renewLeases(queue, leases, sec),
    vtSec,
    intervalMs: Math.floor((vtSec * 1000) / 3),
    maxLifetimeMs: config.leaseMaxSec * 1000,
  };
}

export function keepLeased(
  queue: string,
  leases: Lease[],
  options: LeaseOptions = defaultOptions(),
): LeaseKeeper {
  if (leases.length === 0) return { stop: async () => {} };

  const held = leases.map((l) => ({ ...l }));
  let elapsedMs = 0;
  let inFlight: Promise<void> | null = null;

  const timer = setInterval(() => {
    elapsedMs += options.intervalMs;
    if (elapsedMs > options.maxLifetimeMs) {
      clearInterval(timer);
      return;
    }
    // A renewal still running skips this tick rather than stacking a second one behind it.
    if (inFlight) return;
    inFlight = options
      .renew(queue, held, options.vtSec)
      .catch((err: unknown) => {
        console.warn("worker: lease renewal failed", queue, held.map((l) => l.msgId), err);
      })
      .finally(() => {
        inFlight = null;
      });
  }, options.intervalMs);
  // A pending renewal must never keep the process alive on shutdown.
  timer.unref?.();

  return {
    async stop() {
      clearInterval(timer);
      await inFlight;
    },
  };
}

/** Run `work` with `leases` kept for its whole duration, whether it resolves or throws. */
export async function withLeases<T>(
  queue: string,
  leases: Lease[],
  work: () => Promise<T>,
  options: LeaseOptions = defaultOptions(),
): Promise<T> {
  const keeper = keepLeased(queue, leases, options);
  try {
    return await work();
  } finally {
    await keeper.stop();
  }
}
