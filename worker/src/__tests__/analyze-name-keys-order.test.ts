import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));
vi.mock("../sealing/name-keys.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sealing/name-keys.ts")>();
  return { ...actual, loadNameKeys: vi.fn(actual.loadNameKeys) };
});

import { sql, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { loadNameKeys } from "../sealing/name-keys.ts";
import { analyzeStage } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * GOO-1031 (decision 031 step 10): analyze loads the name keys BEFORE the account lock, so no
 * key fetch waits while it is held, and only when it will write parts. Synthetic text only.
 */

const sqlMock = sql as unknown as Mock;
const loadMock = loadNameKeys as unknown as Mock;
let order: string[];

const answer = (parts: Record<string, unknown>[]): string =>
  JSON.stringify({ title: "A Quiet Evening", mood: { primary: "calm", score: 6 }, themes: [], summary: "You rested.", parts });

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: "owner",
  attempt: 1,
  transcript: "Synthetic entry: the planner kept making lists.",
  cleanedTranscript: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  order = [];
  vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
  loadMock.mockImplementation(async (userId: string) => {
    order.push("keys");
    const actual = await vi.importActual<typeof import("../sealing/name-keys.ts")>("../sealing/name-keys.ts");
    return actual.loadNameKeys(userId, { enabled: false });
  });
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes("lock_account_for_write")) order.push("lock");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: "owner" }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    if (query.includes("reconcile_part_v2")) {
      order.push("reconcile");
      return Promise.resolve([{ part_id: "p", entry_part_id: "ep", matched_by: "new", name: "The Planner", role_category: "MANAGER", description: null }]) as never;
    }
    return Promise.resolve([]) as never;
  });
});

describe("analyze's name keys", () => {
  it("load once, for the stage's user, before the account lock", async () => {
    vi.mocked(chat).mockResolvedValue(answer([{ name: "The Planner", roleCategory: "MANAGER" }]));

    await analyzeStage.run(ctx());

    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(loadMock).toHaveBeenCalledWith("owner");
    expect(order).toEqual(["keys", "lock", "reconcile"]);
  });

  it("are not loaded when no part will be written", async () => {
    vi.mocked(chat).mockResolvedValue(answer([]));
    await analyzeStage.run(ctx());

    vi.mocked(chat).mockResolvedValue(answer([{ name: "The Planner", roleCategory: "MANAGER" }]));
    await analyzeStage.run(ctx({ importSourceKind: "journal_export" }));

    expect(loadMock).not.toHaveBeenCalled();
  });
});
