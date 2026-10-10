import { beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1040, decision 032 option (b): every model-work queue checks the account for a begun delete
// when a message starts, and defers it (account-delete-gate.ts) rather than running or dropping it.
// GOO-1019: every switch on; kill-switches.test.ts covers the reads.
vi.mock("../kill-switches.ts", () => ({ CLOUD_VOICE_PAUSE_SECONDS: 300, cloudVoiceEnabled: vi.fn(async () => true) }));
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  retireMessage: vi.fn(async () => {}),
  entryOwners: vi.fn(async () => new Map<string, string>()),
  failEntryAndJob: vi.fn(async () => true),
  getEntry: vi.fn(async () => null),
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
  parkWithdrawnMessage: vi.fn(async () => {}),
  retireUnderBegunDelete: vi.fn(async () => "retired"),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({ processSeed: vi.fn(async () => {}) }));
vi.mock("../resynthesis.ts", () => ({
  processResynthesis: vi.fn(async () => "done"),
  handlePoisonResynthesis: vi.fn(async () => "resent"),
}));
vi.mock("../job-telemetry.ts", () => ({
  queueLength: vi.fn(async () => null),
  timeJob: vi.fn(async (_queue: string, _lease: unknown, _length: unknown, run: () => Promise<void>) => run()),
}));
vi.mock("../withdrawalGate.ts", () => ({
  collectionGate: vi.fn(async () => "proceed"),
  confirmEnforcedCollectionWithdrawals: vi.fn(async () => {}),
}));
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

import { deferWhileDeleteBegun } from "../account-delete-gate.ts";
import { DeleteBegunError } from "../stages/entry-alive-fence.ts";
import { config } from "../config.ts";
import {
  entryOwners,
  failEntryAndJob,
  parkWithdrawnMessage,
  readJobs,
  readResynthesisJobs,
  readSeedJobs,
  retireMessage,
} from "../db.ts";
import { processEntry, processPostEnrichment, processTranscription } from "../pipeline.ts";
import { handlePoisonResynthesis, processResynthesis } from "../resynthesis.ts";
import { processSeed } from "../stages/seed-prompts.ts";
import { collectionGate } from "../withdrawalGate.ts";
import {
  drainEntryPipeline,
  drainPostEnrichment,
  drainResynthesis,
  drainSeedPrompts,
  drainTranscription,
} from "../worker.ts";

const PAYLOAD_UID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OWNER = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const QUEUED = { entry_id: ENTRY, user_id: PAYLOAD_UID, generation: 2 };

const entryMessage = (readCt = 1) => ({
  msgId: 4,
  readCt,
  entryId: ENTRY,
  userId: PAYLOAD_UID,
  generation: 2,
  payload: QUEUED,
});
const seedMessage = { msgId: 5, readCt: 1, userId: OWNER, firstPart: null, focus: null, payload: { user_id: OWNER } };
const resynthesisMessage = (readCt = 1) => ({
  msgId: 6,
  readCt,
  userId: OWNER,
  partIds: [],
  personIds: [],
  epoch: 3,
  epochAborts: 0,
  payload: { user_id: OWNER, part_ids: [], person_ids: [], epoch: 3 },
});

beforeEach(() => {
  vi.clearAllMocks();
  // A claim re-owned the entry after it was queued: the gate is asked about the CURRENT owner.
  vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY, OWNER]]));
  vi.mocked(collectionGate).mockResolvedValue("proceed" as never);
  vi.mocked(deferWhileDeleteBegun).mockResolvedValue("proceed");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("entry_pipeline", () => {
  it("defers under a begun delete: not processed, not retired (the re-send retired it)", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainEntryPipeline();
    expect(deferWhileDeleteBegun).toHaveBeenCalledWith(config.queues.entryPipeline, 4, QUEUED, OWNER, ENTRY);
    expect(processEntry).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("a gate that could not answer leaves the lease: not processed, not retired", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("left");
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainEntryPipeline();
    expect(processEntry).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("is checked before the delivery ceiling, which would fail the entry", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage(config.maxAttempts + 1)] as never);
    await drainEntryPipeline();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("processes normally once the stamp is cleared", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainEntryPipeline();
    expect(processEntry).toHaveBeenCalled();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 4);
  });

  it("a delete begun mid-run releases the claimed job and re-sends it, never failing or retiring it", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    vi.mocked(processEntry).mockResolvedValueOnce({ status: "deferred", attempt: 3, ownerId: OWNER } as never);
    await drainEntryPipeline();
    expect(parkWithdrawnMessage).toHaveBeenCalledWith("entry_pipeline", 4, ENTRY, OWNER, 3, true);
    expect(retireMessage).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("a withdrawn account is parked as before, without asking the delete gate", async () => {
    vi.mocked(collectionGate).mockResolvedValue("stop" as never);
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainEntryPipeline();
    expect(deferWhileDeleteBegun).not.toHaveBeenCalled();
    expect(parkWithdrawnMessage).toHaveBeenCalled();
  });

  it("a hand-built message with no payload is re-sent with its own fields", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    const { payload: _payload, ...bare } = entryMessage();
    vi.mocked(readJobs).mockResolvedValueOnce([bare] as never);
    await drainEntryPipeline();
    expect(deferWhileDeleteBegun).toHaveBeenCalledWith(config.queues.entryPipeline, 4, QUEUED, OWNER, ENTRY);
  });
});

describe("post_enrichment", () => {
  it("defers under a begun delete: not processed, and NOT the always-retire", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainPostEnrichment();
    expect(deferWhileDeleteBegun).toHaveBeenCalledWith(config.queues.postEnrichment, 4, QUEUED, OWNER, ENTRY);
    expect(processPostEnrichment).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("a gate that could not answer leaves the lease rather than retiring it", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("left");
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainPostEnrichment();
    expect(processPostEnrichment).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("processes normally once the stamp is cleared", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainPostEnrichment();
    expect(processPostEnrichment).toHaveBeenCalled();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.postEnrichment, 4);
  });
});

describe("seed_prompts", () => {
  it("defers under a begun delete: no model call, not retired", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    vi.mocked(readSeedJobs).mockResolvedValueOnce([seedMessage] as never);
    await drainSeedPrompts();
    expect(deferWhileDeleteBegun).toHaveBeenCalledWith(config.queues.seedPrompts, 5, { user_id: OWNER }, OWNER, null);
    expect(processSeed).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  // Copilot (PR #967): a delete begun during the seed's model call is deferred like one begun
  // before it, not logged and retired.
  it("defers a seed whose model call met a begun delete, and does not retire it", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValueOnce("proceed").mockResolvedValueOnce("deferred");
    vi.mocked(processSeed).mockRejectedValueOnce(new DeleteBegunError(OWNER, 0));
    vi.mocked(readSeedJobs).mockResolvedValueOnce([seedMessage] as never);
    await drainSeedPrompts();
    expect(deferWhileDeleteBegun).toHaveBeenCalledTimes(2);
    expect(deferWhileDeleteBegun).toHaveBeenLastCalledWith(config.queues.seedPrompts, 5, { user_id: OWNER }, OWNER, null);
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("leaves the lease for redelivery when the delete ended before the deferral", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("proceed");
    vi.mocked(processSeed).mockRejectedValueOnce(new DeleteBegunError(OWNER, 0));
    vi.mocked(readSeedJobs).mockResolvedValueOnce([seedMessage] as never);
    await drainSeedPrompts();
    expect(processSeed).toHaveBeenCalled();
    expect(deferWhileDeleteBegun).toHaveBeenCalledTimes(2);
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("processes normally once the stamp is cleared", async () => {
    vi.mocked(readSeedJobs).mockResolvedValueOnce([seedMessage] as never);
    await drainSeedPrompts();
    expect(processSeed).toHaveBeenCalled();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.seedPrompts, 5);
  });
});

describe("resynthesis", () => {
  it("defers under a begun delete: not run, not retired", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesisMessage()] as never);
    await drainResynthesis();
    expect(deferWhileDeleteBegun).toHaveBeenCalledWith(
      config.queues.resynthesis,
      6,
      resynthesisMessage().payload,
      OWNER,
      null,
    );
    expect(processResynthesis).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("is checked before the poison path, which could retire the rebuild", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesisMessage(config.maxAttempts + 1)] as never);
    await drainResynthesis();
    expect(handlePoisonResynthesis).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("runs normally once the stamp is cleared", async () => {
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesisMessage()] as never);
    await drainResynthesis();
    expect(processResynthesis).toHaveBeenCalled();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.resynthesis, 6);
  });
});

describe("transcription", () => {
  it("is not gated: the provider gets only that take's own audio", async () => {
    vi.mocked(deferWhileDeleteBegun).mockResolvedValue("deferred");
    vi.mocked(readJobs).mockResolvedValueOnce([entryMessage()] as never);
    await drainTranscription();
    expect(deferWhileDeleteBegun).not.toHaveBeenCalled();
    expect(processTranscription).toHaveBeenCalled();
  });
});
