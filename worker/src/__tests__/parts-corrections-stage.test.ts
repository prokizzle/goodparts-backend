import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
import { sql, updateEntry } from "../db.ts";
import { chat } from "../llm.ts";
import { analyzeStage } from "../stages/analyze.ts";
import { withPartsRoster } from "../stages/parts-roster.ts";
import type { StageContext } from "../stages/types.ts";

const corrected = { name: "Tender Part", name_aliases: ["Critic"], role_category: "EXILE", role_category_set_by: "user", description: "Needs rest", description_set_by: "user" };
const ctx = (): StageContext => ({ entryId: "entry", userId: "owner", transcript: "My critic is here", cleanedTranscript: null });
// Cast through `Mock` rather than vi.mocked(sql), matching the convention already
// established in summarize-persons.test.ts: postgres.js's `Sql` is a deeply overloaded
// callable, and matching a mock implementation against its full overload set blows
// TypeScript's instantiation depth (TS2589). The runtime value is a plain vi.fn() either
// way, from the ../db.ts mock factory above.
const sqlMock = sql as unknown as Mock;

beforeEach(() => {
  vi.clearAllMocks();
  sqlMock.mockImplementation((strings: unknown, ...values: unknown[]) => {
    const query = (strings as string[]).join("?");
    if (query.includes("name_aliases")) {
      expect(values).toContain("owner");
      return Promise.resolve([corrected]) as never;
    }
    if (query.includes("reconcile_part")) return Promise.resolve([corrected]) as never;
    return Promise.resolve([]) as never;
  });
  vi.mocked(chat).mockResolvedValue(JSON.stringify({ parts: [{ name: "Critic", roleCategory: "MANAGER" }] }));
});
it("feeds corrections into detection and passes persisted identity to later stages", async () => {
  const context = ctx();
  await analyzeStage.run(context);
  expect(vi.mocked(chat).mock.calls[0]![0].system).toContain(JSON.stringify(corrected));
  expect(context.analysis?.parts[0]).toMatchObject({ name: "Tender Part", roleCategory: "EXILE", description: "Needs rest" });
  expect(updateEntry).toHaveBeenCalled();
});
it("does not generate or write when the corrections roster is unavailable", async () => {
  sqlMock.mockImplementation((strings: unknown) => {
    if ((strings as string[]).join("").includes("name_aliases")) return Promise.reject(new Error("roster unavailable")) as never;
    return Promise.resolve([]) as never;
  });
  await expect(analyzeStage.run(ctx())).rejects.toThrow("roster unavailable");
  expect(chat).not.toHaveBeenCalled();
  expect(updateEntry).not.toHaveBeenCalled();
});
it("leaves generation unchanged when there are no corrections", async () => {
  sqlMock.mockResolvedValueOnce([] as never);
  await expect(withPartsRoster("system", "owner")).resolves.toBe("system");
});

it("clamps a crisis analysis to a safe summary without parts", async () => {
  const context = { ...ctx(), transcript: "I want to die", cleanedTranscript: null };
  vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({
    summary: "Explore the part that wants to die.",
    parts: [{ name: "The Despair", roleCategory: "EXILE" }],
  }));

  await analyzeStage.run(context);

  expect(context.analysis?.parts).toEqual([]);
  expect(context.analysis?.summary).toContain("988");
  expect(sqlMock.mock.calls.some((call) => String(call[0]).includes("reconcile_part"))).toBe(false);
  expect(sqlMock.mock.calls.some((call) => String(call[0]).includes("delete from public.entry_parts"))).toBe(true);
});

it("detects crisis language in the raw transcript when cleanup omitted it", async () => {
  const context = { ...ctx(), transcript: "I want to die", cleanedTranscript: "I felt sad" };
  await analyzeStage.run(context);

  expect(context.analysis?.parts).toEqual([]);
  expect(context.analysis?.summary).toContain("988");
});
