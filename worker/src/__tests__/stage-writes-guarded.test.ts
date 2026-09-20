import { describe, expect, it, vi, beforeEach } from "vitest";

// cleanup.ts writes the cleaned transcript and analyze.ts writes the entry's visible
// content, both through db.ts. Only those two bindings matter here, but the mock has to be
// complete enough for the module graph: a missing binding on a wholesale vi.mock is
// `undefined is not a function` at CALL time, not a module-init failure, so an incomplete
// mock fails somewhere unrelated and confusingly.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
}));
vi.mock("../llm.ts", () => ({ chat: vi.fn(async () => "cleaned text") }));
// The subject here is WHICH write function the stage calls, not how it assembles its
// prompt. cleanup.ts composes its system prompt through withPartsRoster, which loads the
// user's corrected parts from the database (GOO-661) -- unmocked, that runs against the
// `sql` stub above and throws on the undefined result. Stubbing it as a pass-through keeps
// this test pinned to its own subject instead of breaking whenever the prompt gains
// another database-backed input.
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { cleanupStage } from "../stages/cleanup.ts";
import { updateEntry, updateEntryForGeneration } from "../db.ts";
import type { StageContext } from "../stages/types.ts";

beforeEach(() => vi.clearAllMocks());

function ctx(overrides: Partial<StageContext> = {}): StageContext {
  return {
    entryId: "e1",
    userId: "u1",
    transcript: "I noticed the planner again today.",
    cleanedTranscript: null,
    ...overrides,
  };
}

/**
 * The status patches processEntry issues were generation-guarded from the start. The
 * stages' OWN writes were not, so a run whose generation had been superseded could still
 * commit its cleaned transcript or its analysis after the replacement had started — leaving
 * the entry's final content decided by completion order rather than by which run owned it
 * (GOO-659). Guarding the status while leaving the content unguarded is the worst of both:
 * the job row says one thing and the entry says another.
 */
describe("stage writes are conditioned on the generation", () => {
  it("uses the guarded write when the run claimed a generation", async () => {
    await cleanupStage.run(ctx({ attempt: 7 }));

    expect(updateEntryForGeneration).toHaveBeenCalledWith(
      "e1",
      { cleaned_transcript: "cleaned text" },
      7,
    );
    expect(updateEntry).not.toHaveBeenCalled();
  });

  it("falls back to the plain write when there is no generation to name", async () => {
    // POST_ENRICHMENT_STAGES run after the job is done and never claimed one. Treating
    // that absence as a mismatch would make every post-enrichment write a no-op.
    await cleanupStage.run(ctx());

    expect(updateEntry).toHaveBeenCalledWith("e1", { cleaned_transcript: "cleaned text" });
    expect(updateEntryForGeneration).not.toHaveBeenCalled();
  });

  it("does not throw when the guarded write is refused", async () => {
    // A refused write means this run was superseded. The stage must not turn that into a
    // failure — processEntry's next boundary check stops the run, and failing here would
    // mark an entry failed that the replacement is about to finish successfully.
    vi.mocked(updateEntryForGeneration).mockResolvedValueOnce(false);

    await expect(cleanupStage.run(ctx({ attempt: 2 }))).resolves.toBeUndefined();
  });
});
