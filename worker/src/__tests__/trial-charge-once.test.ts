import { describe, it, expect, vi, beforeEach } from "vitest";

// Same shape as pipeline-post-completion.test.ts: pipeline.ts pulls in every stage and each
// stage imports from db.ts, so the mock has to be complete or ESM named-import validation
// fails on a missing binding.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => "running"),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
  handOffMessage: vi.fn(async () => true),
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
  reserveTranscriptionSubmission: vi.fn(async () => "reserved"),
  registerVendorUpload: vi.fn(async () => {}),
  settleVendorSubmission: vi.fn(async () => {}),
  // The post-enrichment enqueue is no longer db.ts's unlocked `enqueue`: it takes the
  // account lock and re-checks the withdrawal in the same transaction that sends, so the
  // confirming pass cannot stamp effective_at with this message about to appear behind it.
  enqueueUnlessWithdrawn: vi.fn(async () => "enqueued"),
}));
vi.mock("../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import { processEntry } from "../pipeline.ts";
import { failEntryAndJob, getEntry, completeJob, chargeTrialOnce } from "../db.ts";
import { enqueueUnlessWithdrawn } from "../withdrawalGate.ts";
import { captureError } from "../sentry.ts";
import { sendEntryPush } from "../push-sender.ts";
import { endLiveActivities } from "../apns-sender.ts";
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
 * The trial is charged per ENTRY, exactly once, for the lifetime of that entry (GOO-551).
 *
 * The old `incrementTrial(userId)` was a bare `trial_entries_used + 1` keyed on nothing.
 * `reanalyze_entry` resets the job to pending and re-enqueues with no status guard, so a
 * user retrying an entry — including one the poison guard wrongly showed as failed — ran
 * the whole pipeline again and was charged a second of their five free entries, against a
 * hard cap, with no refund path and no reconciliation.
 *
 * The charge is keyed on the entry (`entries.trial_counted_at`), so a re-run cannot
 * re-charge. These tests pin the call shape; the predicate itself is proven against a real
 * database in integration/trial-charge-once.integration.test.ts, which is where a mocked
 * `sql` structurally cannot reach.
 */
describe("processEntry trial charging", () => {
  it("charges the entry, not the user, and exactly once per run", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(chargeTrialOnce).toHaveBeenCalledTimes(1);
    expect(chargeTrialOnce).toHaveBeenCalledWith("e1");
  });

  it("treats an already-charged entry as normal, not as an error", async () => {
    // A re-analysis of an entry that was already counted. Nothing went wrong: the charge
    // is once per entry by design, so the second run finding it spent is the guard
    // working. Reporting it would page on every legitimate retry.
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(chargeTrialOnce).mockResolvedValueOnce(false);

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(captureError).not.toHaveBeenCalled();
    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "completed");
  });

  it("still reports done when the charge rejects, and never fails the job", async () => {
    // The GOO-355 guarantee, carried over from incrementTrial: post-completion bookkeeping
    // must not be able to surface a finished entry to the user as failed.
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(chargeTrialOnce).mockRejectedValueOnce(new Error("deadlock detected"));

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "chargeTrialOnce", entryId: "e1" }),
      "warning",
    );
  });
});

/**
 * A completion that loses the race does nothing further (GOO-551).
 *
 * `completeJob` is now a guarded transition. When it reports that the job was already
 * 'done', another run finished this entry, and everything downstream — the trial charge,
 * the post-enrichment enqueue, the "your entry is ready" push, the Lock Screen card — has
 * already happened for it. Repeating any of them is a duplicate the user can see.
 */
describe("processEntry completion guard", () => {
  it("stops after a lost completion race and fires no post-completion effect", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(completeJob).mockResolvedValueOnce(false);

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "skipped" });
    expect(chargeTrialOnce).not.toHaveBeenCalled();
    expect(enqueueUnlessWithdrawn).not.toHaveBeenCalled();
    expect(sendEntryPush).not.toHaveBeenCalled();
    expect(endLiveActivities).not.toHaveBeenCalled();
    // A lost race is not a failure: the work is done, just not by this run.
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });

  it("runs every post-completion effect when the completion wins", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(chargeTrialOnce).toHaveBeenCalledTimes(1);
    expect(enqueueUnlessWithdrawn).toHaveBeenCalledTimes(1);
    expect(sendEntryPush).toHaveBeenCalledTimes(1);
    expect(endLiveActivities).toHaveBeenCalledTimes(1);
  });
});
