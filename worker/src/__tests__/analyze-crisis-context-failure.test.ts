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

/** Unique to the existing-parts seed load — the roster loads read `public.parts` too. */
const EXISTING_PARTS_QUERY = "order by frequency desc";
const CONTEXT_FAILURE = new Error("existing parts unavailable: 57014 canceling statement");

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: "owner",
  transcript: ORDINARY_TRANSCRIPT,
  cleanedTranscript: null,
  ...over,
});

/** Every read answers `[]` except the existing-parts seed, which rejects. */
const existingPartsRejects = (over: (query: string) => unknown[] | undefined = () => undefined) =>
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes(EXISTING_PARTS_QUERY)) return Promise.reject(CONTEXT_FAILURE) as never;
    return Promise.resolve(over(query) ?? []) as never;
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(chat).mockResolvedValue(JSON.stringify({ title: "A Hard Night", summary: "s", parts: [] }));
  vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
});

// Every test here fails against the pre-fix stage. The deterministic detector had already
// been moved ahead of the model call, but the existing-parts seed load sat BETWEEN the flag
// and that call, unguarded: a rejection threw straight out of `run` before `crisisSafeAnalysis`,
// before the entry update and before the `entry_parts` delete. The pipeline then took its
// failure path on an entry the detector had already flagged — the previous run's non-crisis
// title, summary and parts left standing on screen, which is the GOO-664 outcome reached one
// statement earlier than the model call.
describe("a crisis entry survives a failed context load", () => {
  it("keeps the crisis-safe outcome when the existing-parts seed rejects", async () => {
    existingPartsRejects();
    const context = ctx({ transcript: CRISIS_TRANSCRIPT });

    await expect(analyzeStage.run(context)).resolves.toBeUndefined();

    expect(context.analysis?.crisisDetected).toBe(true);
    expect(context.analysis?.summary).toBe(CRISIS_SAFE_SUMMARY);
    expect(context.analysis?.parts).toEqual([]);
    // Written, not merely held in ctx — the stale summary on screen is the actual harm.
    expect(vi.mocked(updateEntry)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateEntry).mock.calls[0]![1]).toMatchObject({ summary: CRISIS_SAFE_SUMMARY });
    // The stale parts go, and nothing the model said about parts comes back.
    expect(issued("delete from public.entry_parts")).toBe(true);
    expect(issued("reconcile_part")).toBe(false);
  });

  it("degrades the seed rather than skipping the model, so the cosmetic fields survive", async () => {
    existingPartsRejects();
    const context = ctx({ transcript: CRISIS_TRANSCRIPT });

    await analyzeStage.run(context);

    // The seed is context for NAMING. Losing it must cost the entry its dupe prevention and
    // nothing else: the request still goes out, so the title a crisis entry keeps is still
    // the model's rather than blank.
    expect(vi.mocked(chat)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(chat).mock.calls[0]![0]!.user).not.toContain("EXISTING PARTS");
    expect(context.analysis?.title).toBe("A Hard Night");
  });

  it("still fails an ORDINARY entry on the same rejection, writing nothing", async () => {
    existingPartsRejects();

    // The tolerance is scoped to crisis. An ordinary entry loses real dupe prevention here,
    // and silently analysing without it on every entry is a worse trade than a visible
    // failure — so the same rejection must still throw and persist nothing.
    await expect(analyzeStage.run(ctx())).rejects.toThrow("existing parts unavailable");
    expect(vi.mocked(updateEntry)).not.toHaveBeenCalled();
    expect(vi.mocked(updateEntryForGeneration)).not.toHaveBeenCalled();
    expect(issued("delete from public.entry_parts")).toBe(false);
    expect(issued("reconcile_part")).toBe(false);
  });
});

describe("the crisis-safe write after a failed context load is still fenced", () => {
  /** The seed rejects; the fence answers `holds`. */
  const holdsJob = (holds: boolean) =>
    existingPartsRejects((query) => (query.includes("public.pipeline_jobs") && holds ? [{ ok: 1 }] : undefined));

  it("writes through the generation guard and asks the fence inside the lock", async () => {
    holdsJob(true);

    await expect(analyzeStage.run(ctx({ transcript: CRISIS_TRANSCRIPT, attempt: 3 }))).resolves.toBeUndefined();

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

    await expect(analyzeStage.run(ctx({ transcript: CRISIS_TRANSCRIPT, attempt: 3 }))).resolves.toBeUndefined();

    // Tolerating the failed context load must not buy this run a bypass around GOO-659: a
    // superseded crisis run still touches nothing, however it got here.
    expect(issued("delete from public.entry_parts")).toBe(false);
    expect(issued("reconcile_part")).toBe(false);
  });
});
