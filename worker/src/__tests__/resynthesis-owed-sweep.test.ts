import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ begin: vi.fn(), captureError: vi.fn() }));
vi.mock("../db.ts", () => ({ sql: { begin: h.begin } }));
vi.mock("../sentry.ts", () => ({ captureError: h.captureError }));

import {
  RESYNTHESIS_OWED_SWEEP_MS,
  resetOwedSweepClockForTests,
  sweepOwedResynthesis,
} from "../resynthesisOwed.ts";

/** GOO-1048: the poll loop's release sweep paces itself and never throws. */
describe("sweepOwedResynthesis", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetOwedSweepClockForTests();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("releases at most once a RESYNTHESIS_OWED_SWEEP_MS, however often it is called", async () => {
    h.begin.mockResolvedValue(2);
    expect(await sweepOwedResynthesis(1_000)).toBe(2);
    expect(await sweepOwedResynthesis(1_000 + RESYNTHESIS_OWED_SWEEP_MS - 1)).toBe(0);
    expect(h.begin).toHaveBeenCalledTimes(1);
    expect(await sweepOwedResynthesis(1_000 + RESYNTHESIS_OWED_SWEEP_MS)).toBe(2);
    expect(h.begin).toHaveBeenCalledTimes(2);
  });

  it("reports a failed release and answers 0, so the poll loop carries on", async () => {
    const failure = new Error("db down");
    h.begin.mockRejectedValueOnce(failure);
    await expect(sweepOwedResynthesis(5_000)).resolves.toBe(0);
    expect(h.captureError).toHaveBeenCalledWith(failure, { flow: "resynthesisOwedRelease" });
  });
});
