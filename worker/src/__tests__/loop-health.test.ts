import { describe, expect, it, vi } from "vitest";

import { config } from "../config.ts";

import {
  LOOP_MONITOR_SLUG,
  LOOP_STALE_MS,
  healthResponse,
  loopCheckIn,
  loopHealth,
  reportLoopCheckIn,
} from "../loop-health.ts";

// The worker's /health used to answer 200 whenever the HTTP listener was up, including after the
// poll loop had died or hung, when it drained nothing. These pin what it reports now, and the
// Sentry Cron check-in that watches the loop from outside.

describe("loopHealth", () => {
  it("is healthy while the last completed pass is fresh", () => {
    expect(loopHealth(1_000_000, 1_000_000 - 60_000)).toEqual({ healthy: true, ageMs: 60_000 });
  });

  it("is unhealthy once no pass has completed for longer than the stale window", () => {
    const now = 10_000_000;
    expect(loopHealth(now, now - LOOP_STALE_MS - 1).healthy).toBe(false);
    expect(loopHealth(now, now - LOOP_STALE_MS).healthy).toBe(true);
  });

  it("outlasts the longest a batch may hold its leases, so a long batch is not a false alarm", () => {
    expect(LOOP_STALE_MS).toBeGreaterThan(config.leaseMaxSec * 1000);
  });
});

describe("healthResponse", () => {
  it("answers 200 ok for a fresh loop", () => {
    expect(healthResponse({ healthy: true, ageMs: 5_000 })).toEqual({ status: 200, body: "ok" });
  });

  it("answers 503 with the loop's age when it is stale", () => {
    expect(healthResponse({ healthy: false, ageMs: 4_000_000 })).toEqual({
      status: 503,
      body: "poll loop stale: no progress for 4000s",
    });
  });

  it("answers 503 when the deep check cannot reach the database, even with a fresh loop", () => {
    expect(healthResponse({ healthy: true, ageMs: 1_000 }, "failed")).toEqual({
      status: 503,
      body: "database unreachable",
    });
    expect(healthResponse({ healthy: true, ageMs: 1_000 }, "ok")).toEqual({ status: 200, body: "ok" });
  });
});

describe("loopCheckIn", () => {
  it("reports ok or error under one slug, and describes the monitor so Sentry creates it", () => {
    const [ok, monitor] = loopCheckIn(true);
    expect(ok).toEqual({ monitorSlug: LOOP_MONITOR_SLUG, status: "ok" });
    expect(loopCheckIn(false)[0]).toEqual({ monitorSlug: LOOP_MONITOR_SLUG, status: "error" });
    expect(monitor).toEqual({
      schedule: { type: "interval", value: 5, unit: "minute" },
      checkinMargin: 5,
      maxRuntime: 1,
      failureIssueThreshold: 2,
      recoveryThreshold: 1,
      timezone: "UTC",
    });
  });
});

describe("reportLoopCheckIn", () => {
  it("sends the check-in for the loop's current health", () => {
    const capture = vi.fn();
    reportLoopCheckIn(capture, 2_000_000, 2_000_000 - 1_000);
    expect(capture).toHaveBeenCalledWith(...loopCheckIn(true));
  });

  it("never lets a failing check-in reach the worker", () => {
    const capture = vi.fn(() => {
      throw new Error("sentry down");
    });
    expect(() => reportLoopCheckIn(capture, 2_000_000, 0)).not.toThrow();
  });
});
