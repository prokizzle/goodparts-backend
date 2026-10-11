import { beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1040: the begun-delete gate (account-delete-gate.ts) lets every message through here.
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

// worker.ts's module graph: db.ts (named and through the namespace), pipeline.ts, the seed and
// resynthesis handlers. Every binding a drain here reaches is listed.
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

import { config } from "../config.ts";
import {
  entryOwners,
  failEntryAndJob,
  getEntry,
  getEntryAudio,
  readJobs,
  readResynthesisJobs,
  retireMessage,
  retireUnderBegunDelete,
  type ResynthesisMessage,
} from "../db.ts";
import { processEntry } from "../pipeline.ts";
import { handlePoisonResynthesis, processResynthesis } from "../resynthesis.ts";
import { collectionGate } from "../withdrawalGate.ts";
import { drainEntryPipeline, drainResynthesis, drainTranscription } from "../worker.ts";

const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

const message = (readCt = 1) => ({ msgId: 4, readCt, entryId: ENTRY, userId: OWNER, generation: 2 });
const row = (over: Record<string, unknown>) =>
  ({
    id: ENTRY,
    user_id: OWNER,
    transcript: null,
    cleaned_transcript: null,
    status: "transcribing",
    transcript_provider_id: null,
    analysis_error: null,
    analysis_error_code: null,
    ...over,
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY, OWNER]]));
  vi.mocked(collectionGate).mockResolvedValue("proceed" as never);
  vi.mocked(failEntryAndJob).mockResolvedValue(true);
  vi.mocked(getEntry).mockResolvedValue(null);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("(a) failEntryAndJob under a begun delete (GOO-1040)", () => {
  /** A withdrawn account's take with neither audio nor a provider id: the 'unrecoverable' path. */
  function unrecoverable(readCt = 1): void {
    vi.mocked(collectionGate).mockResolvedValue("stop" as never);
    vi.mocked(readJobs).mockResolvedValueOnce([message(readCt)] as never);
    vi.mocked(getEntryAudio).mockResolvedValue({ audioPath: null, transcriptProviderId: null, userId: OWNER } as never);
    vi.mocked(failEntryAndJob).mockResolvedValue(false);
  }

  it("transcription 'unrecoverable' under a begun delete leaves the message, so a cancel still fails the take", async () => {
    // Below the delivery ceiling the message stays: delete_entry purges it, and after a cancel the
    // next delivery fails a take the cancel did not (one whose recording it still found).
    unrecoverable();
    vi.mocked(getEntry).mockResolvedValue(row({ deleting_at: "2026-10-08T00:00:00Z" }));
    await drainTranscription();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("transcription 'unrecoverable' under a begun delete past the delivery ceiling is retired, not redelivered forever", async () => {
    // A begun delete that is never finished nor cancelled would otherwise bring this message back
    // every visibility timeout. cancel_entry_delete fails a parked take with no recording itself.
    unrecoverable(config.maxAttempts + 1);
    vi.mocked(getEntry).mockResolvedValue(row({ deleting_at: "2026-10-08T00:00:00Z" }));
    await drainTranscription();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.transcription, 4);
  });

  it("transcription 'unrecoverable' after a cancel fails the take and retires the message", async () => {
    unrecoverable();
    vi.mocked(failEntryAndJob).mockResolvedValue(true);
    await drainTranscription();
    expect(failEntryAndJob).toHaveBeenCalledWith(ENTRY, "audio_missing", "audio_path missing", expect.anything());
    expect(retireMessage).toHaveBeenCalledWith(config.queues.transcription, 4);
  });

  it("transcription 'unrecoverable' already failed by an earlier delivery is retired", async () => {
    unrecoverable();
    vi.mocked(getEntry).mockResolvedValue(row({ status: "failed" }));
    await drainTranscription();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.transcription, 4);
  });

  it("transcription 'unrecoverable' without the stamp still leaves a stale write for redelivery (control)", async () => {
    unrecoverable();
    vi.mocked(getEntry).mockResolvedValue(row({}));
    await drainTranscription();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("entry pipeline at the delivery ceiling: a frozen entry's message is retired under the account lock", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([message(config.maxAttempts + 1)] as never);
    vi.mocked(failEntryAndJob).mockResolvedValue(false);
    vi.mocked(getEntry).mockResolvedValue(row({ status: "received", deleting_at: "2026-10-08T00:00:00Z" }));
    await drainEntryPipeline();
    expect(retireUnderBegunDelete).toHaveBeenCalledWith(config.queues.entryPipeline, ENTRY, 4);
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("entry pipeline at the ceiling: a cancel that commits before the retire leaves the message", async () => {
    // The cancel counted this leased message as queued and sent none: it is the take's only copy.
    vi.mocked(readJobs).mockResolvedValueOnce([message(config.maxAttempts + 1)] as never);
    vi.mocked(failEntryAndJob).mockResolvedValue(false);
    vi.mocked(getEntry).mockResolvedValue(row({ status: "received", deleting_at: "2026-10-08T00:00:00Z" }));
    vi.mocked(retireUnderBegunDelete).mockResolvedValueOnce("reinstated");
    await drainEntryPipeline();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("entry pipeline at the ceiling: a false with no stamp still keeps the message (control)", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([message(config.maxAttempts + 1)] as never);
    vi.mocked(failEntryAndJob).mockResolvedValue(false);
    vi.mocked(getEntry).mockResolvedValue(row({ status: "received" }));
    await drainEntryPipeline();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("entry pipeline at the ceiling: a failed stamp read keeps the message rather than guessing", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([message(config.maxAttempts + 1)] as never);
    vi.mocked(failEntryAndJob).mockResolvedValue(false);
    vi.mocked(getEntry).mockRejectedValue(new Error("db down"));
    await drainEntryPipeline();
    expect(retireMessage).not.toHaveBeenCalled();
  });
});

describe("(d) a claim the trigger refused is skipped and retired (GOO-1040)", () => {
  it("drainEntryPipeline retires a message whose processEntry found no claimable job", async () => {
    // pipeline_jobs_refuse_claim_while_deleting leaves the row as it was, so claimJob's UPDATE
    // returns no row and processEntry answers skipped (pipeline-content-epoch.test.ts).
    vi.mocked(readJobs).mockResolvedValueOnce([message()] as never);
    vi.mocked(processEntry).mockResolvedValueOnce({ status: "skipped" });
    await drainEntryPipeline();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 4);
  });
});

describe("drainResynthesis (GOO-1040)", () => {
  const resynthesis = (over: Partial<ResynthesisMessage> = {}): ResynthesisMessage => ({
    msgId: 9,
    readCt: 1,
    userId: OWNER,
    partIds: [],
    personIds: [],
    epoch: 1,
    epochAborts: 0,
    ...over,
  });

  it("retires a message the handler finished", async () => {
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesis()]);
    expect(await drainResynthesis()).toBe(1);
    expect(processResynthesis).toHaveBeenCalledTimes(1);
    expect(retireMessage).toHaveBeenCalledWith(config.queues.resynthesis, 9);
  });

  it.each(["gone", "malformed"] as const)("retires on %s", async (outcome) => {
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesis()]);
    vi.mocked(processResynthesis).mockResolvedValueOnce(outcome);
    await drainResynthesis();
    expect(retireMessage).toHaveBeenCalledWith(config.queues.resynthesis, 9);
  });

  it("leaves it on retry, and does not retire twice after a re-send", async () => {
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesis(), resynthesis({ msgId: 10 })]);
    vi.mocked(processResynthesis).mockResolvedValueOnce("retry").mockResolvedValueOnce("resent");
    // GOO-1048: a parked run was retired with its ids owed.
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesis({ msgId: 11 })]);
    vi.mocked(processResynthesis).mockResolvedValueOnce("parked");
    await drainResynthesis();
    await drainResynthesis();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("leaves it for redelivery when the handler throws outside its steps", async () => {
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesis()]);
    vi.mocked(processResynthesis).mockRejectedValueOnce(new Error("lookup failed"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await drainResynthesis();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("hands a poison message to the poison path without running it, and does not retire a fresh copy's original", async () => {
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([resynthesis({ readCt: config.maxAttempts + 1 })]);
    await drainResynthesis();
    expect(processResynthesis).not.toHaveBeenCalled();
    expect(handlePoisonResynthesis).toHaveBeenCalledTimes(1);
    // handOffMessage retired it with its replacement.
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("retires a poison message the poison path abandoned, and leaves one it could not re-send", async () => {
    vi.mocked(readResynthesisJobs).mockResolvedValueOnce([
      resynthesis({ readCt: config.maxAttempts + 1 }),
      resynthesis({ msgId: 10, readCt: config.maxAttempts + 1 }),
    ]);
    vi.mocked(handlePoisonResynthesis).mockResolvedValueOnce("abandoned").mockResolvedValueOnce("retry");
    await drainResynthesis();
    expect(retireMessage).toHaveBeenCalledTimes(1);
    expect(retireMessage).toHaveBeenCalledWith(config.queues.resynthesis, 9);
  });
});
