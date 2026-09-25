import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keepLeased, withLeases } from "../lease-keeper.ts";

// GOO-751: a leased batch keeps its visibility timeout alive while the drain works through
// it, so a run that outlives PGMQ_VT_SECONDS is not redelivered, or taken by
// claim_anonymous_data, out from under the worker still holding it.

const VT_SEC = 900;
const INTERVAL_MS = 300_000; // a third of the lease
const MAX_MS = 3_600_000;

function opts(renew: (queue: string, leases: { msgId: number; readCt: number }[], vtSec: number) => Promise<void>) {
  return { renew, vtSec: VT_SEC, intervalMs: INTERVAL_MS, maxLifetimeMs: MAX_MS };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("keepLeased", () => {
  it("renews every held message once per interval, and not before", async () => {
    const renew = vi.fn().mockResolvedValue(undefined);
    const keeper = keepLeased("entry_pipeline", [{ msgId: 11, readCt: 1 }, { msgId: 12, readCt: 1 }], opts(renew));

    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(renew).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledWith("entry_pipeline", [{ msgId: 11, readCt: 1 }, { msgId: 12, readCt: 1 }], VT_SEC);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(renew).toHaveBeenCalledTimes(2);
    await keeper.stop();
  });

  it("stops renewing once stopped", async () => {
    const renew = vi.fn().mockResolvedValue(undefined);
    const keeper = keepLeased("transcription", [{ msgId: 7, readCt: 1 }], opts(renew));
    await keeper.stop();

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(renew).not.toHaveBeenCalled();
  });

  it("gives up after the maximum lifetime, so a hung run is still redelivered eventually", async () => {
    const renew = vi.fn().mockResolvedValue(undefined);
    const keeper = keepLeased("entry_pipeline", [{ msgId: 1, readCt: 1 }], opts(renew));

    await vi.advanceTimersByTimeAsync(MAX_MS + INTERVAL_MS * 4);
    // Renewals at 5, 10, ... 60 minutes; none after the hour.
    expect(renew).toHaveBeenCalledTimes(MAX_MS / INTERVAL_MS);
    await keeper.stop();
  });

  it("keeps going after a failed renewal, and logs it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const renew = vi.fn().mockRejectedValueOnce(new Error("connection reset")).mockResolvedValue(undefined);
    const keeper = keepLeased("post_enrichment", [{ msgId: 3, readCt: 1 }], opts(renew));

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(warn).toHaveBeenCalledWith(
      "worker: lease renewal failed",
      "post_enrichment",
      [3],
      expect.any(Error),
    );
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(renew).toHaveBeenCalledTimes(2);
    await keeper.stop();
    warn.mockRestore();
  });

  it("never overlaps renewals: a slow one skips the next tick", async () => {
    let resolveFirst!: () => void;
    const renew = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((r) => (resolveFirst = r)))
      .mockResolvedValue(undefined);
    const keeper = keepLeased("entry_pipeline", [{ msgId: 5, readCt: 1 }], opts(renew));

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(renew).toHaveBeenCalledTimes(1);

    resolveFirst();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(renew).toHaveBeenCalledTimes(2);
    await keeper.stop();
  });

  it("waits for a renewal in flight when stopped, so none lands after the batch settled", async () => {
    let resolveFirst!: () => void;
    const renew = vi.fn().mockImplementationOnce(() => new Promise<void>((r) => (resolveFirst = r)));
    const keeper = keepLeased("entry_pipeline", [{ msgId: 5, readCt: 1 }], opts(renew));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    let stopped = false;
    const stopping = keeper.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    resolveFirst();
    await stopping;
    expect(stopped).toBe(true);
  });

  it("does nothing for an empty batch", async () => {
    const renew = vi.fn().mockResolvedValue(undefined);
    const keeper = keepLeased("entry_pipeline", [], opts(renew));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(renew).not.toHaveBeenCalled();
    await keeper.stop();
  });
});

describe("withLeases", () => {
  it("holds the leases for the whole of the work and releases them after", async () => {
    const renew = vi.fn().mockResolvedValue(undefined);
    let finish!: () => void;
    const work = new Promise<void>((r) => (finish = r));

    const run = withLeases("entry_pipeline", [{ msgId: 9, readCt: 1 }], () => work, opts(renew));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(renew).toHaveBeenCalledTimes(2);

    finish();
    await run;
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(renew).toHaveBeenCalledTimes(2);
  });

  it("releases the leases when the work throws, and rethrows", async () => {
    const renew = vi.fn().mockResolvedValue(undefined);
    await expect(
      withLeases("entry_pipeline", [{ msgId: 9, readCt: 1 }], () => Promise.reject(new Error("boom")), opts(renew)),
    ).rejects.toThrow("boom");
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(renew).not.toHaveBeenCalled();
  });

  it("returns the work's result", async () => {
    const renew = vi.fn().mockResolvedValue(undefined);
    await expect(withLeases("entry_pipeline", [{ msgId: 9, readCt: 1 }], async () => 42, opts(renew))).resolves.toBe(42);
  });
});
