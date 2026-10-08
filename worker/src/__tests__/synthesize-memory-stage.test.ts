import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { synthesizeMemoryStage } from "../stages/synthesize-memory.ts";
import type { StageContext } from "../stages/types.ts";

const sqlMock = sql as unknown as Mock;

const context = (transcript: string): StageContext => ({
  entryId: "entry",
  userId: "owner",
  transcript,
  cleanedTranscript: null,
});

/** GOO-1006: an eligible account never synthesized on the cadence, so the run is due. */
const DUE_STATS = {
  take_count: 12,
  distinct_days: 6,
  first_day: "2026-09-01",
  last_day: "2026-10-01",
  active_insights: 0,
  synthesized_at: null,
  synthesized_take_count: null,
  last_expired_at: null,
};
const routeStats = (text: string) => (text.includes("as take_count") ? [DUE_STATS] : null);

beforeEach(() => {
  vi.clearAllMocks();
  sqlMock.mockImplementation(async (strings: TemplateStringsArray) => routeStats(strings.join("?")) ?? []);
  (sqlMock as Mock & { begin: Mock }).begin = vi.fn(async (transaction: (tx: Mock) => Promise<void>) => transaction(vi.fn().mockResolvedValue([])));
  vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "ordinary", insights: [{ title: "unsafe", body: "unsafe" }] }));
});

describe("synthesizeMemoryStage crisis routing", () => {
  it("passes crisis mode to the prompt and does not persist model reflection", async () => {
    await synthesizeMemoryStage.run(context("I want to die"));

    expect(vi.mocked(chat)).toHaveBeenCalledOnce();
    expect(vi.mocked(chat).mock.calls[0]![0].user).toContain("REFLECTION MODE:");
    expect(vi.mocked(chat).mock.calls[0]![0].user).toContain("crisis-safe posture");
    expect(sqlMock.mock.calls.some((call) => String(call[0]).includes("insert into public.memory"))).toBe(false);
    // GOO-1006: a crisis run writes nothing at all, the cadence bump included.
    expect((sqlMock as Mock & { begin: Mock }).begin).not.toHaveBeenCalled();
  });

  // GOO-1006: the cadence runs before chat(). Skipping a crisis entry's run changes nothing a user
  // sees: a crisis run's reply is discarded and nothing is written either way. The safety
  // behaviour lives in analyze and reflect-entry, which the cadence does not touch.
  it("makes no model call for a crisis entry when the account is not due", async () => {
    sqlMock.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("?").includes("as take_count")
        ? [{ ...DUE_STATS, synthesized_at: new Date(), synthesized_take_count: 11, active_insights: 2 }]
        : []);
    await synthesizeMemoryStage.run(context("I want to die"));

    expect(vi.mocked(chat)).not.toHaveBeenCalled();
    expect((sqlMock as Mock & { begin: Mock }).begin).not.toHaveBeenCalled();
  });

  it("uses crisis-safe reflection when the current summary contains crisis language", async () => {
    const nonCrisis = context("I felt tense before work");
    nonCrisis.analysis = {
      title: null,
      mood: { primary: "tense", score: 5 },
      themes: [],
      summary: "I remembered a friend who wanted to die.",
      parts: [],
    };
    await synthesizeMemoryStage.run(nonCrisis);

    expect(vi.mocked(chat).mock.calls[0]![0].user).toContain("crisis-safe posture");
  });
});

// GOO-927: the latest entry's own written date reaches the prompt, read by retrieval's expression.
describe("synthesizeMemoryStage written date", () => {
  it("dates the latest entry from the database", async () => {
    sqlMock.mockImplementation(async (strings: TemplateStringsArray) =>
      routeStats(strings.join("?")) ??
      (strings.join("?").includes("as written_at") ? [{ written_at: new Date("2026-10-02T14:02:00Z") }] : []));
    await synthesizeMemoryStage.run(context("I felt tense before work"));
    expect(vi.mocked(chat).mock.calls[0]![0].user).toContain("- Written: 2026-10-02");
  });
});

// Copilot on #795: the written-date read is owner-scoped like the summary and recent reads, so an
// entry a claim has moved to another account yields no date instead of crossing owner scopes.
describe("synthesizeMemoryStage written date owner scope", () => {
  it("reads the date only under the run's own user", async () => {
    sqlMock.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      const stats = routeStats(text);
      if (stats) return stats;
      if (!text.includes("as written_at")) return [];
      // The entry now belongs to someone else: a read scoped to "owner" finds nothing.
      return text.includes("user_id =") && values.includes("owner") ? [] : [{ written_at: "2026-10-02T14:02:00Z" }];
    });
    await synthesizeMemoryStage.run(context("I felt tense before work"));
    const user = vi.mocked(chat).mock.calls[0]![0].user;
    expect(user).not.toContain("- Written: 2026-10-02");
    expect(user).toContain("- Written: no date");
  });
});
