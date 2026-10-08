import { describe, it, expect, vi, beforeEach } from "vitest";

// Same complete db.ts mock as pipeline-transcript-guard.test.ts — pipeline.ts pulls in every
// stage and each stage imports from db.ts, so a missing binding breaks ESM named-import
// validation rather than just the assertion under test.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  failEntryAndJob: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../storage.ts", () => ({
  openAudioStream: vi.fn(async () => ({ body: new ReadableStream<Uint8Array>(), contentLength: 1 })),
  deleteAudio: vi.fn(async () => {}),
}));
vi.mock("../assemblyai.ts", () => ({ submitTranscription: vi.fn(async () => "t_1") }));
vi.mock("../sentry.ts", () => ({
  captureError: vi.fn(),
  initSentry: vi.fn(),
  flushSentry: vi.fn(async () => {}),
}));
vi.mock("../notifications.ts", () => ({
  sendEntryPush: vi.fn(async () => {}),
  endLiveActivities: vi.fn(async () => {}),
}));

import { processEntry } from "../pipeline.ts";
import { getEntry, failEntryAndJob } from "../db.ts";
import { LlmTruncationError } from "../llm/shared.ts";
import { analysisErrorCopy } from "../analysis-error.ts";
import type { Stage } from "../stages/types.ts";

beforeEach(() => vi.clearAllMocks());

const ENTRY = {
  id: "e1",
  user_id: "u1",
  transcript: "a real transcript, so the stages actually run",
  cleaned_transcript: null,
  status: "received",
  transcript_provider_id: null,
  analysis_error: null,
  analysis_error_code: null,
};

/** The operator message http-port.ts throws when the budget ladder runs out. */
const OPERATOR_MESSAGE =
  "AI Gateway response truncated (finish_reason=length) for deepseek/deepseek-v4-pro " +
  "at max_tokens=16384 via azure (reasoning_tokens=16390) — increase max_tokens (or disable reasoning)";

function throwingStage(err: unknown): Stage {
  return {
    name: "detecting_persons",
    run: async () => {
      throw err;
    },
  };
}

// 2026-09-23, entry 50b634f4. detect-persons truncated terminally and the gateway's own
// message — naming a model, a provider and a token budget — was written to BOTH
// pipeline_jobs.error and entries.analysis_error. The app renders the latter verbatim under
// "This one needs you", so the user was told to "increase max_tokens (or disable reasoning)"
// on a screen whose only control is "Try again". Since GOO-1039 the entry gets a CODE, chosen
// by error class, and failEntryAndJob writes that code's fixed copy; only the job keeps the
// operator detail.
describe("a terminal processEntry failure writes a code to the entry and detail to the job", () => {
  it("writes analysis_truncated for a truncation", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    const res = await processEntry("e1", "u1", [throwingStage(new LlmTruncationError(OPERATOR_MESSAGE))]);

    expect(res).toEqual({ status: "failed", error: OPERATOR_MESSAGE });
    // Argument order is (entryId, code, jobError, guard).
    expect(failEntryAndJob).toHaveBeenCalledWith("e1", "analysis_truncated", OPERATOR_MESSAGE, {
      owner: "u1",
      attempt: 1,
    });
  });

  it("keeps no model, provider or token budget in the copy the app renders", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    await processEntry("e1", "u1", [throwingStage(new LlmTruncationError(OPERATOR_MESSAGE))]);

    const code = vi.mocked(failEntryAndJob).mock.calls[0]![1];
    for (const leak of [/max_tokens/i, /finish_reason/i, /deepseek/i, /azure/i, /gateway/i, /token/i]) {
      expect(analysisErrorCopy(code)).not.toMatch(leak);
    }
  });

  // Every other exception used to be written to the entry verbatim: storage errors, config
  // errors, Postgres errors that can echo a value. Now it is analysis_failed, and the message
  // goes only to the job.
  it("writes analysis_failed for an ordinary stage error, whatever it says", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    await processEntry("e1", "u1", [throwingStage(new Error('invalid input syntax for type uuid: "x"'))]);

    expect(failEntryAndJob).toHaveBeenCalledWith(
      "e1",
      "analysis_failed",
      'invalid input syntax for type uuid: "x"',
      { owner: "u1", attempt: 1 },
    );
  });

  // Chosen by class, never by matching the message (the GOO-430 anti-pattern).
  it("does not read a truncation out of an ordinary error's message", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    await processEntry("e1", "u1", [throwingStage(new Error(OPERATOR_MESSAGE))]);

    expect(vi.mocked(failEntryAndJob).mock.calls[0]![1]).toBe("analysis_failed");
  });

  it("survives a thrown non-Error", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    await processEntry("e1", "u1", [throwingStage("a bare string")]);

    expect(failEntryAndJob).toHaveBeenCalledWith("e1", "analysis_failed", "a bare string", {
      owner: "u1",
      attempt: 1,
    });
  });
});
