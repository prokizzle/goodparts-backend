import { describe, it, expect, vi, beforeEach } from "vitest";

// Same complete-mock shape as pipeline-transcript-guard.test.ts — pipeline.ts imports
// every stage and each stage imports from db.ts, so every named binding must exist.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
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

import { config } from "../config.ts";
import { processEntry, processPostEnrichment } from "../pipeline.ts";
import {
  claimJob,
  failEntryAndJob,
  enqueue,
  getEntry,
  handOffMessage,
  userExists,
} from "../db.ts";
import { captureError } from "../sentry.ts";
import type { Stage } from "../stages/types.ts";

beforeEach(() => vi.clearAllMocks());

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

/** The exact error shape postgres.js threw live on 2026-08-19 (GOODPARTS-SERVER-F). */
const USER_GONE_FK = Object.assign(new Error('insert or update on table "memory" violates foreign key constraint "memory_user_id_fkey"'), {
  code: "23503",
  constraint_name: "memory_user_id_fkey",
});

function throwingStage(name: string, err: unknown): Stage {
  return { name, run: async () => { throw err; } } as Stage;
}

function countingStage(name: string, calls: string[]): Stage {
  return { name, run: async () => { calls.push(name); } } as Stage;
}

// GOO-510: delete_account cascade-deletes the user while post-enrichment is mid-run.
// The FK burst that produced Sentry errors (and auto-filed Linear dupes) on every
// deploy-verification probe must instead be a quiet skip — but ONLY when the user is
// confirmed gone, so a genuine FK bug against a live user still pages.
describe("processPostEnrichment when the user was deleted mid-run", () => {
  it("skips quietly: no Sentry, remaining stages not run, status skipped", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(userExists).mockResolvedValueOnce(false);
    const calls: string[] = [];
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
      countingStage("forecasting", calls),
      countingStage("embedding", calls),
    ]);
    expect(result.status).toBe("skipped");
    expect(calls).toEqual([]);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("re-enqueues instead of skipping when the entry was re-owned, not deleted", async () => {
    // "The uid this run started under is gone" has two causes wanting opposite responses.
    // delete_account means nothing is left to enrich. claim_anonymous_data means the entry
    // is alive under the destination account — skipping there costs a real user their
    // prompts, part summaries and memory, and drainPostEnrichment ALWAYS archives, so there
    // is no redelivery to fall back on. The entry row distinguishes them: it survives a
    // claim and does not survive a deletion.
    vi.mocked(getEntry)
      .mockResolvedValueOnce(ENTRY) // the run's own load, owner u1
      .mockResolvedValueOnce({ ...ENTRY, user_id: "destination" }); // re-owned since
    vi.mocked(userExists).mockResolvedValueOnce(false);
    const calls: string[] = [];

    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
      countingStage("forecasting", calls),
    ]);

    expect(result.status).toBe("skipped");
    // This run stops — ctx carries the old uid, so continuing would fail the same FK.
    expect(calls).toEqual([]);
    // But the work is handed to a fresh message under the current owner.
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), {
      entry_id: "e1",
      user_id: "destination",
    });
    // Still not a fault: a claim landing mid-run is expected, not a bug to page on.
    expect(captureError).not.toHaveBeenCalled();
  });

  it("asks the drain to keep the message when the replacement cannot be enqueued", async () => {
    // The re-enqueue IS the remedy. drainPostEnrichment archives unconditionally, so
    // swallowing a transient pgmq failure here would discard a live user's prompts,
    // summaries and memory for good.
    vi.mocked(getEntry)
      .mockResolvedValueOnce(ENTRY)
      .mockResolvedValueOnce({ ...ENTRY, user_id: "destination" });
    vi.mocked(userExists).mockResolvedValueOnce(false);
    vi.mocked(enqueue).mockRejectedValueOnce(new Error("pgmq unavailable"));

    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
    ]);

    expect(result.status).toBe("retry");
  });

  it("re-enqueues once, not once per concurrent stage", async () => {
    // The batch stages run concurrently, so several can be inside the re-own branch at the
    // same time. With the guard set only AFTER the lookup and the enqueue, each would
    // enqueue its own replacement and the entry would be post-enriched several times over,
    // at full LLM cost.
    vi.mocked(getEntry)
      .mockResolvedValueOnce(ENTRY)
      .mockResolvedValue({ ...ENTRY, user_id: "destination" });
    vi.mocked(userExists).mockResolvedValue(false);

    await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
      throwingStage("forecasting", USER_GONE_FK),
      throwingStage("embedding", USER_GONE_FK),
    ]);

    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("re-enqueues rather than skipping when the owner lookup itself fails", async () => {
    // A throw is not the same as no row. Reading it as "entry deleted" would skip, and
    // since drainPostEnrichment always archives, the work would be lost outright — so an
    // uncertain lookup hands the run back to the queue instead.
    vi.mocked(getEntry)
      .mockResolvedValueOnce(ENTRY)
      .mockRejectedValueOnce(new Error("db unreachable"));
    vi.mocked(userExists).mockResolvedValueOnce(false);

    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
    ]);

    expect(result.status).toBe("skipped");
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), {
      entry_id: "e1",
      user_id: "u1",
    });
  });

  it("does not re-enqueue when the entry is genuinely gone with its account", async () => {
    vi.mocked(getEntry)
      .mockResolvedValueOnce(ENTRY)
      .mockResolvedValueOnce(null); // cascade took the entry too
    vi.mocked(userExists).mockResolvedValueOnce(false);

    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
    ]);

    expect(result.status).toBe("skipped");
    expect(enqueue).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });

  it("still pages when the same FK error hits a LIVE user — a genuine bug", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(userExists).mockResolvedValueOnce(true);
    const calls: string[] = [];
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
      countingStage("forecasting", calls),
    ]);
    expect(result.status).toBe("done");
    expect(calls).toEqual(["forecasting"]);
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("reports AND keeps the work when the existence check itself throws", async () => {
    // The report half is GOO-510's contract and is unchanged: a failing probe is never
    // swallowed. What changed (GOO-659) is what happens to the work. This used to fall
    // through to the loud path and return 'done', which lets drainPostEnrichment archive
    // the message -- and an FK burst is most likely DURING a claim, exactly when the entry
    // is alive under a new owner. So the message is kept for redelivery instead; the next
    // run re-resolves the owner from the entry row.
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(userExists).mockRejectedValueOnce(new Error("db unreachable"));
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
    ]);
    expect(result.status).toBe("retry");
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("leaves non-FK failures on the existing loud path", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", Object.assign(new Error("no col"), { code: "42703" })),
    ]);
    expect(result.status).toBe("done");
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(userExists).not.toHaveBeenCalled();
  });
});

// GOO-659: the same two causes, on the entry pipeline this time — where the drain's
// per-user grouping makes a re-own worse than a lost run.
describe("processEntry when the entry moved under it", () => {
  it("hands a re-owned entry back BEFORE claiming, so the generation is untouched", async () => {
    // drainEntryPipeline groups a batch by the owner resolved BEFORE dispatch. A claim
    // committing after that snapshot leaves this message grouped under the anonymous uid
    // while the destination's own messages sit in another group — and both resolve to the
    // destination here, so they run concurrently. That is precisely the same-user overlap
    // the grouping exists to prevent. A fresh message is grouped correctly next read.
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, user_id: "destination" });
    const calls: string[] = [];

    const result = await processEntry("e1", "u1", [countingStage("cleanup", calls)], 7);

    expect(result.status).toBe("handed-off");
    // Not run under either owner: the point is that this message does not execute here.
    expect(calls).toEqual([]);
    // And it never claimed. claimJob increments attempt, so a stale message that claims
    // first bumps the generation out from under the destination's run — whose guarded
    // stage and completion writes then match nothing, discarding a whole pipeline's work.
    expect(claimJob).not.toHaveBeenCalled();
    expect(handOffMessage).toHaveBeenCalledWith(expect.anything(), 7, {
      entry_id: "e1",
      user_id: "destination",
    });
    expect(captureError).not.toHaveBeenCalled();
  });

  it("keeps the message when the handoff fails", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, user_id: "destination" });
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq unavailable"));

    const result = await processEntry("e1", "u1", [countingStage("cleanup", [])], 7);

    expect(result.status).toBe("retry");
  });

  it("skips quietly when the entry was deleted mid-run", async () => {
    // The account cascade removed the row. Failing here would write to a row that is gone,
    // push a failure to a deleted account and report it to Sentry as a fault.
    vi.mocked(getEntry)
      .mockResolvedValueOnce(ENTRY) // the run's own load
      .mockResolvedValueOnce(null); // gone by the time the FK error is diagnosed
    vi.mocked(userExists).mockResolvedValueOnce(false);

    const result = await processEntry("e1", "u1", [throwingStage("cleanup", USER_GONE_FK)], 7);

    expect(result.status).toBe("skipped");
    expect(captureError).not.toHaveBeenCalled();
  });
});

// The queue a handoff targets is not incidental (GOO-659). A copy-paste that sent
// post-enrichment work to entry_pipeline re-ran the whole pipeline AND tried to archive the
// message from a queue it was never on, so the handoff reported failure and the message
// looped until the poison guard ate it. Nothing asserted the queue, so every other test
// stayed green. These pin it.
describe("a re-own handoff targets its own queue", () => {
  it("post-enrichment hands back onto post_enrichment", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, user_id: "destination" });

    const result = await processPostEnrichment("e1", "u1", [countingStage("embedding", [])], 9);

    expect(result.status).toBe("handed-off");
    expect(handOffMessage).toHaveBeenCalledWith(config.queues.postEnrichment, 9, {
      entry_id: "e1",
      user_id: "destination",
    });
  });

  it("the entry pipeline hands back onto entry_pipeline", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, user_id: "destination" });

    const result = await processEntry("e1", "u1", [countingStage("cleanup", [])], 9);

    expect(result.status).toBe("handed-off");
    expect(handOffMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 9, {
      entry_id: "e1",
      user_id: "destination",
    });
  });
});

describe("the post-enrichment handoff waits for the batch", () => {
  it("does not publish the replacement while sibling stages are still running", async () => {
    // The batch stages run under mapWithConcurrency. Enqueueing from inside one of them
    // publishes the replacement while its siblings are in flight, and another worker can
    // pick it up at once -- re-running this entry's remaining stages alongside this
    // invocation, racing the shared per-user summary rows and paying for the LLM twice.
    vi.mocked(getEntry)
      .mockResolvedValueOnce(ENTRY)
      .mockResolvedValueOnce({ ...ENTRY, user_id: "destination" });
    vi.mocked(userExists).mockResolvedValueOnce(false);

    const order: string[] = [];
    vi.mocked(enqueue).mockImplementation(async () => {
      order.push("enqueue");
    });
    const slowStage: Stage = {
      name: "forecasting",
      run: async () => {
        await new Promise((r) => setTimeout(r, 5));
        order.push("slow-stage-finished");
      },
    } as Stage;

    // Four stages so the first two form the serial head and the last two run CONCURRENTLY
    // as the batch — the shape where a sibling is genuinely still in flight when the FK
    // fires. With fewer, the userGone flag stops the later stage before it ever starts and
    // the test would pass without exercising anything.
    await processPostEnrichment("e1", "u1", [
      countingStage("embedding", []),
      countingStage("summarizing_persons", []),
      throwingStage("synthesizing", USER_GONE_FK),
      slowStage,
    ]);

    // The stage that was still running when the FK fired settles BEFORE the replacement
    // becomes visible to any other worker.
    expect(order).toEqual(["slow-stage-finished", "enqueue"]);
  });
});
