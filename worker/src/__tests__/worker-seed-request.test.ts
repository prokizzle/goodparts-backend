import { beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1137: a seed_prompts message of the new shape is {user_id}; its hints are keys in
// private.seed_prompt_requests. The drain reads the row only for that shape, hands processSeed the
// labels as the old message would have carried them, and deletes the row in the transaction that
// retires the message. Every path that leaves the message (deferral, redelivery) keeps the row.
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
vi.mock("../seed-requests.ts", () => ({
  readSeedRequest: vi.fn(async () => ({ firstPart: "The People-Pleaser", focus: "relationships" })),
  retireSeedRequest: vi.fn(async () => {}),
}));
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

import { deferWhileDeleteBegun } from "../account-delete-gate.ts";
import { config } from "../config.ts";
import { readSeedJobs, retireMessage, userExistsForWrite } from "../db.ts";
import { readSeedRequest, retireSeedRequest } from "../seed-requests.ts";
import { processSeed } from "../stages/seed-prompts.ts";
import { DeleteBegunError } from "../stages/entry-alive-fence.ts";
import { collectionGate } from "../withdrawalGate.ts";
import { drainSeedPrompts } from "../worker.ts";

const OWNER = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const request = (readCt = 1) => ({
  msgId: 7, readCt, userId: OWNER, firstPart: null, focus: null, fromRequest: true, payload: { user_id: OWNER },
});
const legacy = {
  msgId: 8, readCt: 1, userId: OWNER, firstPart: "Inner Critic", focus: "stress", fromRequest: false,
  payload: { user_id: OWNER, first_part: "Inner Critic", focus: "stress" },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("seed_prompts, request shape (GOO-1137)", () => {
  it("seeds from the row's labels and deletes the row as it retires the message", async () => {
    vi.mocked(readSeedJobs).mockResolvedValueOnce([request()] as never);
    await drainSeedPrompts();
    expect(readSeedRequest).toHaveBeenCalledWith(OWNER);
    expect(processSeed).toHaveBeenCalledWith(OWNER, "The People-Pleaser", "relationships");
    expect(retireSeedRequest).toHaveBeenCalledWith(config.queues.seedPrompts, 7, OWNER);
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("reads the row only after every gate, just before the model call", async () => {
    vi.mocked(collectionGate).mockResolvedValueOnce("proceed").mockResolvedValueOnce("stop");
    vi.mocked(readSeedJobs).mockResolvedValueOnce([request()] as never);
    await drainSeedPrompts();
    expect(readSeedRequest).not.toHaveBeenCalled();
    expect(processSeed).not.toHaveBeenCalled();
    // Dropped: retired, and the row with it.
    expect(retireSeedRequest).toHaveBeenCalledWith(config.queues.seedPrompts, 7, OWNER);
  });

  it("deletes the row when it retires a poison message, without reading it", async () => {
    vi.mocked(readSeedJobs).mockResolvedValueOnce([request(config.maxAttempts + 1)] as never);
    await drainSeedPrompts();
    expect(readSeedRequest).not.toHaveBeenCalled();
    expect(retireSeedRequest).toHaveBeenCalledWith(config.queues.seedPrompts, 7, OWNER);
  });

  it("keeps the row when the message is left for redelivery or deferred", async () => {
    vi.mocked(userExistsForWrite).mockRejectedValueOnce(new Error("down"));
    vi.mocked(readSeedJobs).mockResolvedValueOnce([request()] as never);
    await drainSeedPrompts();
    vi.mocked(deferWhileDeleteBegun).mockResolvedValueOnce("deferred");
    vi.mocked(readSeedJobs).mockResolvedValueOnce([request()] as never);
    await drainSeedPrompts();
    vi.mocked(processSeed).mockRejectedValueOnce(new DeleteBegunError(OWNER, 0));
    vi.mocked(deferWhileDeleteBegun).mockResolvedValueOnce("proceed").mockResolvedValueOnce("deferred");
    vi.mocked(readSeedJobs).mockResolvedValueOnce([request()] as never);
    await drainSeedPrompts();
    expect(retireSeedRequest).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
    // The deferral re-sends the request as it came: {user_id}, still the new shape.
    expect(deferWhileDeleteBegun).toHaveBeenCalledWith(config.queues.seedPrompts, 7, { user_id: OWNER }, OWNER, null);
  });

  it("leaves the message and the row for redelivery when the row read fails", async () => {
    // As with an unknown existence lookup: retiring would lose the onboarding prompts for good,
    // and the readCt ceiling still bounds a read that keeps failing.
    vi.mocked(readSeedRequest).mockRejectedValueOnce(new Error("read failed"));
    vi.mocked(readSeedJobs).mockResolvedValueOnce([request()] as never);
    await drainSeedPrompts();
    expect(processSeed).not.toHaveBeenCalled();
    expect(retireSeedRequest).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });
});

describe("seed_prompts, old shape", () => {
  it("seeds from the message as before and never touches the table", async () => {
    vi.mocked(readSeedJobs).mockResolvedValueOnce([legacy] as never);
    await drainSeedPrompts();
    expect(readSeedRequest).not.toHaveBeenCalled();
    expect(processSeed).toHaveBeenCalledWith(OWNER, "Inner Critic", "stress");
    expect(retireMessage).toHaveBeenCalledWith(config.queues.seedPrompts, 8);
    expect(retireSeedRequest).not.toHaveBeenCalled();
  });
});
