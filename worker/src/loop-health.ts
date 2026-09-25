/**
 * Is the poll loop alive, and is the worker telling anyone? (Sentry monitoring, 2026-09-25)
 *
 * /health used to answer 200 whenever the HTTP listener was up. The listener outlives the poll
 * loop: a loop that died or hung left the process serving 200 while it drained nothing, and every
 * take waited in the queue. So health is now the age of the last COMPLETED pass, and a Sentry
 * Cron monitor hears about it every five minutes from a timer that runs beside the loop.
 *
 * Progress is recorded at every message boundary as well as at the end of each pass, so a long
 * batch that is moving stays fresh. The stale window is the longest a batch may legitimately hold
 * its leases (PGMQ_LEASE_MAX_SECONDS, lease-keeper.ts, default one hour) plus five minutes: past
 * that, no message has finished for longer than any lease is allowed to last, and the loop has hung.
 */
import { config } from "./config.ts";

export const LOOP_STALE_MS = config.leaseMaxSec * 1000 + 5 * 60_000;
export const LOOP_MONITOR_SLUG = "goodparts-worker-poll-loop";
export const LOOP_CHECK_IN_INTERVAL_MS = 5 * 60_000;

// Starts at load, so a fresh process is healthy while its first pass runs.
let lastPassAt = Date.now();

/** Record progress: a message finished, or a poll pass completed, whatever it found. */
export function recordPass(now: number = Date.now()): void {
  lastPassAt = now;
}

export interface LoopHealth {
  healthy: boolean;
  ageMs: number;
}

export function loopHealth(now: number = Date.now(), last: number = lastPassAt): LoopHealth {
  const ageMs = now - last;
  return { healthy: ageMs <= LOOP_STALE_MS, ageMs };
}

/** The /health answer. `db` is the deep check's result, present only on /health?deep=1. */
export function healthResponse(health: LoopHealth, db?: "ok" | "failed"): { status: number; body: string } {
  if (!health.healthy) {
    return { status: 503, body: `poll loop stale: no progress for ${Math.round(health.ageMs / 1000)}s` };
  }
  if (db === "failed") return { status: 503, body: "database unreachable" };
  return { status: 200, body: "ok" };
}

export interface LoopMonitorConfig {
  schedule: { type: "interval"; value: number; unit: "minute" };
  checkinMargin: number;
  maxRuntime: number;
  failureIssueThreshold: number;
  recoveryThreshold: number;
  timezone: string;
}

/**
 * The check-in and the monitor it upserts. Sentry creates or updates the monitor from this, so no
 * dashboard setup is needed. Two missed or failed check-ins (ten minutes) open an issue; one good
 * one resolves it.
 */
export function loopCheckIn(
  healthy: boolean,
): [{ monitorSlug: string; status: "ok" | "error" }, LoopMonitorConfig] {
  return [
    { monitorSlug: LOOP_MONITOR_SLUG, status: healthy ? "ok" : "error" },
    {
      schedule: { type: "interval", value: LOOP_CHECK_IN_INTERVAL_MS / 60_000, unit: "minute" },
      checkinMargin: 5,
      maxRuntime: 1,
      failureIssueThreshold: 2,
      recoveryThreshold: 1,
      timezone: "UTC",
    },
  ];
}

export type CaptureCheckIn = (...args: ReturnType<typeof loopCheckIn>) => unknown;

/** Send the loop's current health as a check-in. Never throws into the worker. */
export function reportLoopCheckIn(
  capture: CaptureCheckIn,
  now: number = Date.now(),
  last: number = lastPassAt,
): void {
  try {
    capture(...loopCheckIn(loopHealth(now, last).healthy));
  } catch (err) {
    console.error("worker: loop check-in failed", err);
  }
}
