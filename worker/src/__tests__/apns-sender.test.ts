import { beforeEach, describe, expect, it, vi } from "vitest";

// apns-sender reaches the database and Sentry. Both are replaced; `config` is left real
// except for the APNs block, which must be non-empty or endLiveActivities returns early.
const sql = vi.fn();
vi.mock("../db.ts", () => ({ sql: (...args: unknown[]) => sql(...args) }));

const captureError = vi.fn();
vi.mock("../sentry.ts", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

vi.mock("../config.ts", () => ({
  config: {
    apns: { authKey: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----",
            keyId: "KKKKKKKKKK", teamId: "TTTTTTTTTT", bundleId: "com.example.app" },
  },
}));

const { batchStateFor, endEachToken, endLiveActivities } = await import("../apns-sender.ts");

beforeEach(() => {
  sql.mockReset();
  captureError.mockReset();
});

/** A response shaped like APNs': 200 with no body, or a status plus a reason. */
const ok = { status: 200, reason: undefined };
const dead = { status: 410, reason: "Unregistered" };
const badToken = { status: 400, reason: "BadDeviceToken" };
const expiredProvider = { status: 403, reason: "ExpiredProviderToken" };
const throttled = { status: 429, reason: "TooManyRequests" };

describe("endEachToken", () => {
  it("returns nothing to prune when every card ended cleanly", async () => {
    const send = vi.fn().mockResolvedValue(ok);
    expect(await endEachToken(["a", "b"], send, vi.fn())).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("collects the tokens APNs says are gone", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce(dead)
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce(badToken);
    expect(await endEachToken(["a", "b", "c"], send, vi.fn())).toEqual(["a", "c"]);
  });

  it("keeps going after one request throws, and still reports the dead ones", async () => {
    // The bug this exists to prevent: a timeout on the first device used to escape the
    // loop, so the second device's card was never ended and the already-identified
    // corpse row survived to stall the next entry the same way.
    const send = vi.fn()
      .mockRejectedValueOnce(new Error("apns request timed out"))
      .mockResolvedValueOnce(dead);
    expect(await endEachToken(["a", "b"], send, vi.fn())).toEqual(["b"]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("does not prune a token whose request merely failed", async () => {
    // A throw says nothing about whether the token is valid. Deleting on it would mean
    // one bad network moment permanently unhooks that device.
    const send = vi.fn().mockRejectedValue(new Error("socket hang up"));
    expect(await endEachToken(["a"], send, vi.fn())).toEqual([]);
  });

  it("leaves the token alone on a transient APNs rejection", async () => {
    const send = vi.fn().mockResolvedValue(throttled);
    expect(await endEachToken(["a"], send, vi.fn())).toEqual([]);
  });

  it("reports an unexpected status instead of dropping it", async () => {
    // An APNs outage would otherwise present as cards quietly never ending, which is
    // indistinguishable from the feature not being reached at all.
    const send = vi.fn().mockResolvedValue({ status: 500, reason: "InternalServerError" });
    expect(await endEachToken(["a"], send, vi.fn())).toEqual([]);
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining("500") });
  });

  it("reports a status it has no reason for at all", async () => {
    const send = vi.fn().mockResolvedValue({ status: 503, reason: undefined });
    await endEachToken(["a"], send, vi.fn());
    expect(captureError.mock.calls[0][0]).toMatchObject({
      message: "apns returned 503: no reason",
    });
  });

  it("keeps walking after an unexpected status, since it says nothing about the next token", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce({ status: 500, reason: "InternalServerError" })
      .mockResolvedValueOnce(dead);
    expect(await endEachToken(["a", "b"], send, vi.fn())).toEqual(["b"]);
  });

  it("says nothing when every card ended cleanly", async () => {
    // The report above must not fire on the ordinary path, or it is noise not signal.
    await endEachToken(["a", "b"], vi.fn().mockResolvedValue(ok), vi.fn());
    expect(captureError).not.toHaveBeenCalled();
  });

  it("stops the walk on a provider failure, since every request would fail alike", async () => {
    const onProviderFailure = vi.fn();
    const send = vi.fn().mockResolvedValue(expiredProvider);
    await endEachToken(["a", "b", "c"], send, onProviderFailure);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onProviderFailure).toHaveBeenCalledWith("ExpiredProviderToken");
  });

  it("still returns the tokens already found dead when it stops early", async () => {
    const send = vi.fn().mockResolvedValueOnce(dead).mockResolvedValueOnce(expiredProvider);
    expect(await endEachToken(["a", "b", "c"], send, vi.fn())).toEqual(["a"]);
  });
});

describe("batchStateFor", () => {
  it("reads bigint counts back as numbers", async () => {
    // postgres.js hands `count(*)` back as a string; arithmetic on it would concatenate.
    sql.mockResolvedValue([{ pending: "0", ended: "3", failed: "1" }]);
    expect(await batchStateFor("u1")).toEqual({ pending: 0, ended: 3, failed: 1 });
  });

  it("reads a user with no jobs at all as drained, not as undefined", async () => {
    sql.mockResolvedValue([]);
    expect(await batchStateFor("u1")).toEqual({ pending: 0, ended: 0, failed: 0 });
  });
});

describe("endLiveActivities", () => {
  it("leaves the card alone while work is outstanding", async () => {
    // One card covers the whole queue. Ending it on the first of three completions would
    // wipe a card that still had work to report, and nothing brings it back.
    sql.mockResolvedValueOnce([{ pending: "2", ended: "1", failed: "0" }]);
    await endLiveActivities("u1", "e1");
    expect(sql).toHaveBeenCalledTimes(1); // never reached the token read
  });

  it("does nothing when the user has no card open", async () => {
    // The ordinary state for an Android user, and for anyone whose card the app already
    // ended while it was running.
    sql
      .mockResolvedValueOnce([{ pending: "0", ended: "1", failed: "0" }])
      .mockResolvedValueOnce([]);
    await endLiveActivities("u1", "e1");
    expect(sql).toHaveBeenCalledTimes(2);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("never throws, whatever the database does", async () => {
    // The caller is a pipeline that has already succeeded. A card that fails to end costs
    // a stale row for at most eight hours; an exception here would cost the entry.
    sql.mockRejectedValue(new Error("connection terminated"));
    await expect(endLiveActivities("u1", "e1")).resolves.toBeUndefined();
    expect(captureError).toHaveBeenCalled();
  });
});
