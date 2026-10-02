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

beforeEach(() => {
  vi.clearAllMocks();
  sqlMock.mockResolvedValue([] as never);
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
      strings.join("?").includes("as written_at") ? [{ written_at: new Date("2026-10-02T14:02:00Z") }] : []);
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
