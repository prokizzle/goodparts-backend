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

/** The exact pair http-port.ts throws when the budget ladder runs out. */
const OPERATOR_MESSAGE =
  "AI Gateway response truncated (finish_reason=length) for deepseek/deepseek-v4-pro " +
  "at max_tokens=16384 via azure (reasoning_tokens=16390) — increase max_tokens (or disable reasoning)";
const USER_MESSAGE =
  "This one was too much for the analysis to finish in one pass. Your recording is safe — try again.";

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
// on a screen whose only control is "Try again".
describe("a truncated LLM response writes operator detail to the job and plain copy to the entry", () => {
  it("splits the two messages", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    const res = await processEntry("e1", "u1", [
      throwingStage(new LlmTruncationError(OPERATOR_MESSAGE, USER_MESSAGE)),
    ]);

    expect(res).toEqual({ status: "failed", error: OPERATOR_MESSAGE });
    // Argument order is (entryId, entryError, jobError, guard): the USER copy is the second
    // argument. Getting these the wrong way round is silent — both are strings and both
    // land — which is exactly why it is asserted positionally here.
    expect(failEntryAndJob).toHaveBeenCalledWith("e1", USER_MESSAGE, OPERATOR_MESSAGE, {
      owner: "u1",
      attempt: 1,
    });
  });

  it("keeps no model, provider or token budget in the copy the app renders", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    await processEntry("e1", "u1", [
      throwingStage(new LlmTruncationError(OPERATOR_MESSAGE, USER_MESSAGE)),
    ]);

    const entryError = vi.mocked(failEntryAndJob).mock.calls[0]![1];
    for (const leak of [/max_tokens/i, /finish_reason/i, /deepseek/i, /azure/i, /gateway/i, /token/i]) {
      expect(entryError).not.toMatch(leak);
    }
  });

  // The split is opt-in by error type. Every other terminal failure keeps the single message
  // it has always had — "audio missing" and "transcript missing" read fine, and silently
  // rewording them would be a behaviour change nobody asked for.
  it("leaves an ordinary stage error writing one message to both columns", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    await processEntry("e1", "u1", [throwingStage(new Error("persons roster unavailable"))]);

    expect(failEntryAndJob).toHaveBeenCalledWith(
      "e1",
      "persons roster unavailable",
      "persons roster unavailable",
      { owner: "u1", attempt: 1 },
    );
  });

  // A non-Error throw must not reach `err.userMessage` and stringify as undefined.
  it("survives a thrown non-Error", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    await processEntry("e1", "u1", [throwingStage("a bare string")]);

    expect(failEntryAndJob).toHaveBeenCalledWith("e1", "a bare string", "a bare string", {
      owner: "u1",
      attempt: 1,
    });
  });
});
