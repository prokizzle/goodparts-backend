import { describe, expect, it } from "vitest";
import { queueWithdrawalAction, transcriptionWithdrawalAction } from "../withdrawalQueue.ts";

describe("queueWithdrawalAction", () => {
  it("parks entry_pipeline because failing it is terminal", () => {
    expect(queueWithdrawalAction("entry_pipeline")).toBe("park");
  });

  it("drops the best-effort queues", () => {
    expect(queueWithdrawalAction("post_enrichment")).toBe("drop");
    expect(queueWithdrawalAction("seed_prompts")).toBe("drop");
  });
});

describe("transcriptionWithdrawalAction", () => {
  it("parks while the audio is still in Storage", () => {
    expect(transcriptionWithdrawalAction({
      audioStillStored: true,
      submittedToVendor: false,
    })).toBe("park");
  });

  it("withholds once AssemblyAI already has the audio", () => {
    expect(transcriptionWithdrawalAction({
      audioStillStored: false,
      submittedToVendor: true,
    })).toBe("withhold");
  });

  it("does not treat a take with neither copy as a withhold", () => {
    expect(transcriptionWithdrawalAction({
      audioStillStored: false,
      submittedToVendor: false,
    })).toBe("unrecoverable");
  });
});
