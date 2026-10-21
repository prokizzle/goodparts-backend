import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));
const taint = vi.hoisted(() => ({ tainted: true }));
vi.mock("../sealing/taint.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sealing/taint.ts")>()),
  isTainted: () => taint.tainted,
}));
vi.mock("../sealing/name-keys.ts", async (importOriginal) => {
  const keys = {
    version: 1,
    sealText: (_ctx: unknown, value: string | null | undefined) => (value == null ? null : Buffer.from(`sealed:${value}`)),
    bidx: () => Buffer.from("bidx"),
    bidxs: () => [Buffer.from("bidx")],
    release: () => {},
    openerDeps: { enabled: false },
  };
  return {
    ...(await importOriginal<typeof import("../sealing/name-keys.ts")>()),
    loadNameKeys: vi.fn(async () => ({ ...keys, forOwner: () => keys })),
  };
});

import { CRISIS_SAFE_SUMMARY } from "../crisisSignal.ts";
import { sql, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { resetSealedOnlyReportsForTests } from "../sealing/sealed-only.ts";
import { analyzeStage } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * GOO-1155: analyze's tainted entry write is sealed-only and guarded by the row's key version
 * (rule C). A row under another version (a claimed row before its rekey whose source was on
 * another version, or any row after a rotation) matches nothing. That is not a superseded run:
 * the write is withheld and reported, and the run goes on to reconcile its parts, whose write
 * re-asks the generation fence under the lock. A false from the plain write still stops the run.
 */

const sqlMock = sql as unknown as Mock;
const queries = (): string[] =>
  sqlMock.mock.calls.filter((call) => Array.isArray(call[0])).map((call) => (call[0] as string[]).join("?"));

const ANSWER = JSON.stringify({
  title: "A Spring Without Rest",
  mood: { primary: "tired", score: 4 },
  themes: ["rest"],
  summary: "You noticed a critic that kept you working.",
  parts: [{ name: "The Critic", roleCategory: "MANAGER", description: "keeps you working" }],
});

const ctx = (): StageContext => ({
  entryId: "entry",
  userId: "owner",
  attempt: 1,
  transcript: "The critic would not let me rest that whole spring.",
  cleanedTranscript: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetSealedOnlyReportsForTests();
  sqlMock.mockImplementation((strings: unknown) => {
    const query = Array.isArray(strings) ? (strings as string[]).join("?") : "";
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: "owner" }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    return Promise.resolve([]) as never;
  });
  vi.mocked(chat).mockResolvedValue(ANSWER);
});

describe("analyze's sealed-only entry write that matches no row (GOO-1155)", () => {
  it("is reported as withheld, and the run still reconciles its parts", async () => {
    taint.tainted = true;
    // The plain write would apply; the guarded sealed one finds the row under another version.
    vi.mocked(updateEntryForGeneration).mockImplementation(async (...args: unknown[]) => args.length < 4);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await analyzeStage.run(ctx());

    expect(updateEntryForGeneration).toHaveBeenCalledWith("entry", expect.objectContaining({ summary: null }), 1, expect.anything());
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:analyze_entry");
    expect(queries().some((q) => q.includes("reconcile_part"))).toBe(true);
    warn.mockRestore();
  });

  it("a superseded tainted run stops before its parts, and reports nothing as withheld", async () => {
    taint.tainted = true;
    vi.mocked(updateEntryForGeneration).mockResolvedValue(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await analyzeStage.run(ctx());

    expect(queries().some((q) => q.includes("reconcile_part"))).toBe(false);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("tainted_withheld");
    warn.mockRestore();
  });

  it("a tainted crisis rerun whose sealed write misses still writes the safe summary in plaintext", async () => {
    taint.tainted = true;
    vi.mocked(updateEntryForGeneration).mockImplementation(async (...args: unknown[]) => args.length < 4);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await analyzeStage.run({ ...ctx(), transcript: "I want to die" });

    const plain = vi.mocked(updateEntryForGeneration).mock.calls.filter((c) => c.length < 4).map((c) => c[1]);
    expect(plain).toContainEqual(expect.objectContaining({ summary: CRISIS_SAFE_SUMMARY, summary_enc: null }));
    // No model text in any plaintext write.
    for (const patch of plain) expect(Object.keys(patch)).not.toEqual(expect.arrayContaining(["title"]));
    warn.mockRestore();
  });

  it("a superseded run's plain write still stops the run before its parts", async () => {
    taint.tainted = false;
    vi.mocked(updateEntryForGeneration).mockResolvedValue(false);

    await analyzeStage.run(ctx());

    expect(queries().some((q) => q.includes("reconcile_part"))).toBe(false);
  });
});
