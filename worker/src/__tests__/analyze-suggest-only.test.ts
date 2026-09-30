import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { analyzeStage } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * Decision 020 (GOO-785): a suggest-only import (journal_export) is analysed exactly as before —
 * title, mood, themes, summary, and ctx.analysis for detect-persons — but analyze writes no part.
 * Its parts become suggestions in post-enrichment and reach `parts` only on the user's confirm.
 * Every other class keeps decision 017 §4: its parts are real parts, written here.
 */

const sqlMock = sql as unknown as Mock;
const queries = (): string[] => sqlMock.mock.calls.map((call) => (call[0] as string[]).join("?"));

const ANSWER = JSON.stringify({
  title: "A Spring Without Rest",
  mood: { primary: "tired", score: 4 },
  themes: ["rest"],
  summary: "You noticed a critic that kept you working.",
  parts: [{ name: "The Critic", roleCategory: "MANAGER", description: "keeps you working" }],
});

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: "owner",
  attempt: 1,
  transcript: "The critic would not let me rest that whole spring.",
  cleanedTranscript: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: "owner" }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    return Promise.resolve([]) as never;
  });
  vi.mocked(chat).mockResolvedValue(ANSWER);
});

describe("analyze for a suggest-only import", () => {
  it("writes the entry's analysis and keeps the parts in memory, but reconciles no part", async () => {
    const c = ctx({ importSourceKind: "journal_export" });

    await analyzeStage.run(c);

    expect(updateEntryForGeneration).toHaveBeenCalledWith(
      "entry",
      expect.objectContaining({ summary: "You noticed a critic that kept you working." }),
      1,
    );
    expect(c.analysis?.parts.map((p) => p.name)).toEqual(["The Critic"]);
    expect(queries().some((q) => q.includes("reconcile_part"))).toBe(false);
  });

  it("still clears a crisis entry's links, which it never had", async () => {
    await analyzeStage.run(ctx({ importSourceKind: "journal_export", transcript: "I want to die" }));

    expect(queries().some((q) => q.includes("delete from public.entry_parts"))).toBe(true);
    expect(queries().some((q) => q.includes("reconcile_part"))).toBe(false);
  });
});

describe("analyze for every other entry (decision 017 §4 unchanged)", () => {
  for (const kind of ["chatgpt", "text", "file", null, undefined]) {
    it(`reconciles the parts for ${String(kind)}`, async () => {
      await analyzeStage.run(ctx({ importSourceKind: kind }));

      expect(queries().filter((q) => q.includes("reconcile_part"))).toHaveLength(1);
    });
  }
});
