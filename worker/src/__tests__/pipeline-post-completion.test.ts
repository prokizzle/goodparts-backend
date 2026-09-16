import { describe, it, expect, vi, beforeEach } from "vitest";

// Same shape as pipeline-transcript-guard.test.ts: pipeline.ts pulls in every stage and each
// stage imports from db.ts, so the mock has to be complete or ESM named-import validation
// fails on a missing binding.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1 })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  failJob: vi.fn(async () => {}),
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
vi.mock("../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}) }));
vi.mock("../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import { processEntry } from "../pipeline.ts";
import { getEntry, failJob, completeJob, updateEntry, enqueue, chargeTrialOnce } from "../db.ts";
import { captureError } from "../sentry.ts";
import { sendEntryPush } from "../push-sender.ts";
import type { Stage } from "../stages/types.ts";

beforeEach(() => vi.clearAllMocks());

const ENTRY = {
  id: "e1",
  user_id: "u1",
  transcript: "I noticed the planner showing up again today.",
  cleaned_transcript: null,
  status: "received",
  transcript_provider_id: null,
  analysis_error: null,
  analysis_error_code: null,
};

const noopStage: Stage = { name: "cleaning", run: async () => {} };

/**
 * Post-completion bookkeeping must not be able to fail a finished entry.
 *
 * The trial charge and the enqueue run after updateEntry(enriched) and completeJob. Both are bare
 * `await sql` calls in db.ts, so a transient database or pgmq error rejects them. Before this
 * guard, that rejection fell into processEntry's catch, which calls failJob — overwriting a
 * completed job with an error and surfacing a successfully analysed entry to the user as
 * failed. The caller archives the message as terminal, so nothing ever retried it, and the
 * work genuinely was done so a redelivery would be skipped as stale anyway.
 */
describe("processEntry post-completion bookkeeping", () => {
  it("still reports done when the trial charge rejects, and never fails the job", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(chargeTrialOnce).mockRejectedValueOnce(new Error("deadlock detected"));

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(completeJob).toHaveBeenCalledWith("e1");
    expect(failJob).not.toHaveBeenCalled();
    // The entry stays enriched — nothing wrote a failed status over it.
    expect(updateEntry).toHaveBeenCalledWith("e1", { status: "enriched" });
    expect(updateEntry).not.toHaveBeenCalledWith("e1", expect.objectContaining({ status: "failed" }));
  });

  it("continues to post-enrichment even when the trial charge was the thing that failed", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(chargeTrialOnce).mockRejectedValueOnce(new Error("deadlock detected"));

    await processEntry("e1", "u1", [noopStage]);

    // Each effect is guarded independently, so one failing does not skip the next. If they
    // shared a try block, losing the trial charge would silently cost the user their
    // prompts and part summaries too.
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "completed");
  });

  it("still reports done when the post-enrichment enqueue rejects", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(enqueue).mockRejectedValueOnce(new Error("pgmq unavailable"));

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(failJob).not.toHaveBeenCalled();
  });

  it("reports the failure at warning rather than swallowing it", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    const boom = new Error("pgmq unavailable");
    vi.mocked(enqueue).mockRejectedValueOnce(boom);

    await processEntry("e1", "u1", [noopStage]);

    // Not silent: a lost enqueue means this entry never gets prompts or refreshed part
    // summaries, which is worth an alert even though it is not worth failing the entry.
    expect(captureError).toHaveBeenCalledWith(
      boom,
      { flow: "enqueuePostEnrichment", entryId: "e1", userId: "u1" },
      "warning",
    );
  });

  it("does not report anything when both effects succeed", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(chargeTrialOnce).toHaveBeenCalledWith("e1");
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(captureError).not.toHaveBeenCalled();
    expect(failJob).not.toHaveBeenCalled();
  });
});
