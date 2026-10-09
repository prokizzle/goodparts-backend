import { beforeEach, describe, expect, it, vi } from "vitest";

// Same complete-mock shape as pipeline-user-gone.test.ts: pipeline.ts imports every stage and
// each stage imports from db.ts, so every named binding must exist. `sql` answers the epoch read.
const h = vi.hoisted(() => ({ epoch: 0 }));
vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) =>
    strings.join("?").includes("content_epoch") ? [{ content_epoch: h.epoch }] : [],
  ),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  retireHeldPostEnrichment: vi.fn(async () => "retired"),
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
vi.mock("../assemblyai.ts", () => ({ submitTranscription: vi.fn(async () => "t_1") }));
vi.mock("../sentry.ts", () => ({
  captureError: vi.fn(),
  initSentry: vi.fn(),
  flushSentry: vi.fn(async () => {}),
}));
vi.mock("../withdrawalGate.ts", () => ({
  collectionGate: vi.fn(async () => "proceed"),
  enqueueUnlessWithdrawn: vi.fn(async () => "sent"),
  registerVendorUpload: vi.fn(async () => {}),
  reserveTranscriptionSubmission: vi.fn(async () => "reserved"),
  settleVendorSubmission: vi.fn(async () => {}),
}));

import { config } from "../config.ts";
import { processEntry, processPostEnrichment } from "../pipeline.ts";
import { claimJob, enqueue, failEntryAndJob, getEntry, handOffMessage, retireHeldPostEnrichment } from "../db.ts";
import { captureError } from "../sentry.ts";
import {
  ContentEpochMovedError,
  DeleteBegunError,
  EPOCH_ABORT_REPORT_AT,
} from "../stages/entry-alive-fence.ts";
import type { Stage, StageContext } from "../stages/types.ts";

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

beforeEach(() => {
  vi.clearAllMocks();
  h.epoch = 0;
});

const moved = () => new ContentEpochMovedError("u1", 0, 1);

/** A stage that records the epoch it ran under, then throws `err` (if any). */
function stage(name: string, seen: (StageContext["contentEpoch"] | undefined)[], err?: unknown): Stage {
  return {
    name,
    run: async (ctx: StageContext) => {
      seen.push(ctx.contentEpoch);
      if (err !== undefined) throw err;
    },
  } as Stage;
}

describe("processPostEnrichment under the content epoch (GOO-1040)", () => {
  it("reads the account's epoch before any stage and hands it to every stage", async () => {
    h.epoch = 4;
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    const result = await processPostEnrichment("e1", "u1", [stage("a", seen), stage("b", seen), stage("c", seen)]);
    expect(result.status).toBe("done");
    expect(seen).toEqual([
      { userId: "u1", value: 4 },
      { userId: "u1", value: 4 },
      { userId: "u1", value: 4 },
    ]);
  });

  it("stops on a moved epoch, reports nothing to Sentry, and re-enqueues the entry once with its generation", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    // Two serial head stages, so the abort in the first one is seen before the second runs.
    const result = await processPostEnrichment("e1", "u1", [stage("a", seen, moved()), stage("b", seen)], 41, 3);
    expect(seen).toHaveLength(1);
    expect(captureError).not.toHaveBeenCalled();
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.postEnrichment,
      41,
      { entry_id: "e1", user_id: "u1", generation: 3, epoch_aborts: 1 },
    );
    expect(result.status).toBe("handed-off");
  });

  it("counts the aborts: a delivery already aborted once is re-enqueued with two", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    await processPostEnrichment("e1", "u1", [stage("a", [], moved())], null, null, 1);
    expect(enqueue).toHaveBeenCalledWith(config.queues.postEnrichment, { entry_id: "e1", user_id: "u1", epoch_aborts: 2 });
  });

  it("never drops the run, and never delays it: however many aborts, it is re-enqueued visible at once", async () => {
    // A delayed re-send is a q_post_enrichment row with a future vt, which begin_entry_delete still
    // counts as live (entry_in_flight): it would keep this entry undeletable for the whole delay,
    // restarted by every further delete elsewhere. Visible at once, the entry is deletable again
    // within one run, as it was before the fence.
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const result = await processPostEnrichment("e1", "u1", [stage("a", [], moved())], 41, 3, 9);
    expect(result.status).toBe("handed-off");
    expect(handOffMessage).toHaveBeenCalledWith(config.queues.postEnrichment, 41, {
      entry_id: "e1",
      user_id: "u1",
      generation: 3,
      epoch_aborts: 10,
    });
    // Reported once per chain, when it reaches EPOCH_ABORT_REPORT_AT, not on every later pass.
    expect(captureError).not.toHaveBeenCalled();
  });

  it("reports a chain once, at warning level, when it reaches EPOCH_ABORT_REPORT_AT", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    await processPostEnrichment("e1", "u1", [stage("a", [], moved())], 41, 3, EPOCH_ABORT_REPORT_AT - 1);
    expect(handOffMessage).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "postEnrichmentEpochAbort" }),
      "warning",
    );
  });

  it("keeps the leased message when the re-enqueue fails", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq down"));
    const result = await processPostEnrichment("e1", "u1", [stage("a", [], moved())], 41, 3);
    expect(result.status).toBe("retry");
  });

  it("re-enqueues once even when several concurrent batch stages abort", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const stages = [stage("h1", []), stage("h2", []), stage("b1", [], moved()), stage("b2", [], moved()), stage("b3", [], moved())];
    await processPostEnrichment("e1", "u1", stages, 41, 3);
    expect(handOffMessage).toHaveBeenCalledTimes(1);
  });

  it("skips an entry under a begun single-entry delete before any stage, retiring it under the lock", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, deleting_at: "2026-10-08T00:00:00Z" });
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    const result = await processPostEnrichment("e1", "u1", [stage("a", seen)], 41, 3);
    expect(result.status).toBe("skipped");
    expect(seen).toEqual([]);
    expect(retireHeldPostEnrichment).toHaveBeenCalledWith("e1", 41);
    // Recoverable now: the send stamped post_enrichment_held_at and cancel_entry_delete re-sends.
    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "postEnrichmentDeleting", entryId: "e1" }),
      "info",
    );
    expect(String(vi.mocked(captureError).mock.calls.at(-1)?.[0])).toContain("a cancel re-sends it");
  });

  it("leaves the delivery when the delete was cancelled between the read and the retire", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, deleting_at: "2026-10-08T00:00:00Z" });
    vi.mocked(retireHeldPostEnrichment).mockResolvedValueOnce("reinstated");
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    const result = await processPostEnrichment("e1", "u1", [stage("a", seen)], 41, 3);
    // The cancel counted this leased message as queued and sent none: it is the only copy.
    expect(result.status).toBe("retry");
    expect(seen).toEqual([]);
  });

  it("leaves the delivery when the conditional retire fails", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, deleting_at: "2026-10-08T00:00:00Z" });
    vi.mocked(retireHeldPostEnrichment).mockRejectedValueOnce(new Error("db down"));
    const result = await processPostEnrichment("e1", "u1", [stage("a", [])], 41, 3);
    expect(result.status).toBe("retry");
  });

  it("carries the abort count through a re-own handoff, so a claim cannot reset the chain", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, user_id: "destination" });
    await processPostEnrichment("e1", "u1", [stage("a", [])], 41, 3, 2);
    expect(handOffMessage).toHaveBeenCalledWith(config.queues.postEnrichment, 41, {
      entry_id: "e1",
      user_id: "destination",
      generation: 3,
      epoch_aborts: 2,
    });
  });
});

describe("processEntry under the content epoch (GOO-1040)", () => {
  it("runs a stage again under the fresh epoch when a delete moved it mid-stage, and completes", async () => {
    vi.mocked(getEntry).mockResolvedValue(ENTRY);
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    let calls = 0;
    const flaky = {
      name: "analyzing",
      run: async (ctx: StageContext) => {
        seen.push(ctx.contentEpoch);
        calls += 1;
        if (calls === 1) {
          h.epoch = 1;
          throw moved();
        }
      },
    } as Stage;
    const result = await processEntry("e1", "u1", [flaky], 9, 1);
    expect(result.status).toBe("done");
    expect(seen).toEqual([
      { userId: "u1", value: 0 },
      { userId: "u1", value: 1 },
    ]);
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("never fails the live take for deletes elsewhere: each moved epoch runs the stage again", async () => {
    vi.mocked(getEntry).mockResolvedValue(ENTRY);
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    // Five deletes of other entries, each committing while this stage waits on its model call.
    const burst = {
      name: "analyzing",
      run: async (ctx: StageContext) => {
        seen.push(ctx.contentEpoch);
        if (h.epoch < 5) {
          h.epoch += 1;
          throw moved();
        }
      },
    } as Stage;
    const result = await processEntry("e1", "u1", [burst], 9, 1);
    expect(result.status).toBe("done");
    expect(seen.map((e) => e?.value)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("re-reads the epoch for the entry's owner after a claim moved it, not the uid the run started under", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY).mockResolvedValue({ ...ENTRY, user_id: "destination" });
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    let calls = 0;
    const claimed = {
      name: "analyzing",
      run: async (ctx: StageContext) => {
        seen.push(ctx.contentEpoch);
        calls += 1;
        if (calls === 1) throw new ContentEpochMovedError("u1", 0, 0);
      },
    } as Stage;
    const result = await processEntry("e1", "u1", [claimed], 9, 1);
    expect(result.status).toBe("done");
    expect(seen).toEqual([
      { userId: "u1", value: 0 },
      { userId: "destination", value: 0 },
    ]);
  });

  it("does not loop on an abort that no committed change explains: it fails like any other stage error", async () => {
    vi.mocked(getEntry).mockResolvedValue(ENTRY);
    let calls = 0;
    const stuck = {
      name: "analyzing",
      run: async () => {
        calls += 1;
        throw moved();
      },
    } as Stage;
    const result = await processEntry("e1", "u1", [stuck], 9, 1);
    expect(calls).toBe(1);
    expect(result.status).toBe("failed");
    expect(failEntryAndJob).toHaveBeenCalledTimes(1);
  });
});

describe("a delete begun on the account mid-run (GOO-1040, option b)", () => {
  it("processEntry stops without re-running the stage or failing the take, and answers deferred", async () => {
    vi.mocked(getEntry).mockResolvedValue(ENTRY);
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    const later: (StageContext["contentEpoch"] | undefined)[] = [];
    const result = await processEntry(
      "e1",
      "u1",
      [stage("analyzing", seen, new DeleteBegunError("u1", 0)), stage("mapping", later)],
      9,
      1,
    );
    // One run of the stage, no re-run under the stamp, and nothing after it.
    expect(seen).toHaveLength(1);
    expect(later).toHaveLength(0);
    expect(result).toEqual({ status: "deferred", attempt: 1, ownerId: "u1" });
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });

  it("processPostEnrichment stops and re-enqueues, as for a moved epoch: never writes, never drops", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    const result = await processPostEnrichment(
      "e1",
      "u1",
      [stage("a", seen, new DeleteBegunError("u1", 0)), stage("b", seen)],
      41,
      3,
    );
    expect(seen).toHaveLength(1);
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.postEnrichment,
      41,
      { entry_id: "e1", user_id: "u1", generation: 3, epoch_aborts: 1 },
    );
    expect(result.status).toBe("handed-off");
  });
});

describe("processEntry when the claim trigger refuses a take under a begun delete (GOO-1040)", () => {
  it("answers skipped, runs no stage and writes no failure, so the drain retires the message", async () => {
    // pipeline_jobs_refuse_claim_while_deleting returns null from the BEFORE trigger, so the
    // claiming UPDATE ... RETURNING yields no row: the same null as a superseded generation.
    vi.mocked(getEntry).mockResolvedValue({ ...ENTRY, status: "received", deleting_at: "2026-10-08T00:00:00Z" });
    vi.mocked(claimJob).mockResolvedValueOnce(null);
    const seen: (StageContext["contentEpoch"] | undefined)[] = [];
    const result = await processEntry("e1", "u1", [stage("analyzing", seen)], 9, 2);
    expect(result.status).toBe("skipped");
    expect(seen).toEqual([]);
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });
});
