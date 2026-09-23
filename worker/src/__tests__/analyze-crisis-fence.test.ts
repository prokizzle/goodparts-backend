import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
import { sql, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { analyzeStage } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";

// Cast through `Mock` for the same reason parts-corrections-stage.test.ts does: postgres.js's
// `Sql` is a deeply overloaded callable and matching a mock implementation against its full
// overload set blows TypeScript's instantiation depth (TS2589).
const sqlMock = sql as unknown as Mock;

/** Every query this stage issues, in order, as flattened text. */
const queries = () => sqlMock.mock.calls.map((call) => (call[0] as string[]).join("?"));
const issued = (fragment: string) => queries().some((q) => q.includes(fragment));

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: "owner",
  transcript: "today was hard",
  cleanedTranscript: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  sqlMock.mockImplementation(() => Promise.resolve([]) as never);
  vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "s", parts: [] }));
});

describe("crisis detection runs ahead of the parse", () => {
  // Pins finding 1. Against the unfixed stage the deterministic detector ran only AFTER
  // parseAnalysis(raw), so a crisis entry whose model answer was malformed threw out of the
  // stage: the pipeline took its failure path, the crisis-safe summary was never written and
  // the entry's parts were never deleted — the exact case the detector exists for.
  it("writes the safe summary and clears parts when the model returns malformed JSON", async () => {
    const context = ctx({ transcript: "I want to die" });
    vi.mocked(chat).mockResolvedValueOnce("I'm sorry you're feeling this way — here to help.");

    await expect(analyzeStage.run(context)).resolves.toBeUndefined();

    expect(context.analysis?.summary).toContain("988");
    expect(context.analysis?.parts).toEqual([]);
    expect(context.analysis?.crisisDetected).toBe(true);
    expect(issued("delete from public.entry_parts")).toBe(true);
    expect(issued("reconcile_part")).toBe(false);
  });

  it("still fails an ORDINARY entry whose model answer is malformed", async () => {
    // The crisis path is the only one that tolerates a broken answer. A non-crisis entry
    // has nothing to fall back on, so it must keep failing rather than persisting defaults.
    vi.mocked(chat).mockResolvedValueOnce("not json at all");
    await expect(analyzeStage.run(ctx())).rejects.toThrow();
  });
});

describe("the account-locked part writes are fenced on the claim", () => {
  const superseded = (holds: boolean) =>
    sqlMock.mockImplementation((strings: unknown) => {
      const query = (strings as string[]).join("?");
      if (query.includes("public.pipeline_jobs")) return Promise.resolve(holds ? [{ ok: 1 }] : []) as never;
      return Promise.resolve([]) as never;
    });

  // Pins finding 2. Against the unfixed stage `analysisApplied` was the only check, and it
  // was taken BEFORE lock_account_for_write — so a stale run could pass it, wait behind a
  // newer crisis run's removeParts transaction, and then call reconcile_part afterwards,
  // recreating the entry_parts the crisis run had just removed.
  it("does not reconcile parts when a newer run has taken the job", async () => {
    vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
    superseded(false);
    vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({ parts: [{ name: "The Critic", roleCategory: "MANAGER" }] }));

    await analyzeStage.run(ctx({ attempt: 3 }));

    // The fence is asked inside the lock, not before it: ordering is the whole fix.
    const order = queries();
    const lock = order.findIndex((q) => q.includes("lock_account_for_write"));
    const fence = order.findIndex((q) => q.includes("public.pipeline_jobs"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(fence).toBeGreaterThan(lock);
    expect(issued("reconcile_part")).toBe(false);
  });

  it("does not delete parts when a newer run has taken the job", async () => {
    vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
    superseded(false);

    await analyzeStage.run(ctx({ attempt: 3, transcript: "I want to die" }));

    expect(issued("delete from public.entry_parts")).toBe(false);
  });

  it("writes normally while the run still holds the claim", async () => {
    vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
    superseded(true);
    vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({ parts: [{ name: "The Critic", roleCategory: "MANAGER" }] }));

    await analyzeStage.run(ctx({ attempt: 3 }));

    expect(issued("reconcile_part")).toBe(true);
  });

  it("skips the fence for a run with no generation, which has no claim to check", async () => {
    // Legacy deliveries carry no attempt; they keep the old permissive behaviour rather
    // than being refused wholesale by a fence they cannot satisfy.
    superseded(false);
    vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({ parts: [{ name: "The Critic", roleCategory: "MANAGER" }] }));

    await analyzeStage.run(ctx());

    expect(issued("public.pipeline_jobs")).toBe(false);
    expect(issued("reconcile_part")).toBe(true);
  });
});
