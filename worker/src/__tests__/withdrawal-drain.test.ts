import { describe, expect, it, vi, beforeEach } from "vitest";

// GOO-1040: the begun-delete gate (account-delete-gate.ts) lets every message through here.
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  retireMessage: vi.fn(async () => {}),
  entryOwners: vi.fn(async () => new Map<string, string>()),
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
  handOffMessage: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  parkWithdrawnMessage: vi.fn(async () => {}),
  admitVendorErasureKinds: vi.fn(async () => 0),
  analyticsIdsOwned: vi.fn(async () => false),
  markDeletionCovered: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  recordDeletionFailure: vi.fn(async () => {}),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({ processSeed: vi.fn(async () => {}) }));
// These tests count the withdrawal gate's own `sql` calls, so the drains' job telemetry
// (GOO-971, its own queries on the same mock) runs the work and asks nothing.
vi.mock("../job-telemetry.ts", () => ({
  queueLength: vi.fn(async () => null),
  timeJob: vi.fn(async (_queue: string, _lease: unknown, _length: unknown, run: () => Promise<void>) => run()),
}));

import { config } from "../config.ts";
import { drainEntryPipeline, drainPostEnrichment, drainTranscription } from "../worker.ts";
import { retireMessage, entryOwners, failEntryAndJob, getEntryAudio, parkWithdrawnMessage, readJobs, sql } from "../db.ts";
import { processEntry, processPostEnrichment, processTranscription } from "../pipeline.ts";

const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sql).mockResolvedValue([] as never);
  vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY, OWNER]]));
});

function message(readCt = 1) {
  return { msgId: 4, readCt, entryId: ENTRY, userId: OWNER, generation: null };
}

describe("drains stop a withdrawn account", () => {
  it("parks a transcription whose audio is still stored and does not fail it", async () => {
    vi.mocked(sql).mockResolvedValue([{ user_id: OWNER }] as never);
    vi.mocked(readJobs).mockResolvedValueOnce([message(config.maxAttempts + 1)] as never);
    vi.mocked(getEntryAudio).mockResolvedValue({
      audioPath: `${OWNER}/take.wav`,
      transcriptProviderId: null,
      userId: OWNER,
    });

    await drainTranscription();

    expect(processTranscription).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(parkWithdrawnMessage).toHaveBeenCalledWith("transcription", 4, ENTRY, OWNER, null);
    // The parking transaction owns archive + job release; the mock leaves only the gate read.
    expect(sql).toHaveBeenCalledTimes(1);
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("withholds an in-flight AssemblyAI transcript and registers it for erasure", async () => {
    vi.mocked(sql).mockResolvedValue([{ user_id: OWNER }] as never);
    vi.mocked(readJobs).mockResolvedValueOnce([message()] as never);
    vi.mocked(getEntryAudio).mockResolvedValue({
      audioPath: null,
      transcriptProviderId: "tid-9",
      userId: OWNER,
    });

    await drainTranscription();

    expect(processTranscription).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.transcription, 4);
    // The gate select only. Erasure waits until the webhook has the words.
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it("fails a withdrawn take that has neither audio nor a provider id", async () => {
    vi.mocked(sql).mockResolvedValue([{ user_id: OWNER }] as never);
    vi.mocked(readJobs).mockResolvedValueOnce([message()] as never);
    vi.mocked(getEntryAudio).mockResolvedValue({
      audioPath: null,
      transcriptProviderId: null,
      userId: OWNER,
    });

    await drainTranscription();

    expect(processTranscription).not.toHaveBeenCalled();
    expect(failEntryAndJob).toHaveBeenCalledWith(expect.any(String), "audio_missing", "audio_path missing", expect.any(Object));
    expect(retireMessage).toHaveBeenCalledWith(config.queues.transcription, 4);
  });

  it("leaves the message when the withdrawal lookup fails", async () => {
    vi.mocked(sql).mockRejectedValueOnce(new Error("db down"));
    vi.mocked(readJobs).mockResolvedValueOnce([message()] as never);

    await drainTranscription();

    expect(retireMessage).not.toHaveBeenCalled();
    expect(processTranscription).not.toHaveBeenCalled();
  });

  it("parks entry_pipeline instead of failing a withdrawn take at the ceiling", async () => {
    vi.mocked(sql).mockResolvedValue([{ user_id: OWNER }] as never);
    vi.mocked(readJobs).mockResolvedValueOnce([message(config.maxAttempts + 1)] as never);

    await drainEntryPipeline();

    expect(processEntry).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(parkWithdrawnMessage).toHaveBeenCalledWith("entry_pipeline", 4, ENTRY, OWNER, null);
  });

  it("drops post-enrichment without calling the model", async () => {
    vi.mocked(sql).mockResolvedValue([{ user_id: OWNER }] as never);
    vi.mocked(readJobs).mockResolvedValueOnce([message()] as never);

    await drainPostEnrichment();

    expect(processPostEnrichment).not.toHaveBeenCalled();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.postEnrichment, 4);
  });
});
