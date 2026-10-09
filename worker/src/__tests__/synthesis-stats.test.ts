import { describe, expect, it } from "vitest";
import { toSynthesisStats } from "../stages/synthesis-stats.ts";

// GOO-1006: the stats row as postgres.js hands it over, and the odd shapes it must survive.
describe("toSynthesisStats", () => {
  it("maps a full row", () => {
    expect(
      toSynthesisStats({
        take_count: 64,
        distinct_days: "40",
        first_day: "2026-07-06",
        last_day: "2026-09-20",
        active_insights: 2,
        last_expired_at: "2026-09-01T00:00:00Z",
        synthesized_at: new Date("2026-09-19T08:00:00Z"),
        synthesized_take_count: "60",
        takes_created_since: "3",
        read_at: "2026-09-20T09:00:00.123456Z",
        stale_since: new Date("2026-09-19T09:00:00Z"),
      }),
    ).toEqual({
      takeCount: 64,
      distinctDays: 40,
      firstDay: "2026-07-06",
      lastDay: "2026-09-20",
      activeInsights: 2,
      lastExpiredAt: new Date("2026-09-01T00:00:00Z"),
      synthesizedAt: new Date("2026-09-19T08:00:00Z"),
      synthesizedTakeCount: 60,
      takesCreatedSince: 3,
      readAt: "2026-09-20T09:00:00.123456Z",
      staleSince: new Date("2026-09-19T09:00:00Z"),
    });
  });

  it("reads a missing row as an empty account never synthesized", () => {
    expect(toSynthesisStats(undefined)).toEqual({
      takeCount: 0,
      distinctDays: 0,
      firstDay: null,
      lastDay: null,
      activeInsights: 0,
      lastExpiredAt: null,
      synthesizedAt: null,
      synthesizedTakeCount: null,
      takesCreatedSince: 0,
      readAt: null,
      staleSince: null,
    });
  });

  it("reads junk counts as 0 and junk instants as none", () => {
    const s = toSynthesisStats({
      take_count: "x",
      distinct_days: -3,
      first_day: null,
      last_day: null,
      active_insights: null,
      last_expired_at: "not a date",
      synthesized_at: "not a date",
      synthesized_take_count: "x",
      takes_created_since: "x",
      read_at: "not a date",
    });
    expect(s).toMatchObject({
      takeCount: 0,
      distinctDays: 0,
      activeInsights: 0,
      synthesizedAt: null,
      lastExpiredAt: null,
      takesCreatedSince: 0,
      readAt: null,
    });
    expect(s.synthesizedTakeCount).toBe(0);
  });

  it("keeps the read time's microseconds as text, and takes a Date at its milliseconds", () => {
    expect(toSynthesisStats({ ...EMPTY_ROW, read_at: "2026-09-20T09:00:00.000001Z" }).readAt).toBe(
      "2026-09-20T09:00:00.000001Z",
    );
    expect(toSynthesisStats({ ...EMPTY_ROW, read_at: new Date("2026-09-20T09:00:00Z") }).readAt).toBe(
      "2026-09-20T09:00:00.000Z",
    );
    expect(toSynthesisStats({ ...EMPTY_ROW, read_at: "2026-09-20 09:00:00+00" }).readAt).toBeNull();
  });
});

const EMPTY_ROW = {
  take_count: 0,
  distinct_days: 0,
  first_day: null,
  last_day: null,
  active_insights: 0,
  last_expired_at: null,
  synthesized_at: null,
  synthesized_take_count: null,
};
