import { beforeEach, expect, it, vi } from "vitest";

// GOO-1040: the begun-delete gate (account-delete-gate.ts) lets every message through here.
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

// The drains hold their batch's leases for as long as the batch runs (GOO-751). The keeper
// itself is covered by lease-keeper.test.ts; this pins that each drain wraps ALL of its
// work in it, with the right queue and every leased id. Mock shape copied from
// entry-pipeline-poison-guard.test.ts.
// GOO-1019: every switch on; kill-switches.test.ts covers the reads.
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

const held: { queue: string; ids: { msgId: number; readCt: number }[]; active: boolean }[] = [];
const seen: boolean[] = [];
vi.mock("../lease-keeper.ts", () => ({
  withLeases: vi.fn(async (queue: string, ids: { msgId: number; readCt: number }[], work: () => Promise<unknown>) => {
    const lease = { queue, ids, active: true };
    held.push(lease);
    try {
      return await work();
    } finally {
      lease.active = false;
    }
  }),
}));

import { config } from "../config.ts";
import { drainEntryPipeline, drainPostEnrichment, drainTranscription } from "../worker.ts";
import { entryOwners, readJobs } from "../db.ts";
import type { PipelineMessage } from "../db.ts";
import { processEntry, processPostEnrichment, processTranscription } from "../pipeline.ts";

const USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY_A = "11111111-1111-1111-1111-111111111111";
const ENTRY_B = "22222222-2222-2222-2222-222222222222";

function message(msgId: number, entryId: string): PipelineMessage {
  return { msgId, readCt: msgId - 40, entryId, userId: USER_ID, generation: null };
}

beforeEach(() => {
  vi.clearAllMocks();
  held.length = 0;
  seen.length = 0;
  vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_A, USER_ID], [ENTRY_B, USER_ID]]));
  vi.mocked(readJobs).mockResolvedValue([message(41, ENTRY_A), message(42, ENTRY_B)]);
});

function leaseWasHeldDuring(fn: ReturnType<typeof vi.fn>): void {
  expect(fn).toHaveBeenCalledTimes(2);
  expect(seen).toEqual([true, true]);
  expect(held).toHaveLength(1);
  expect(held[0]!.ids).toEqual([
    { msgId: 41, readCt: 1 },
    { msgId: 42, readCt: 2 },
  ]);
  expect(held[0]!.active).toBe(false);
}

it("holds the entry-pipeline batch's leases while every message runs", async () => {
  vi.mocked(processEntry).mockImplementation(async () => {
    // Recorded, not asserted here: the drain catches a throw from this call, which would
    // swallow a failed expect.
    seen.push(held[0]?.active === true);
    return { status: "done" } as never;
  });
  await drainEntryPipeline();
  expect(held[0]!.queue).toBe(config.queues.entryPipeline);
  leaseWasHeldDuring(vi.mocked(processEntry));
});

it("holds the post-enrichment batch's leases while every message runs", async () => {
  vi.mocked(processPostEnrichment).mockImplementation(async () => {
    // Recorded, not asserted here: the drain catches a throw from this call, which would
    // swallow a failed expect.
    seen.push(held[0]?.active === true);
    return { status: "done" } as never;
  });
  await drainPostEnrichment();
  expect(held[0]!.queue).toBe(config.queues.postEnrichment);
  leaseWasHeldDuring(vi.mocked(processPostEnrichment));
});

it("holds the transcription batch's leases while every message runs", async () => {
  vi.mocked(processTranscription).mockImplementation(async () => {
    // Recorded, not asserted here: the drain catches a throw from this call, which would
    // swallow a failed expect.
    seen.push(held[0]?.active === true);
    return { status: "done" } as never;
  });
  await drainTranscription();
  expect(held[0]!.queue).toBe(config.queues.transcription);
  leaseWasHeldDuring(vi.mocked(processTranscription));
});
