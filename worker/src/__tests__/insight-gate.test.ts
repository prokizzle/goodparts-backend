import { describe, expect, it } from "vitest";
import {
  INSIGHT_GATE,
  INSIGHT_LIFECYCLE,
  duplicateTitleRows,
  evidenceJaccard,
  gateThresholds,
  matchCarryForward,
  normalizeInsightTitle,
  passesEvidenceGate,
  type ActiveInsight,
  type CitedEntry,
  type PassingInsight,
} from "../stages/insight-gate.ts";
import { activeTitlesAfter } from "../stages/insight-carry-forward.ts";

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

// GOO-1007: stable insight identity. Synthetic ids, titles and dates only.
describe("INSIGHT_LIFECYCLE", () => {
  it("holds the GOO-1007 constants, apart from INSIGHT_GATE", () => {
    expect(INSIGHT_LIFECYCLE).toEqual({ maxActive: 5, staleDays: 60, minJaccard: 0.5 });
    expect(INSIGHT_GATE).not.toHaveProperty("maxActive");
  });

  it("leaves room for every insight one run may store", () => {
    expect(INSIGHT_GATE.maxInsights).toBeLessThanOrEqual(INSIGHT_LIFECYCLE.maxActive);
  });
});

describe("normalizeInsightTitle", () => {
  it.each([
    ["Rest keeps returning", "rest keeps returning"],
    ["  Rest   keeps\treturning  ", "rest keeps returning"],
    ["Rest keeps returning.", "rest keeps returning"],
    ["Rest, keeps — returning!", "rest keeps returning"],
    ["Rest-keeps-returning", "rest keeps returning"],
    ["You don’t rest", "you don t rest"],
    ["You don't rest", "you don t rest"],
    ["Ｒest keeps returning", "rest keeps returning"],
    ["Rest ✨ keeps returning", "rest keeps returning"],
    ["...", ""],
  ])("%j -> %j", (title, normalized) => {
    expect(normalizeInsightTitle(title)).toBe(normalized);
  });
});

describe("evidenceJaccard", () => {
  it("is |A∩B| / |A∪B| over distinct ids", () => {
    expect(evidenceJaccard(["a", "b", "c"], ["b", "c", "d"])).toBe(0.5);
    expect(evidenceJaccard(["a", "a", "b"], ["a", "b"])).toBe(1);
    expect(evidenceJaccard(["a"], ["b"])).toBe(0);
  });

  it("is 0 for two empty sets", () => {
    expect(evidenceJaccard([], [])).toBe(0);
  });
});

describe("matchCarryForward", () => {
  const NOW = new Date("2026-10-07T12:00:00Z");
  const daysBefore = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
  const active = (over: Partial<ActiveInsight> & { id: string }): ActiveInsight => ({
    title: `Active ${over.id}`,
    entryIds: [],
    priority: 3,
    createdAt: daysBefore(10),
    carriedForwardAt: null,
    newestEvidenceDay: "2026-10-01",
    ...over,
  });
  const pass = (title: string, evidenceIds: string[]): PassingInsight => ({ title, evidenceIds });

  it("updates on exactly 0.5 entry overlap", () => {
    const plan = matchCarryForward(
      [active({ id: "a1", title: "Old words", entryIds: ["e1", "e2", "e3"] })],
      [pass("New words", ["e2", "e3", "e4"])],
      NOW,
    );
    expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
    expect(plan.insert).toEqual([]);
    expect(plan.keep).toEqual([]);
  });

  it("inserts below 0.5 overlap with a different title", () => {
    // 2 shared of 5 distinct: 0.4.
    const plan = matchCarryForward(
      [active({ id: "a1", title: "Old words", entryIds: ["e1", "e2", "e3", "e4"] })],
      [pass("New words", ["e3", "e4", "e5"])],
      NOW,
    );
    expect(plan.update).toEqual([]);
    expect(plan.insert).toEqual([0]);
    expect(plan.keep).toEqual(["a1"]);
  });

  it("inserts just below 0.5 overlap (7 shared of 15 distinct)", () => {
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `e${from + i}`);
    const plan = matchCarryForward(
      [active({ id: "a1", title: "Old words", entryIds: ids(1, 11) })],
      [pass("New words", ids(5, 15))],
      NOW,
    );
    expect(plan.update).toEqual([]);
    expect(plan.insert).toEqual([0]);
  });

  it("updates on an equal normalized title with no shared evidence", () => {
    const plan = matchCarryForward(
      [active({ id: "a1", title: "Rest keeps returning.", entryIds: ["e1", "e2", "e3"] })],
      [pass("rest  keeps returning", ["e7", "e8", "e9"])],
      NOW,
    );
    expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
  });

  it("never title-matches two titles that normalize to nothing", () => {
    const plan = matchCarryForward([active({ id: "a1", title: "...", entryIds: ["e1"] })], [pass("!!!", ["e9"])], NOW);
    expect(plan.update).toEqual([]);
    expect(plan.insert).toEqual([0]);
  });

  it("matches one to one: two passing insights cannot claim one active row", () => {
    const plan = matchCarryForward(
      [active({ id: "a1", title: "Shared", entryIds: ["e1", "e2", "e3"] })],
      [pass("Shared", ["e1", "e2", "e3"]), pass("Other", ["e1", "e2", "e3"])],
      NOW,
    );
    expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
    expect(plan.insert).toEqual([1]);
  });

  it("matches one to one: one passing insight claims only one active row", () => {
    const plan = matchCarryForward(
      [
        active({ id: "a1", title: "Twin", entryIds: ["e1", "e2", "e3"] }),
        active({ id: "a2", title: "Twin", entryIds: ["e1", "e2", "e3"] }),
      ],
      [pass("Twin", ["e1", "e2", "e3"])],
      NOW,
    );
    expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
    // The unmatched twin would repeat the refreshed title: it is expired, not kept.
    expect(plan.keep).toEqual([]);
    expect(plan.expire).toEqual([{ id: "a2", reason: "duplicate" }]);
  });

  it("pairs the highest overlap first", () => {
    const plan = matchCarryForward(
      [
        active({ id: "a-half", title: "Half", entryIds: ["e1", "e2", "e3", "e9"] }),
        active({ id: "a-full", title: "Full", entryIds: ["e1", "e2", "e3"] }),
      ],
      [pass("New", ["e1", "e2", "e3"])],
      NOW,
    );
    expect(plan.update).toEqual([{ activeId: "a-full", passingIndex: 0 }]);
    expect(plan.keep).toEqual(["a-half"]);
  });

  it("prefers higher overlap over an equal title", () => {
    // a1 matches only by title (overlap 0); a2 has full overlap under another title.
    const plan = matchCarryForward(
      [
        active({ id: "a1", title: "Same", entryIds: ["e7", "e8", "e9"] }),
        active({ id: "a2", title: "Other", entryIds: ["e1", "e2", "e3"] }),
      ],
      [pass("Same", ["e1", "e2", "e3"])],
      NOW,
    );
    expect(plan.update).toEqual([{ activeId: "a2", passingIndex: 0 }]);
    // a2 now carries the title "Same", so a1 would repeat it: expired as a duplicate, not kept.
    expect(plan.keep).toEqual([]);
    expect(plan.expire).toEqual([{ id: "a1", reason: "duplicate" }]);
  });

  describe("duplicate titles (the active set never names one title twice)", () => {
    it("stores only the first of two passing insights with equal normalized titles", () => {
      const plan = matchCarryForward([], [pass("Rest keeps returning", ["e1"]), pass("rest keeps returning.", ["e9"])], NOW);
      expect(plan.insert).toEqual([0]);
      expect(plan.skipped).toEqual([1]);
    });

    it("keeps the most recently carried forward of two untouched rows with equal titles", () => {
      const rows = [
        active({ id: "a1", title: "Rest keeps returning", carriedForwardAt: daysBefore(3) }),
        active({ id: "a2", title: "Rest, keeps returning!", carriedForwardAt: daysBefore(1) }),
        active({ id: "a3", title: "Something else" }),
      ];
      const plan = matchCarryForward(rows, [pass("Unrelated", ["z1"])], NOW);
      expect(plan.keep).toEqual(["a2", "a3"]);
      expect(plan.expire).toEqual([{ id: "a1", reason: "duplicate" }]);
    });

    describe("duplicateTitleRows (the run where nothing passed)", () => {
      it("expires all but the most recently carried forward row of each title, and nothing else", () => {
        const rows = [
          active({ id: "a1", title: "Rest keeps returning", carriedForwardAt: daysBefore(3) }),
          active({ id: "a2", title: "Rest, keeps returning!", carriedForwardAt: daysBefore(1) }),
          active({ id: "a3", title: "rest keeps returning.", carriedForwardAt: daysBefore(2) }),
          active({ id: "a4", title: "Something else", carriedForwardAt: daysBefore(400) }),
        ];
        expect([...duplicateTitleRows(rows)].sort()).toEqual(["a1", "a3"]);
      });

      it("expires nothing when every title is distinct, stale rows included", () => {
        const rows = [
          active({ id: "a1", title: "Long ago", carriedForwardAt: daysBefore(400) }),
          active({ id: "a2", title: "..." }),
          active({ id: "a3", title: "!!!" }),
        ];
        expect(duplicateTitleRows(rows).size).toBe(0);
      });
    });

    it("expires duplicates before counting the cap, and leaves every stored and kept title distinct", () => {
      const rows = [1, 2, 3, 4, 5].map((i) =>
        active({ id: `a${i}`, title: i === 5 ? "Rest" : `Kept ${i}`, entryIds: [`k${i}`], carriedForwardAt: daysBefore(10 + i) }),
      );
      const passing = [pass("Rest", ["k1"])];
      const plan = matchCarryForward(rows, passing, NOW);
      // Jaccard 1 against a1 beats the title-equal a5; a1 is retitled "Rest", so a5 goes.
      expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
      expect(plan.expire).toEqual([{ id: "a5", reason: "duplicate" }]);
      expect(plan.keep).toEqual(["a2", "a3", "a4"]);
      const stored = rows.map((r) => ({ ...r, storedTitle: r.title }));
      const titles = activeTitlesAfter(plan, stored, passing).map(normalizeInsightTitle);
      expect(new Set(titles).size).toBe(titles.length);
    });

    it("names kept survivors by their stored plaintext title, never the opened one the plan matched on", () => {
      // GOO-1120: `title` is the opened title the plan decides on; key_insights is a plaintext
      // column, so a kept survivor is named by `storedTitle`. Passing titles are model output.
      const rows = [
        active({ id: "a1", title: "Opened match", entryIds: ["m1"], carriedForwardAt: daysBefore(3) }),
        active({ id: "a2", title: "Opened kept", entryIds: ["k2"], carriedForwardAt: daysBefore(4) }),
      ];
      const passing = [pass("Opened match", ["m1"])];
      const plan = matchCarryForward(rows, passing, NOW);
      expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
      expect(plan.keep).toEqual(["a2"]);
      const stored = rows.map((r) => ({ ...r, storedTitle: `stored ${r.id}` }));
      expect(activeTitlesAfter(plan, stored, passing)).toEqual(["Opened match", "stored a2"]);
    });

    it("compares titles that normalize to nothing by their raw text", () => {
      const plan = matchCarryForward(
        [active({ id: "a1", title: "...", carriedForwardAt: daysBefore(2) }), active({ id: "a2", title: "!!!" })],
        [],
        NOW,
      );
      expect(plan.keep).toEqual(["a1", "a2"]);
      expect(plan.expire).toEqual([]);
    });
  });

  it("on equal overlap prefers the equal title, then the oldest row, then the lowest id", () => {
    const evidence = ["e1", "e2", "e3"];
    const titled = matchCarryForward(
      [active({ id: "a1", title: "Other", entryIds: evidence }), active({ id: "a2", title: "Same", entryIds: evidence })],
      [pass("Same", evidence)],
      NOW,
    );
    expect(titled.update).toEqual([{ activeId: "a2", passingIndex: 0 }]);

    const oldest = matchCarryForward(
      [
        active({ id: "a1", title: "X", entryIds: evidence, createdAt: daysBefore(5) }),
        active({ id: "a2", title: "Y", entryIds: evidence, createdAt: daysBefore(9) }),
      ],
      [pass("Z", evidence)],
      NOW,
    );
    expect(oldest.update).toEqual([{ activeId: "a2", passingIndex: 0 }]);

    const byId = matchCarryForward(
      [active({ id: "a2", title: "X", entryIds: evidence }), active({ id: "a1", title: "Y", entryIds: evidence })],
      [pass("Z", evidence)],
      NOW,
    );
    expect(byId.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
  });

  it("on a tie between passing insights pairs the earlier one", () => {
    const evidence = ["e1", "e2", "e3"];
    const plan = matchCarryForward([active({ id: "a1", entryIds: evidence })], [pass("P", evidence), pass("Q", evidence)], NOW);
    expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
    expect(plan.insert).toEqual([1]);
  });

  describe("staleness (unmatched rows only)", () => {
    const old = (over: Partial<ActiveInsight>) => active({ id: "a1", title: "Old", entryIds: ["e1"], ...over });

    // NOW is 2026-10-07: 2026-08-08 is exactly 60 UTC days before it, 2026-08-07 is 61.
    it("expires a row not carried forward for exactly 60 days whose newest evidence is more than 60 days old", () => {
      const plan = matchCarryForward([old({ createdAt: daysBefore(60), newestEvidenceDay: "2026-08-07" })], [], NOW);
      expect(plan.expire).toEqual([{ id: "a1", reason: "stale" }]);
      expect(plan.keep).toEqual([]);
    });

    it("keeps a row last carried forward a minute under 60 days ago, however old its evidence", () => {
      const lastMinute = new Date(daysBefore(60).getTime() + 60_000);
      const plan = matchCarryForward([old({ createdAt: lastMinute, newestEvidenceDay: "2026-08-07" })], [], NOW);
      expect(plan.expire).toEqual([]);
      expect(plan.keep).toEqual(["a1"]);
    });

    it("keeps a row whose newest evidence is exactly 60 days old, however long since it was carried", () => {
      const plan = matchCarryForward([old({ createdAt: daysBefore(90), newestEvidenceDay: "2026-08-08" })], [], NOW);
      expect(plan.expire).toEqual([]);
      expect(plan.keep).toEqual(["a1"]);
    });

    it("reads the last carry-forward before created_at", () => {
      const carried = matchCarryForward(
        [old({ createdAt: daysBefore(200), carriedForwardAt: daysBefore(30), newestEvidenceDay: "2026-01-01" })],
        [],
        NOW,
      );
      expect(carried.expire).toEqual([]);
      const lapsed = matchCarryForward(
        [old({ createdAt: daysBefore(200), carriedForwardAt: daysBefore(61), newestEvidenceDay: "2026-01-01" })],
        [],
        NOW,
      );
      expect(lapsed.expire).toEqual([{ id: "a1", reason: "stale" }]);
    });

    it("treats a row with no readable evidence day as having old evidence", () => {
      expect(matchCarryForward([old({ createdAt: daysBefore(61), newestEvidenceDay: null })], [], NOW).expire).toHaveLength(1);
      expect(matchCarryForward([old({ createdAt: daysBefore(61), newestEvidenceDay: "nope" })], [], NOW).expire).toHaveLength(1);
    });

    it("never expires a row this run carries forward, however old", () => {
      const plan = matchCarryForward(
        [old({ title: "Same", createdAt: daysBefore(400), newestEvidenceDay: "2025-01-01" })],
        [pass("Same", ["e9"])],
        NOW,
      );
      expect(plan.update).toEqual([{ activeId: "a1", passingIndex: 0 }]);
      expect(plan.expire).toEqual([]);
    });
  });

  describe("the cap of five active insights", () => {
    const five = () =>
      [1, 2, 3, 4, 5].map((i) =>
        active({ id: `a${i}`, title: `Kept ${i}`, entryIds: [`k${i}`], carriedForwardAt: daysBefore(10 + i) }),
      );

    it("keeps five untouched rows when nothing is new", () => {
      const plan = matchCarryForward(five(), [], NOW);
      expect(plan.keep).toEqual(["a1", "a2", "a3", "a4", "a5"]);
      expect(plan.expire).toEqual([]);
    });

    it("expires the least recently carried forward rows to make room for inserts", () => {
      const plan = matchCarryForward(five(), [pass("New 1", ["n1"]), pass("New 2", ["n2"])], NOW);
      expect(plan.insert).toEqual([0, 1]);
      expect(plan.expire).toEqual([
        { id: "a5", reason: "over_cap" },
        { id: "a4", reason: "over_cap" },
      ]);
      expect(plan.keep).toEqual(["a1", "a2", "a3"]);
    });

    it("counts updated rows toward the cap without expiring them", () => {
      const rows = five();
      const plan = matchCarryForward(rows, [pass("Kept 5", ["x"]), pass("New", ["n1"])], NOW);
      expect(plan.update).toEqual([{ activeId: "a5", passingIndex: 0 }]);
      expect(plan.insert).toEqual([1]);
      expect(plan.expire).toEqual([{ id: "a4", reason: "over_cap" }]);
    });

    it("breaks a cap tie by the oldest newest evidence, then the lowest priority, then the id", () => {
      const same = daysBefore(20);
      const rows = [
        active({ id: "a1", carriedForwardAt: same, newestEvidenceDay: "2026-09-01", priority: 1 }),
        active({ id: "a2", carriedForwardAt: same, newestEvidenceDay: "2026-08-01", priority: 5 }),
        active({ id: "a3", carriedForwardAt: same, newestEvidenceDay: "2026-09-01", priority: 4 }),
        active({ id: "a4", carriedForwardAt: same, newestEvidenceDay: "2026-09-01", priority: 1 }),
        active({ id: "a5", carriedForwardAt: daysBefore(1), newestEvidenceDay: "2026-09-01", priority: 1 }),
      ];
      const plan = matchCarryForward(rows, [pass("N1", ["n1"]), pass("N2", ["n2"]), pass("N3", ["n3"])], NOW);
      expect(plan.expire.map((e) => e.id)).toEqual(["a2", "a1", "a4"]);
      expect(plan.keep).toEqual(["a3", "a5"]);
    });

    it("counts stale expiries before over-cap ones", () => {
      const rows = five();
      rows[0] = active({ id: "a1", createdAt: daysBefore(90), newestEvidenceDay: "2026-06-01" });
      const plan = matchCarryForward(rows, [pass("New", ["n1"])], NOW);
      expect(plan.expire).toEqual([{ id: "a1", reason: "stale" }]);
      expect(plan.keep).toEqual(["a2", "a3", "a4", "a5"]);
    });

    it("never stores more new insights than the cap allows (unreachable while maxInsights < maxActive)", () => {
      const passing = Array.from({ length: 7 }, (_, i) => pass(`N${i}`, [`n${i}`]));
      const plan = matchCarryForward([], passing, NOW);
      expect(plan.insert).toEqual([0, 1, 2, 3, 4]);
      expect(plan.skipped).toEqual([5, 6]);
    });
  });
});
