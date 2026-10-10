import { beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1040: the begun-delete gate (account-delete-gate.ts) lets every message through here.
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

// Every drain times each message it runs (GOO-971). job-telemetry.ts itself is covered by
// job-telemetry.test.ts; this pins that all four drains wrap each message's work in timeJob,
// with the right queue, the message's lease and the depth read once for the batch, and that an
// empty batch asks nothing. Mock shape copied from drain-leases.test.ts.
// GOO-1019: every switch on; kill-switches.test.ts covers the reads.
vi.mock("../kill-switches.ts", () => ({ CLOUD_VOICE_PAUSE_SECONDS: 300, cloudVoiceEnabled: vi.fn(async () => true) }));
vi.mock("../db.ts", () => ({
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
vi.mock("../withdrawalGate.ts", () => ({
  collectionGate: vi.fn(async () => "proceed"),
  confirmEnforcedCollectionWithdrawals: vi.fn(async () => {}),
}));

// What each run did while timeJob held it: the queue, the lease, the depth, and whether the
// work ran inside the wrapper rather than beside it.
const timed: { queue: string; msgId: number; readCt: number; enqueuedAt: unknown; length: number | null; ran: boolean }[] = [];
vi.mock("../job-telemetry.ts", () => ({
  queueLength: vi.fn(async () => 6),
  timeJob: vi.fn(
    async (
      queue: string,
      lease: { msgId: number; readCt: number; enqueuedAt?: Date | null },
      length: number | null,
      run: () => Promise<void>,
    ) => {
      const record = { queue, msgId: lease.msgId, readCt: lease.readCt, enqueuedAt: lease.enqueuedAt, length, ran: false };
      timed.push(record);
      await run();
      record.ran = true;
    },
  ),
}));

import { config } from "../config.ts";
import { drainEntryPipeline, drainPostEnrichment, drainSeedPrompts, drainTranscription } from "../worker.ts";
import { entryOwners, readJobs, readSeedJobs } from "../db.ts";
import type { PipelineMessage, SeedMessage } from "../db.ts";
import { processEntry, processPostEnrichment, processTranscription } from "../pipeline.ts";
import { processSeed } from "../stages/seed-prompts.ts";
import { queueLength, timeJob } from "../job-telemetry.ts";

const USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY_A = "11111111-1111-1111-1111-111111111111";
const ENTRY_B = "22222222-2222-2222-2222-222222222222";
const ENQUEUED = new Date("2026-10-07T10:00:00.000Z");

function message(msgId: number, entryId: string): PipelineMessage {
  return { msgId, readCt: 1, entryId, userId: USER_ID, generation: null, enqueuedAt: ENQUEUED };
}

beforeEach(() => {
  vi.clearAllMocks();
  timed.length = 0;
  vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_A, USER_ID], [ENTRY_B, USER_ID]]));
  vi.mocked(readJobs).mockResolvedValue([message(41, ENTRY_A), message(42, ENTRY_B)]);
});

function expectBothTimed(queue: string): void {
  expect(queueLength).toHaveBeenCalledTimes(1);
  expect(queueLength).toHaveBeenCalledWith(queue);
  expect(timed).toEqual([
    { queue, msgId: 41, readCt: 1, enqueuedAt: ENQUEUED, length: 6, ran: true },
    { queue, msgId: 42, readCt: 1, enqueuedAt: ENQUEUED, length: 6, ran: true },
  ]);
}

describe("each drain times every message it runs", () => {
  it("transcription", async () => {
    await drainTranscription();
    expect(processTranscription).toHaveBeenCalledTimes(2);
    expectBothTimed(config.queues.transcription);
  });

  it("entry_pipeline", async () => {
    await drainEntryPipeline();
    expect(processEntry).toHaveBeenCalledTimes(2);
    expectBothTimed(config.queues.entryPipeline);
  });

  it("post_enrichment", async () => {
    await drainPostEnrichment();
    expect(processPostEnrichment).toHaveBeenCalledTimes(2);
    expectBothTimed(config.queues.postEnrichment);
  });

  it("seed_prompts", async () => {
    const seed = (msgId: number): SeedMessage => ({
      msgId,
      readCt: 1,
      enqueuedAt: ENQUEUED,
      userId: USER_ID,
      firstPart: null,
      focus: null,
    });
    vi.mocked(readSeedJobs).mockResolvedValueOnce([seed(41), seed(42)]);
    await drainSeedPrompts();
    expect(processSeed).toHaveBeenCalledTimes(2);
    expectBothTimed(config.queues.seedPrompts);
  });
});

describe("an empty batch", () => {
  it("reads no depth and times nothing", async () => {
    vi.mocked(readJobs).mockResolvedValue([]);
    vi.mocked(readSeedJobs).mockResolvedValue([]);
    await drainTranscription();
    await drainEntryPipeline();
    await drainPostEnrichment();
    await drainSeedPrompts();
    expect(queueLength).not.toHaveBeenCalled();
    expect(timeJob).not.toHaveBeenCalled();
  });
});
