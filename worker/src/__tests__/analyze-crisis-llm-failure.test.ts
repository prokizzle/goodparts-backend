import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
import { sql, updateEntry, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { CRISIS_SAFE_SUMMARY } from "../crisisSignal.ts";
import { analyzeStage } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";

// Cast through `Mock` for the reason analyze-crisis-fence.test.ts gives: postgres.js's `Sql`
// is a deeply overloaded callable and matching a mock implementation against its full
// overload set blows TypeScript's instantiation depth (TS2589).
const sqlMock = sql as unknown as Mock;

/** Every query this stage issued, in order, as flattened text. */
const queries = () => sqlMock.mock.calls.map((call) => (call[0] as string[]).join("?"));
const issued = (fragment: string) => queries().some((q) => q.includes(fragment));

const CRISIS_TRANSCRIPT = "some days I just want to die and I don't know who to tell";
const ORDINARY_TRANSCRIPT = "today was hard but I got through it";

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: "owner",
  transcript: ORDINARY_TRANSCRIPT,
  cleanedTranscript: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  sqlMock.mockImplementation(() => Promise.resolve([]) as never);
});

// Every test here fails against the pre-fix stage, where the deterministic detector ran
// only after `await chat` RESOLVED. A provider error or a timeout on a crisis transcript
// threw straight out of `run` before `crisisDetected` was ever computed, so the pipeline
// took its failure path: no crisis-safe summary written and the previous run's title,
// summary and `entry_parts` left standing. The user is then looking at stale non-crisis
// analysis of an entry the detector would have flagged without asking a model at all.
describe("a crisis entry survives a failed model request", () => {
  // Both shapes the request fails in. Neither produces an answer to parse, which is the
  // whole point: the signal does not come from the answer.
  const failures: ReadonlyArray<readonly [string, Error]> = [
    ["the request fails", new Error("llm gateway 503")],
    ["the request times out", Object.assign(new Error("The operation was aborted"), { name: "AbortError" })],
  ];

  it.each(failures)("keeps the crisis-safe outcome when %s", async (_label, failure) => {
    vi.mocked(chat).mockRejectedValue(failure);
    const context = ctx({ transcript: CRISIS_TRANSCRIPT });

    await expect(analyzeStage.run(context)).resolves.toBeUndefined();

    expect(vi.mocked(chat)).toHaveBeenCalledTimes(1);
    expect(context.analysis?.crisisDetected).toBe(true);
    expect(context.analysis?.summary).toBe(CRISIS_SAFE_SUMMARY);
    expect(context.analysis?.parts).toEqual([]);
    // The stale parts go, and nothing from a model that never answered comes back.
    expect(issued("delete from public.entry_parts")).toBe(true);
    expect(issued("reconcile_part")).toBe(false);
  });

  it("persists the safe shell, while an ORDINARY entry with the same failure still fails", async () => {
    vi.mocked(chat).mockRejectedValue(new Error("llm gateway 503"));

    await analyzeStage.run(ctx({ transcript: CRISIS_TRANSCRIPT }));

    // Written, not merely held in ctx — the stale summary on screen is the actual harm.
    expect(vi.mocked(updateEntry)).toHaveBeenCalledTimes(1);
    const [entryId, patch] = vi.mocked(updateEntry).mock.calls[0]!;
    expect(entryId).toBe("entry");
    expect(patch).toMatchObject({ summary: CRISIS_SAFE_SUMMARY, themes: [], mood_primary: "unknown" });
    // No answer means no title to clamp, so the field is omitted rather than blanked.
    expect(patch).not.toHaveProperty("title");

    // The tolerance is scoped to crisis. An ordinary entry has no safe default title, mood
    // or summary, so a failed request must still fail the stage and write nothing.
    vi.mocked(updateEntry).mockClear();
    await expect(analyzeStage.run(ctx())).rejects.toThrow("llm gateway 503");
    expect(vi.mocked(updateEntry)).not.toHaveBeenCalled();
  });
});

describe("the crisis-safe write after a failed model request is still fenced", () => {
  const holdsJob = (holds: boolean) =>
    sqlMock.mockImplementation((strings: unknown) => {
      const query = (strings as string[]).join("?");
      if (query.includes("public.pipeline_jobs")) return Promise.resolve(holds ? [{ ok: 1 }] : []) as never;
      return Promise.resolve([]) as never;
    });

  beforeEach(() => {
    vi.mocked(chat).mockRejectedValue(new Error("llm gateway 503"));
    vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
  });

  it("writes through the generation guard and asks the fence inside the lock", async () => {
    holdsJob(true);

    await analyzeStage.run(ctx({ transcript: CRISIS_TRANSCRIPT, attempt: 3 }));

    expect(vi.mocked(updateEntry)).not.toHaveBeenCalled();
    expect(vi.mocked(updateEntryForGeneration)).toHaveBeenCalledWith(
      "entry",
      expect.objectContaining({ summary: CRISIS_SAFE_SUMMARY }),
      3,
    );

    const order = queries();
    const lock = order.findIndex((q) => q.includes("lock_account_for_write"));
    const fence = order.findIndex((q) => q.includes("public.pipeline_jobs"));
    const remove = order.findIndex((q) => q.includes("delete from public.entry_parts"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(fence).toBeGreaterThan(lock);
    expect(remove).toBeGreaterThan(fence);
  });

  it("does not clear parts when a newer run has taken the job", async () => {
    holdsJob(false);

    await analyzeStage.run(ctx({ transcript: CRISIS_TRANSCRIPT, attempt: 3 }));

    // Tolerating the failed request must not buy this run a bypass around GOO-659: a
    // superseded crisis run still touches nothing.
    expect(issued("delete from public.entry_parts")).toBe(false);
  });
});
