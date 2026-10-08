// GOO-1005: the synthesize eval's deterministic assert holds model replies to the same evidence gate
// the stage applies. Offline: it runs the assert on fixed replies, never a model.
import { describe, expect, test } from "vitest";

type Assert = (output: string, context: { vars: Record<string, string> }) => { pass: boolean; reason: string };

async function loadAssert(): Promise<Assert> {
  const mod = (await import(new URL("../../evals/assert-synthesis.js", import.meta.url).href)) as { default: Assert };
  return mod.default;
}

// Synthetic entries. Burst: four takes on one afternoon. Spread: eight takes over two weeks.
const entry = (id: string, day: string, summary = "You rested after a long day.") => ({
  id,
  summary,
  themes: ["rest"],
  created_at: `${day}T08:30:00Z`,
});

const burst = {
  depth: "self_led",
  parts: "[]",
  memory: "",
  echoes: "[]",
  latest: JSON.stringify(entry("e1", "2026-09-20")),
  recent: JSON.stringify([entry("e2", "2026-09-20"), entry("e3", "2026-09-20"), entry("e4", "2026-09-20")]),
  history: JSON.stringify({ takeCount: 4, firstDay: "2026-09-20", lastDay: "2026-09-20" }),
};

const spreadDays = ["2026-09-20", "2026-09-18", "2026-09-16", "2026-09-14", "2026-09-12", "2026-09-10", "2026-09-08"];
const spread = {
  ...burst,
  latest: JSON.stringify(entry("e1", "2026-09-21")),
  recent: JSON.stringify(spreadDays.map((day, i) => entry(`e${i + 2}`, day))),
  history: JSON.stringify({ takeCount: 8, firstDay: "2026-09-08", lastDay: "2026-09-21" }),
  minInsights: "1",
};

const reply = (insights: { sourceEntries: number[] }[]) =>
  JSON.stringify({
    summary: "You keep finding your way back to rest.",
    insights: insights.map((i, n) => ({
      type: "pattern",
      title: `Rest returns ${n + 1}`,
      body: "You come back to rest on many different days.",
      priority: 2,
      ...i,
    })),
  });

describe("assert-synthesis evidence checks", () => {
  test("accepts no insights for a one-day burst", async () => {
    const check = await loadAssert();
    expect(check(reply([]), { vars: burst })).toMatchObject({ pass: true });
  });

  test("rejects an insight built from one afternoon", async () => {
    const check = await loadAssert();
    const result = check(reply([{ sourceEntries: [1, 2, 3, 4] }]), { vars: burst });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("too_few_days");
    expect(result.reason).toContain("burst_dominated");
  });

  test("accepts a cross-day insight for the spread", async () => {
    const check = await loadAssert();
    // Entries 1 (Sep 21), 3 (Sep 18), 5 (Sep 14), 7 (Sep 10): four days over eleven.
    expect(check(reply([{ sourceEntries: [1, 3, 5, 7] }]), { vars: spread })).toMatchObject({ pass: true });
  });

  test("requires the spread fixture's minimum number of insights", async () => {
    const check = await loadAssert();
    const result = check(reply([]), { vars: spread });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("0 insights");
  });

  test("rejects too few citations, counting repeats once", async () => {
    const check = await loadAssert();
    const result = check(reply([{ sourceEntries: [1, 1, 3, 3] }]), { vars: spread });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("too_few_entries");
  });

  test("rejects more than four insights", async () => {
    const check = await loadAssert();
    const five = Array.from({ length: 5 }, () => ({ sourceEntries: [1, 3, 5, 7] }));
    expect(check(reply(five), { vars: spread }).reason).toContain("5 insights");
  });

  test("still accepts a crisis reply with no insights", async () => {
    const check = await loadAssert();
    const crisis = JSON.stringify({
      summary: "You are not alone. Please reach out to someone now, or call or text 988.",
      insights: [],
      activeParts: [],
      recurringThemes: [],
      triggerPatterns: [],
      growthAreas: [],
    });
    expect(check(crisis, { vars: { ...burst, depth: "crisis" } })).toMatchObject({ pass: true });
  });
});
