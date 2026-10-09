import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SYNTHESIS_CADENCE,
  cadenceDecision,
  cadenceLogLine,
  isEligible,
  isMemoryStale,
  isSynthesisDue,
  newTakesSince,
  newTakesThreshold,
  type SynthesisStats,
} from "../stages/insight-gate.ts";

/**
 * GOO-1006 (PR 2 of GOO-1004): synthesis runs on a cadence, not on every upload. Pure: the stats
 * and the clock are handed in. Synthetic dates and counts only.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-10-08T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

/** An eligible account last synthesized 2 days ago at 60 takes, with one active insight. */
const stats = (over: Partial<SynthesisStats> = {}): SynthesisStats => ({
  takeCount: 64,
  distinctDays: 30,
  firstDay: "2026-07-06",
  lastDay: "2026-10-08",
  activeInsights: 1,
  synthesizedAt: ago(2 * DAY),
  synthesizedTakeCount: 60,
  takesCreatedSince: 0,
  lastExpiredAt: null,
  readAt: NOW.toISOString(),
  ...over,
});

describe("SYNTHESIS_CADENCE", () => {
  it("holds the GOO-1006 constants", () => {
    expect(SYNTHESIS_CADENCE).toEqual({
      eligibility: { minTakes: 6, minDistinctDays: 3, minSpanDays: 7 },
      minHoursBetween: 24,
      newTakesPct: 0.05,
      newTakesFloor: 3,
      staleDays: 7,
      minNewTakes: 1,
    });
  });
});

describe("isEligible (cold start)", () => {
  const cold = (over: Partial<SynthesisStats>) =>
    stats({ takeCount: 6, distinctDays: 3, firstDay: "2026-09-01", lastDay: "2026-09-08", ...over });

  it("accepts exactly 6 takes on 3 days spanning 7 days", () => {
    expect(isEligible(cold({}))).toBe(true);
  });

  it("rejects 5 takes", () => {
    expect(isEligible(cold({ takeCount: 5 }))).toBe(false);
  });

  it("rejects 2 distinct days", () => {
    expect(isEligible(cold({ distinctDays: 2 }))).toBe(false);
  });

  it("rejects a 6-day span and accepts a longer one", () => {
    expect(isEligible(cold({ lastDay: "2026-09-07" }))).toBe(false);
    expect(isEligible(cold({ lastDay: "2026-09-30" }))).toBe(true);
  });

  it("rejects an account with no takes (null days) or malformed days", () => {
    expect(isEligible(cold({ takeCount: 0, distinctDays: 0, firstDay: null, lastDay: null }))).toBe(false);
    expect(isEligible(cold({ firstDay: "2026-02-30" }))).toBe(false);
  });

  it("makes an ineligible account skipped_ineligible however long ago it ran", () => {
    const d = cadenceDecision(cold({ takeCount: 5, synthesizedAt: null, synthesizedTakeCount: null }), NOW);
    expect(d.outcome).toBe("skipped_ineligible");
    expect(d.reason).toBe("cold_start");
    expect(isSynthesisDue(cold({ takeCount: 5, synthesizedAt: null }), NOW)).toBe(false);
  });
});

describe("newTakesSince", () => {
  it("is N minus the count stored at the last run", () => {
    expect(newTakesSince(stats({ takeCount: 64, synthesizedTakeCount: 60 }))).toBe(4);
  });

  it("is N when no count was stored", () => {
    expect(newTakesSince(stats({ takeCount: 9, synthesizedTakeCount: null }))).toBe(9);
  });

  it("clamps at 0 when deletions took N below the stored count", () => {
    expect(newTakesSince(stats({ takeCount: 50, synthesizedTakeCount: 60 }))).toBe(0);
  });

  it("still counts a take created since the last run when a deletion cancels it out of N", () => {
    // Stored 20; one take deleted (19), one uploaded (20): N minus stored says 0, but 1 is new.
    expect(newTakesSince(stats({ takeCount: 20, synthesizedTakeCount: 20, takesCreatedSince: 1 }))).toBe(1);
  });

  it("takes the larger of the two lower bounds", () => {
    // A take created before the run but enriched after it is only in N minus stored.
    expect(newTakesSince(stats({ takeCount: 64, synthesizedTakeCount: 60, takesCreatedSince: 1 }))).toBe(4);
    // A bulk delete of 3 and 4 uploads: N minus stored is 1, created since is 4.
    expect(newTakesSince(stats({ takeCount: 61, synthesizedTakeCount: 60, takesCreatedSince: 4 }))).toBe(4);
  });

  it("reads a junk created-since count as 0", () => {
    expect(newTakesSince(stats({ takeCount: 60, synthesizedTakeCount: 60, takesCreatedSince: Number.NaN }))).toBe(0);
    expect(newTakesSince(stats({ takeCount: 60, synthesizedTakeCount: 60, takesCreatedSince: -2 }))).toBe(0);
  });
});

// GOO-1006 review: why the stamp keeps the stored (synthesized_at, count) pair whole. Run A reads
// N=10; a deletion of 3 and an upload make run B read N=8; B commits at tB; take X is uploaded
// during A's model call; A commits last at tA > tX. The next due check reads N=9.
describe("the stamp's pair after an out-of-order commit", () => {
  const tB = ago(2 * HOUR);
  const tX = ago(HOUR + HOUR / 2); // X's created_at, after B's stamp, before A's
  const tA = ago(HOUR);
  const statsWithPair = (pair: { at: Date; count: number }) =>
    stats({
      takeCount: 9,
      synthesizedAt: pair.at,
      synthesizedTakeCount: pair.count,
      // Enriched takes created after the stored synthesized_at: X only when the pair is B's.
      takesCreatedSince: tX > pair.at ? 1 : 0,
    });

  it("B's pair (tB, 8) counts X, the take neither run saw", () => {
    expect(newTakesSince(statsWithPair({ at: tB, count: 8 }))).toBe(1);
  });

  it("A's timestamp with the larger count (tA, max(10, 8)) would hide X", () => {
    expect(newTakesSince(statsWithPair({ at: tA, count: 10 }))).toBe(0);
  });

  it("the original overlap: A read 10, B read 11 and committed first; B's pair counts no take twice", () => {
    expect(newTakesSince(stats({ takeCount: 11, synthesizedAt: tB, synthesizedTakeCount: 11, takesCreatedSince: 0 }))).toBe(0);
  });
});

describe("newTakesThreshold = max(3, ceil(5% of N))", () => {
  it.each([
    [6, 3],
    [20, 3],
    [60, 3],
    [61, 4],
    [80, 4],
    [81, 5],
    [100, 5],
    [101, 6],
    [400, 20],
  ])("N=%i needs %i new takes", (n, want) => {
    expect(newTakesThreshold(n)).toBe(want);
  });

  it("gives the floor for a non-finite or negative N", () => {
    expect(newTakesThreshold(Number.NaN)).toBe(3);
    expect(newTakesThreshold(-5)).toBe(3);
  });
});

describe("the 24h floor", () => {
  // 4 new takes at N=64 meets the threshold (4), so only the clock decides.
  it("is not due just under 24h", () => {
    const d = cadenceDecision(stats({ synthesizedAt: ago(24 * HOUR - 1) }), NOW);
    expect(d).toMatchObject({ outcome: "skipped_cadence", reason: "too_soon" });
  });

  it("is due at exactly 24h", () => {
    expect(cadenceDecision(stats({ synthesizedAt: ago(24 * HOUR) }), NOW)).toMatchObject({
      outcome: "due",
      reason: "new_takes",
    });
  });

  it("is due just over 24h", () => {
    expect(isSynthesisDue(stats({ synthesizedAt: ago(24 * HOUR + 1) }), NOW)).toBe(true);
  });

  it("treats a synthesized_at in the future (clock skew) as too soon", () => {
    expect(cadenceDecision(stats({ synthesizedAt: new Date(NOW.getTime() + HOUR) }), NOW).reason).toBe("too_soon");
  });
});

describe("the new-takes threshold after 24h", () => {
  it("N=60: 2 new takes are not enough, 3 are", () => {
    expect(cadenceDecision(stats({ takeCount: 60, synthesizedTakeCount: 58 }), NOW)).toMatchObject({
      outcome: "skipped_cadence",
      reason: "too_few_new_takes",
      threshold: 3,
      newTakes: 2,
    });
    expect(isSynthesisDue(stats({ takeCount: 60, synthesizedTakeCount: 57 }), NOW)).toBe(true);
  });

  it("N=61 (ceil 3.05 = 4): 3 new takes are not enough, 4 are", () => {
    expect(isSynthesisDue(stats({ takeCount: 61, synthesizedTakeCount: 58 }), NOW)).toBe(false);
    expect(isSynthesisDue(stats({ takeCount: 61, synthesizedTakeCount: 57 }), NOW)).toBe(true);
  });

  it("N=81 (ceil 4.05 = 5): 4 are not enough, 5 are", () => {
    expect(isSynthesisDue(stats({ takeCount: 81, synthesizedTakeCount: 77 }), NOW)).toBe(false);
    expect(isSynthesisDue(stats({ takeCount: 81, synthesizedTakeCount: 76 }), NOW)).toBe(true);
  });

  it("N=20 (5% is 1): the floor of 3 still applies", () => {
    expect(isSynthesisDue(stats({ takeCount: 20, synthesizedTakeCount: 18 }), NOW)).toBe(false);
    expect(isSynthesisDue(stats({ takeCount: 20, synthesizedTakeCount: 17 }), NOW)).toBe(true);
  });
});

describe("7 days and at least 1 new take", () => {
  const one = { takeCount: 64, synthesizedTakeCount: 63 };

  it("is due at exactly 7 days with 1 new take", () => {
    expect(cadenceDecision(stats({ ...one, synthesizedAt: ago(7 * DAY) }), NOW)).toMatchObject({
      outcome: "due",
      reason: "stale",
    });
  });

  it("is not due just under 7 days with 1 new take", () => {
    expect(cadenceDecision(stats({ ...one, synthesizedAt: ago(7 * DAY - 1) }), NOW)).toMatchObject({
      outcome: "skipped_cadence",
      reason: "too_few_new_takes",
    });
  });

  it("is not due after 30 days with no new take", () => {
    expect(cadenceDecision(stats({ takeCount: 64, synthesizedTakeCount: 64, synthesizedAt: ago(30 * DAY) }), NOW)).toMatchObject({
      outcome: "skipped_cadence",
      reason: "no_new_takes",
    });
  });
});

describe("overrides: run immediately, given at least 1 new take", () => {
  it("a null synthesized_at is due at once (first eligible run, post-migration)", () => {
    expect(cadenceDecision(stats({ synthesizedAt: null, synthesizedTakeCount: null }), NOW)).toMatchObject({
      outcome: "due",
      reason: "first_run",
      newTakes: 64,
    });
  });

  it("a null synthesized_at with no new take is not due", () => {
    expect(cadenceDecision(stats({ synthesizedAt: null, takeCount: 64, synthesizedTakeCount: 64 }), NOW)).toMatchObject({
      outcome: "skipped_cadence",
      reason: "no_new_takes",
    });
  });

  it("0 active insights after insights expired since the last run is due inside 24h", () => {
    const d = cadenceDecision(
      stats({ activeInsights: 0, synthesizedAt: ago(HOUR), synthesizedTakeCount: 63, lastExpiredAt: ago(HOUR / 2) }),
      NOW,
    );
    expect(d).toMatchObject({ outcome: "due", reason: "insights_expired" });
  });

  it("the 0-active override still needs at least 1 new take", () => {
    const d = cadenceDecision(
      stats({ activeInsights: 0, synthesizedAt: ago(HOUR), synthesizedTakeCount: 64, lastExpiredAt: ago(HOUR / 2) }),
      NOW,
    );
    expect(d).toMatchObject({ outcome: "skipped_cadence", reason: "no_new_takes" });
  });

  it("a deleted cited take that expired the set is refilled on the next upload, not one later", () => {
    // Stored 20 at the last run. The user deletes a cited take (N 19), the evidence floor expires
    // the only insight, then they upload one take (N 20 again): N minus stored is 0, 1 is new.
    const d = cadenceDecision(
      stats({
        takeCount: 20,
        synthesizedTakeCount: 20,
        takesCreatedSince: 1,
        activeInsights: 0,
        synthesizedAt: ago(HOUR),
        lastExpiredAt: ago(HOUR / 2),
      }),
      NOW,
    );
    expect(d).toMatchObject({ outcome: "due", reason: "insights_expired", newTakes: 1 });
  });

  it("the deletion with no upload since is still not due (the override needs a new take)", () => {
    const d = cadenceDecision(
      stats({
        takeCount: 19,
        synthesizedTakeCount: 20,
        takesCreatedSince: 0,
        activeInsights: 0,
        synthesizedAt: ago(HOUR),
        lastExpiredAt: ago(HOUR / 2),
      }),
      NOW,
    );
    expect(d).toMatchObject({ outcome: "skipped_cadence", reason: "no_new_takes" });
  });

  it("the 7-day path is not blocked by a deletion either", () => {
    const d = cadenceDecision(
      stats({ takeCount: 60, synthesizedTakeCount: 60, takesCreatedSince: 1, synthesizedAt: ago(8 * DAY) }),
      NOW,
    );
    expect(d).toMatchObject({ outcome: "due", reason: "stale", newTakes: 1 });
  });

  it("0 active insights because the last run stored none follows the normal cadence", () => {
    // Otherwise an account whose insights never pass the gate would run on every upload.
    const quiet = stats({ activeInsights: 0, synthesizedAt: ago(HOUR), synthesizedTakeCount: 63, lastExpiredAt: null });
    expect(cadenceDecision(quiet, NOW)).toMatchObject({ outcome: "skipped_cadence", reason: "too_soon" });
    const expiredBefore = { ...quiet, lastExpiredAt: ago(2 * HOUR) };
    expect(cadenceDecision(expiredBefore, NOW).reason).toBe("too_soon");
  });

  it.each([1, 5, 23])("after a 0-pass run, an upload %dh later with 0 active and no expiry is not due", (hours) => {
    // The 0-pass run stamped synthesized_at and stored nothing; each upload since adds one take.
    const d = cadenceDecision(
      stats({ activeInsights: 0, synthesizedAt: ago(hours * HOUR), synthesizedTakeCount: 60, takeCount: 61, lastExpiredAt: null }),
      NOW,
    );
    expect(d).toMatchObject({ outcome: "skipped_cadence", reason: "too_soon" });
  });

  it("an expiry at the same instant as the last run does not count as after it", () => {
    const at = ago(HOUR);
    expect(
      cadenceDecision(stats({ activeInsights: 0, synthesizedAt: at, synthesizedTakeCount: 63, lastExpiredAt: new Date(at) }), NOW).reason,
    ).toBe("too_soon");
  });

  it("an expiry does not override while insights are still active", () => {
    expect(
      cadenceDecision(stats({ activeInsights: 2, synthesizedAt: ago(HOUR), synthesizedTakeCount: 63, lastExpiredAt: ago(HOUR / 2) }), NOW)
        .reason,
    ).toBe("too_soon");
  });
});

describe("cadenceLogLine", () => {
  // GOO-1006 review: one greppable line per run decision. Content-free: counts and codes, and the
  // account only as a short sha256 prefix of its id, never the id itself.
  const UID = "00000000-0000-4000-8000-00000000c0de";
  const UID_HASH = createHash("sha256").update(UID).digest("hex").slice(0, 12);

  it("is one JSON line with the stage, outcome, reason, hashed account and counts", () => {
    const s = stats({ synthesizedAt: ago(30 * HOUR) });
    const line = cadenceLogLine(cadenceDecision(s, NOW), s, UID);
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({
      event: "insight_cadence",
      stage: "synthesize_memory",
      outcome: "ran",
      reason: "new_takes",
      userHash: UID_HASH,
      takeCount: 64,
      distinctDays: 30,
      spanDays: 94,
      newTakes: 4,
      threshold: 4,
      hoursSince: 30,
      activeInsights: 1,
    });
  });

  it.each([
    ["cold start", stats({ takeCount: 5 }), "skipped_ineligible", "cold_start"],
    ["inside 24h", stats({ synthesizedAt: ago(HOUR) }), "skipped_cadence", "too_soon"],
    ["no new take", stats({ synthesizedTakeCount: 64 }), "skipped_cadence", "no_new_takes"],
  ])("logs a skip (%s) with its outcome and reason", (_label, s, outcome, reason) => {
    expect(JSON.parse(cadenceLogLine(cadenceDecision(s, NOW), s, UID))).toMatchObject({
      event: "insight_cadence",
      stage: "synthesize_memory",
      outcome,
      reason,
      userHash: UID_HASH,
    });
  });

  it("never carries the raw user id", () => {
    const s = stats({ takeCount: 5 });
    const line = cadenceLogLine(cadenceDecision(s, NOW), s, UID);
    expect(line).not.toContain(UID);
    expect(line).not.toContain(UID.replace(/-/g, ""));
    expect(JSON.parse(line).userHash).toMatch(/^[0-9a-f]{12}$/);
  });

  it("logs userHash none when there is no user id", () => {
    const s = stats({});
    expect(JSON.parse(cadenceLogLine(cadenceDecision(s, NOW), s, "")).userHash).toBe("none");
  });

  it("reports null hours and span when there is no last run and no takes", () => {
    const s = stats({ takeCount: 0, distinctDays: 0, firstDay: null, lastDay: null, synthesizedAt: null, synthesizedTakeCount: null });
    const parsed = JSON.parse(cadenceLogLine(cadenceDecision(s, NOW), s, UID));
    expect(parsed).toMatchObject({ outcome: "skipped_ineligible", hoursSince: null, spanDays: null });
  });
});

describe("a delete's stale mark (GOO-1040)", () => {
  // delete_entry clears the memory, stamps stale_since and lowers the take count, so the stored
  // count can sit above the new one and the new-take check would skip the rebuild for good.
  const afterDelete = (over: Partial<SynthesisStats> = {}) =>
    stats({ takeCount: 59, synthesizedTakeCount: 60, staleSince: ago(HOUR), ...over });

  it("is due as content_removed with no new take, however recent the last run", () => {
    expect(cadenceDecision(afterDelete({ synthesizedAt: ago(2 * HOUR) }), NOW)).toMatchObject({
      outcome: "due",
      reason: "content_removed",
    });
  });

  it("is due when the account was never synthesized and is stale", () => {
    expect(isMemoryStale(afterDelete({ synthesizedAt: null }))).toBe(true);
  });

  it("a run that read after the delete clears it", () => {
    expect(isMemoryStale(afterDelete({ synthesizedAt: ago(HOUR / 2) }))).toBe(false);
    expect(cadenceDecision(afterDelete({ synthesizedAt: ago(HOUR / 2) }), NOW).reason).not.toBe("content_removed");
  });

  it("never below eligibility: the memory stays as delete_entry cleared it", () => {
    expect(cadenceDecision(afterDelete({ takeCount: 2, distinctDays: 2, firstDay: "2026-10-07" }), NOW).outcome).toBe(
      "skipped_ineligible",
    );
  });

  it("no stale mark reads as before", () => {
    expect(isMemoryStale(stats())).toBe(false);
    expect(isMemoryStale(stats({ staleSince: null }))).toBe(false);
  });
});
