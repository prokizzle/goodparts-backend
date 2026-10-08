import { describe, expect, it } from "vitest";
import { INSIGHT_GATE, gateThresholds, passesEvidenceGate, type CitedEntry } from "../stages/insight-gate.ts";

// Synthetic ids and dates only.
const cite = (id: string, day: string): CitedEntry => ({ id, day });
const spread = (days: string[]): CitedEntry[] => days.map((day, i) => cite(`e${i + 1}`, day));

describe("INSIGHT_GATE", () => {
  it("holds the GOO-1005 constants", () => {
    expect(INSIGHT_GATE).toEqual({
      entriesPct: 0.05,
      minEntriesFloor: 3,
      minEntriesCap: 6,
      minDistinctDays: 3,
      minSpanDays: 7,
      maxShareOneDay: 0.5,
      backstop: { minEntries: 3, minDistinctDays: 2 },
      pool: {
        newestTakes: 6,
        perDayDays: 90,
        perDayMax: 10,
        similarMax: 8,
        similarMinAgeDays: 7,
        similarMaxDistance: 0.6,
        maxPool: 24,
      },
      maxInsights: 4,
    });
  });

  it("keeps the SQL backstop no stricter than the per-insight gate", () => {
    expect(INSIGHT_GATE.backstop.minEntries).toBeLessThanOrEqual(INSIGHT_GATE.minEntriesFloor);
    expect(INSIGHT_GATE.backstop.minDistinctDays).toBeLessThanOrEqual(INSIGHT_GATE.minDistinctDays);
  });

  it("can fill the largest minEntries from the prompt pool", () => {
    expect(INSIGHT_GATE.minEntriesCap).toBeLessThanOrEqual(INSIGHT_GATE.pool.maxPool);
  });
});

describe("gateThresholds", () => {
  it.each([
    [60, 3],
    [61, 4],
    [80, 4],
    [81, 5],
    [100, 5],
    [101, 6],
    [1, 3],
    [20, 3],
    [500, 6],
  ])("N=%i takes needs %i entries", (n, minEntries) => {
    expect(gateThresholds(n).minEntries).toBe(minEntries);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("is safe for N=%s", (n) => {
    expect(gateThresholds(n).minEntries).toBe(INSIGHT_GATE.minEntriesFloor);
  });

  it("returns the fixed day, span and share bars", () => {
    expect(gateThresholds(64)).toEqual({ minEntries: 4, minDistinctDays: 3, minSpanDays: 7, maxShareOneDay: 0.5 });
  });

  it("never asks for less than the floor or more than the cap", () => {
    for (let n = 0; n <= 400; n++) {
      const { minEntries } = gateThresholds(n);
      expect(minEntries).toBeGreaterThanOrEqual(INSIGHT_GATE.minEntriesFloor);
      expect(minEntries).toBeLessThanOrEqual(INSIGHT_GATE.minEntriesCap);
      expect(minEntries).toBe(Math.min(6, Math.max(3, Math.ceil(n / 20))));
    }
  });
});

describe("passesEvidenceGate", () => {
  const t3 = gateThresholds(60);

  it("passes three entries on three days spanning exactly seven days", () => {
    expect(passesEvidenceGate(spread(["2026-09-01", "2026-09-04", "2026-09-08"]), t3)).toEqual({ ok: true, reasons: [] });
  });

  it("fails empty citations on every count", () => {
    const result = passesEvidenceGate([], t3);
    expect(result.ok).toBe(false);
    expect(result.reasons).toEqual(["too_few_entries", "too_few_days", "span_too_short"]);
  });

  it("fails one entry short of minEntries", () => {
    const t4 = gateThresholds(64);
    const result = passesEvidenceGate(spread(["2026-09-01", "2026-09-04", "2026-09-08"]), t4);
    expect(result).toEqual({ ok: false, reasons: ["too_few_entries"] });
    expect(passesEvidenceGate(spread(["2026-09-01", "2026-09-04", "2026-09-06", "2026-09-08"]), t4).ok).toBe(true);
  });

  it("fails two distinct days and passes three", () => {
    const twoDays = spread(["2026-09-01", "2026-09-01", "2026-09-08", "2026-09-08"]);
    expect(passesEvidenceGate(twoDays, t3)).toEqual({ ok: false, reasons: ["too_few_days"] });
    const threeDays = spread(["2026-09-01", "2026-09-01", "2026-09-05", "2026-09-08"]);
    expect(passesEvidenceGate(threeDays, t3)).toEqual({ ok: true, reasons: [] });
  });

  // Span is the number of days from the earliest cited day to the latest, exclusive of the first:
  // Sep 1 -> Sep 8 is 7 days and passes; Sep 1 -> Sep 7 is 6 and fails.
  it("fails a 6-day span and passes a 7-day span", () => {
    expect(passesEvidenceGate(spread(["2026-09-01", "2026-09-04", "2026-09-07"]), t3)).toEqual({
      ok: false,
      reasons: ["span_too_short"],
    });
    expect(passesEvidenceGate(spread(["2026-09-01", "2026-09-04", "2026-09-08"]), t3).ok).toBe(true);
  });

  it("measures span across a month and year boundary in UTC days", () => {
    expect(passesEvidenceGate(spread(["2026-12-28", "2026-12-31", "2027-01-04"]), t3).ok).toBe(true);
    expect(passesEvidenceGate(spread(["2026-12-28", "2026-12-31", "2027-01-03"]), t3).reasons).toEqual(["span_too_short"]);
  });

  it("passes when one day supplies exactly half the citations", () => {
    const half = spread(["2026-09-01", "2026-09-01", "2026-09-01", "2026-09-04", "2026-09-06", "2026-09-08"]);
    expect(passesEvidenceGate(half, t3)).toEqual({ ok: true, reasons: [] });
  });

  it("fails when one day supplies more than half", () => {
    const burst = spread(["2026-09-01", "2026-09-01", "2026-09-01", "2026-09-01", "2026-09-04", "2026-09-08"]);
    expect(passesEvidenceGate(burst, t3)).toEqual({ ok: false, reasons: ["burst_dominated"] });
  });

  it("dedupes ids before counting anything", () => {
    const padded = [
      cite("a", "2026-09-01"),
      cite("a", "2026-09-01"),
      cite("b", "2026-09-04"),
      cite("b", "2026-09-04"),
      cite("c", "2026-09-08"),
    ];
    expect(passesEvidenceGate(padded, t3)).toEqual({ ok: true, reasons: [] });
    const onlyTwo = [cite("a", "2026-09-01"), cite("a", "2026-09-04"), cite("b", "2026-09-08")];
    // "a" keeps its first day; the duplicate cannot add a third entry or day.
    expect(passesEvidenceGate(onlyTwo, t3)).toEqual({ ok: false, reasons: ["too_few_entries", "too_few_days"] });
  });

  it("ignores rows whose day is not a YYYY-MM-DD date", () => {
    const rows = [...spread(["2026-09-01", "2026-09-04", "2026-09-08"]), cite("x", "not-a-day"), cite("y", "2026-02-30")];
    expect(passesEvidenceGate(rows, gateThresholds(64)).reasons).toEqual(["too_few_entries"]);
  });

  it("reports every failing reason together", () => {
    const burst = spread(["2026-09-01", "2026-09-01", "2026-09-02"]);
    expect(passesEvidenceGate(burst, gateThresholds(100)).reasons).toEqual([
      "too_few_entries",
      "too_few_days",
      "span_too_short",
      "burst_dominated",
    ]);
  });
});
