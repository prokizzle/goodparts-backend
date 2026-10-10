import { describe, expect, it, vi, beforeEach } from "vitest";

// GOO-1040: the begun-delete gate (account-delete-gate.ts) lets every message through here.
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

// Same mock shape as worker-concurrency.test.ts: worker.ts's module graph pulls in db.ts
// (directly and transitively via observability.ts), pipeline.ts, and stages/seed-prompts.ts,
// so the db.ts mock must cover every binding any of them import or ESM named-import
// validation throws before a test runs.
// GOO-1019: the switch read is what these tests drive.
vi.mock("../kill-switches.ts", () => ({ CLOUD_VOICE_PAUSE_SECONDS: 300, cloudVoiceEnabled: vi.fn(async () => true) }));
vi.mock("../db.ts", () => ({
  // Required by the wholesale mock: the drain CALLS this, so a missing binding is
  // `undefined is not a function` at drain time, not a module-init failure.
  entryOwners: vi.fn(async () => new Map<string, string>()),
  enqueue: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => {}),
  sql: vi.fn(),
  retireMessage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
  getEntryAudio: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => ({ status: "running", attempt: 1 })),
  readJobs: vi.fn(async () => []),
  readSeedJobs: vi.fn(async () => []),
  readResynthesisJobs: vi.fn(async () => []),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  userExistsForWrite: vi.fn(async () => true),
  parkWithdrawnMessage: vi.fn(async () => {}),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({ processSeed: vi.fn(async () => {}) }));

import { config } from "../config.ts";
import { drainTranscription } from "../worker.ts";
import { entryOwners, failEntryAndJob, handOffMessage, readJobs, retireMessage } from "../db.ts";
import type { PipelineMessage } from "../db.ts";
import { processTranscription } from "../pipeline.ts";

import { cloudVoiceEnabled } from "../kill-switches.ts";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_ID, USER_ID]]));
});

const ENTRY_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

function take(readCt = 1, generation: number | null = 3): PipelineMessage {
  return { msgId: 7, readCt, entryId: ENTRY_ID, userId: USER_ID, generation };
}

/**
 * GOO-1019: the cloud_voice kill switch on the worker's long-take path. Off, nothing reaches
 * AssemblyAI and the take is re-sent as a fresh, delayed message, so a pause of any length never
 * spends its delivery attempts. An unreadable switch leaves the message for redelivery.
 */
describe("drainTranscription and the cloud_voice switch", () => {
  it("off: no submission, and the take is re-sent with its payload after the pause", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([take()]);
    vi.mocked(cloudVoiceEnabled).mockResolvedValueOnce(false);
    vi.mocked(handOffMessage).mockResolvedValueOnce(true);
    await drainTranscription();
    expect(processTranscription).not.toHaveBeenCalled();
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.transcription,
      7,
      { entry_id: ENTRY_ID, user_id: USER_ID, generation: 3 },
      300,
    );
    expect(retireMessage).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("off at the delivery ceiling: still held, never failed", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([take(config.maxAttempts + 1)]);
    vi.mocked(cloudVoiceEnabled).mockResolvedValueOnce(false);
    vi.mocked(handOffMessage).mockResolvedValueOnce(true);
    await drainTranscription();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(processTranscription).not.toHaveBeenCalled();
    expect(handOffMessage).toHaveBeenCalledTimes(1);
  });

  it("unreadable: left for redelivery, nothing sent, nothing retired", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([take()]);
    vi.mocked(cloudVoiceEnabled).mockResolvedValueOnce("unknown");
    await drainTranscription();
    expect(processTranscription).not.toHaveBeenCalled();
    expect(handOffMessage).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("on: transcribed as before", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([take()]);
    vi.mocked(cloudVoiceEnabled).mockResolvedValueOnce(true);
    await drainTranscription();
    expect(processTranscription).toHaveBeenCalledWith(ENTRY_ID, USER_ID, 3, 7);
  });
});
