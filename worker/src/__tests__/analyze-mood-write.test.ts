import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
import { sql, updateEntry } from "../db.ts";
import { chat } from "../llm.ts";
import { analyzeStage } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";

// GOO-930: what reaches entries.mood_primary and entries.mood_score is the normalised label and a
// score on the defined 1-10 scale, or null. Synthetic transcript only.
const sqlMock = sql as unknown as Mock;
const ctx = (): StageContext => ({ entryId: "entry", userId: "owner", transcript: "Synthetic: a long day, then a quiet walk.", cleanedTranscript: null });

beforeEach(() => {
  vi.clearAllMocks();
  sqlMock.mockImplementation(() => Promise.resolve([]) as never);
});

describe("analyze writes the mood", () => {
  const answer = (mood: unknown) =>
    JSON.stringify({ title: "A Quiet Walk", mood, themes: ["rest"], summary: "You walked.", parts: [] });

  it("writes a lowercase label and an in-range score", async () => {
    vi.mocked(chat).mockResolvedValue(answer({ primary: "  Content ", score: 8 }));
    await analyzeStage.run(ctx());
    const patch = vi.mocked(updateEntry).mock.calls.at(-1)![1];
    expect(patch).toMatchObject({ mood_primary: "content", mood_score: 8 });
  });

  it("writes a null score, not a guess, for one off the scale", async () => {
    vi.mocked(chat).mockResolvedValue(answer({ primary: "Exhausted", score: 85 }));
    await analyzeStage.run(ctx());
    const patch = vi.mocked(updateEntry).mock.calls.at(-1)![1];
    expect(patch).toMatchObject({ mood_primary: "exhausted", mood_score: null });
  });
});
