import { beforeEach, describe, expect, it, vi } from "vitest";

// Same complete-mock shape as pipeline-user-gone.test.ts: pipeline.ts imports every stage and
// each stage imports from db.ts, so every named binding must exist.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../storage.ts", () => ({
  openAudioStream: vi.fn(async () => ({ body: new ReadableStream<Uint8Array>(), contentLength: 1 })),
  deleteAudio: vi.fn(async () => {}),
}));
const preflight = vi.hoisted(() => ({ fail: false }));
vi.mock("../sealing/key-preflight.ts", async () => {
  const { SealingKeysUnavailableError } = await import("../sealing/opener.ts");
  return {
    preflightEchoKeys: vi.fn(async () => {
      if (preflight.fail) throw new SealingKeysUnavailableError("Error");
    }),
  };
});
vi.mock("../assemblyai.ts", () => ({ submitTranscription: vi.fn(async () => "t_1") }));
vi.mock("../sentry.ts", () => ({
  captureError: vi.fn(),
  initSentry: vi.fn(),
  flushSentry: vi.fn(async () => {}),
}));

import { failEntryAndJob, getEntry, handOffMessage } from "../db.ts";
import { preflightEchoKeys } from "../sealing/key-preflight.ts";
import { config } from "../config.ts";
import { KEY_RETRY_LIMIT, processEntry } from "../pipeline.ts";
import { SealingKeysUnavailableError } from "../sealing/opener.ts";
import type { Stage } from "../stages/types.ts";

/**
 * GOO-1139: the echo check could not load a key, for a reason that may pass (KMS or DynamoDB
 * refused, a network fault). Failing the entry would show the user an error for an outage, and
 * finishing without the check would drop every new name. So the run hands the entry to a fresh,
 * delayed message under the generation its claim took: leaving the leased one for redelivery
 * would not work, since its generation is the one before the claim and the next claim refuses it.
 * After KEY_RETRY_LIMIT such hand-offs the entry fails as any other error does.
 */

beforeEach(() => {
  vi.clearAllMocks();
  preflight.fail = false;
});

const ENTRY = {
  id: "e1",
  user_id: "u1",
  transcript: "spoken words",
  cleaned_transcript: null,
  status: "enriched",
  transcript_provider_id: null,
  analysis_error: null,
  analysis_error_code: null,
};

describe("processEntry when sealing keys are unavailable for now", () => {
  const stages = (calls: string[]) =>
    [
      { name: "analyze", run: async () => { throw new SealingKeysUnavailableError("Error"); } },
      { name: "mapping", run: async () => { calls.push("mapping"); } },
    ] as Stage[];

  it("hands the entry to a delayed message under the claimed generation, and fails nothing", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const calls: string[] = [];

    // claimJob (mocked) answers attempt 1: the generation this run holds after its claim.
    const result = await processEntry("e1", "u1", stages(calls), 7, 0);

    expect(result.status).toBe("handed-off");
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.entryPipeline,
      7,
      { entry_id: "e1", user_id: "u1", generation: 1, key_retries: 1 },
      30,
    );
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("waits longer each time", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    await processEntry("e1", "u1", stages([]), 7, 0, 2);
    expect(handOffMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 7, expect.objectContaining({ key_retries: 3 }), 120);
  });

  it("keeps the message when the hand-off fails", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq unavailable"));
    const result = await processEntry("e1", "u1", stages([]), 7, 0);
    expect(result.status).toBe("retry");
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("checks the keys before the first stage, so an outage costs no model call", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    preflight.fail = true;
    const calls: string[] = [];
    const counted = [{ name: "cleanup", run: async () => { calls.push("cleanup"); } }] as Stage[];

    const result = await processEntry("e1", "u1", counted, 7, 0);

    expect(result.status).toBe("handed-off");
    expect(calls).toEqual([]);
    expect(handOffMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 7, expect.objectContaining({ key_retries: 1 }), 30);
  });

  it("does not hold a crisis entry back for keys: its stages need none to finish", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: "some days I just want to die and I don't know who to tell" });
    preflight.fail = true;
    const calls: string[] = [];

    const result = await processEntry("e1", "u1", [{ name: "cleanup", run: async () => { calls.push("cleanup"); } }] as Stage[], 7, 0);

    expect(preflightEchoKeys).not.toHaveBeenCalled();
    expect(calls).toEqual(["cleanup"]);
    expect(result.status).not.toBe("handed-off");
  });

  it("fails the entry once the hand-offs are spent", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const result = await processEntry("e1", "u1", stages([]), 7, 0, KEY_RETRY_LIMIT);
    expect(result.status).toBe("failed");
    expect(handOffMessage).not.toHaveBeenCalled();
    expect(failEntryAndJob).toHaveBeenCalledTimes(1);
  });
});
