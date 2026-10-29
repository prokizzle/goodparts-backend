import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The three call sites, from pipeline.ts's side.
 *
 * The gates and the register writes are unit-tested next door against a recording `sql`
 * double. A correct helper nobody calls is still the bug, and each of these three defects
 * WAS a missing call site rather than a wrong query, so this suite asserts the wiring:
 * that the submit path records the vendor copy inside the upload/create gap, that it still
 * records the transcript when its generation was superseded, and that the completion's
 * post-enrichment send goes through the locked gate rather than the bare enqueue.
 */
const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const UPLOAD = "https://cdn.assemblyai.com/upload/abc";

vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 4, ownerId: OWNER })),
  getEntryAudio: vi.fn(async () => ({
    audioPath: "uid/j1.wav",
    transcriptProviderId: null,
    userId: OWNER,
  })),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  recordTranscriptionSubmission: vi.fn(async () => true),
  failEntryAndJob: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../storage.ts", () => ({
  openAudioStream: vi.fn(async () => ({
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.close();
      },
    }),
    contentLength: 1,
  })),
  deleteAudio: vi.fn(async () => {}),
}));
// Stands in for the real two-request submit: it invokes the recorder exactly where
// assemblyai.ts does, between the upload and the create, so the wiring below is exercised
// without a fetch double.
vi.mock("../assemblyai.ts", () => ({
  submitTranscription: vi.fn(
    async (
      _audio: unknown,
      _url: string,
      _secret: string,
      _len: number | null,
      onVendorUpload?: ((u: string) => Promise<void>) | null,
    ) => {
      if (onVendorUpload) await onVendorUpload(UPLOAD);
      return "t_1";
    },
  ),
}));
vi.mock("../sentry.ts", () => ({
  captureError: vi.fn(),
  initSentry: vi.fn(),
  flushSentry: vi.fn(async () => {}),
}));
vi.mock("../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));
vi.mock("../withdrawalGate.ts", () => ({
  collectionGate: vi.fn(async () => "proceed"),
  reserveTranscriptionSubmission: vi.fn(async () => "reserved"),
  registerVendorUpload: vi.fn(async () => {}),
  settleVendorSubmission: vi.fn(async () => {}),
  enqueueUnlessWithdrawn: vi.fn(async () => "enqueued"),
}));

import { processEntry, processTranscription } from "../pipeline.ts";
import { enqueue, getEntry, recordTranscriptionSubmission, updateEntryForGeneration } from "../db.ts";
import { deleteAudio } from "../storage.ts";
import {
  enqueueUnlessWithdrawn,
  registerVendorUpload,
  settleVendorSubmission,
} from "../withdrawalGate.ts";
import type { Stage } from "../stages/types.ts";

const ENTRY = {
  id: "e1",
  user_id: OWNER,
  transcript: "I noticed the planner showing up again today.",
  cleaned_transcript: null,
  status: "received",
  transcript_provider_id: null,
  analysis_error: null,
  analysis_error_code: null,
};
const noopStage = { name: "cleaning", run: async () => {} } as Stage;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateEntryForGeneration).mockReset().mockResolvedValue(true);
  vi.mocked(recordTranscriptionSubmission).mockReset().mockResolvedValue(true);
  vi.mocked(settleVendorSubmission).mockReset().mockResolvedValue(undefined);
  vi.mocked(enqueueUnlessWithdrawn).mockReset().mockResolvedValue("enqueued");
});

describe("processTranscription records the vendor copy", () => {
  it("registers the upload under the entry's owner while the submit is still running", async () => {
    await processTranscription("e1", OWNER);

    // The owner from the entry row, not the queued payload: a claim that lands mid-run
    // leaves the payload naming an account the cascade is about to delete.
    //
    // And the ENTRY ANCHOR, third argument. It was added to registerVendorUpload's signature
    // with a null default and left unpassed at both call sites, which no test noticed because
    // this assertion listed two arguments and a two-argument call is exactly what the bug
    // looks like. Without the anchor the row can only be found by `user_id` — the account
    // claim_anonymous_data deletes — so an account that inherits the entry cannot see the
    // residue it inherited, which is the whole reason 20260923000013 added the column.
    expect(registerVendorUpload).toHaveBeenCalledWith(OWNER, UPLOAD, "e1");
  });

  it("settles the submission on the winning branch and retires the upload row", async () => {
    const res = await processTranscription("e1", OWNER);

    expect(res.status).toBe("done");
    expect(settleVendorSubmission).toHaveBeenCalledWith("e1", OWNER, UPLOAD, "t_1", true);
    expect(deleteAudio).toHaveBeenCalledWith("uid/j1.wav");
  });

  it("still records the transcript when the guarded write was refused", async () => {
    // The park released the job to 'pending' and the 20260920000014 trigger advanced the
    // generation, so recordTranscriptionSubmission's `j.attempt = ${attempt}` matches
    // nothing. AssemblyAI transcribes the recording regardless.
    vi.mocked(recordTranscriptionSubmission).mockResolvedValueOnce(false);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    expect(res.status).toBe("skipped");
    // The whole point: the losing branch used to end with the id only in this run's memory.
    expect(settleVendorSubmission).toHaveBeenCalledWith("e1", OWNER, UPLOAD, "t_1", false);
    // And the object still survives — it belongs to the run that replaced this one.
    expect(deleteAudio).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("does not fail the take when the bookkeeping write breaks in every round", async () => {
    // Rejects EVERY round, not just the first (it used to be a `mockRejectedValueOnce`).
    // A single rejection no longer reaches the end of the run — the settle is retried in
    // place now, because no redelivery and no sweep can do it later — so with one failure
    // this case would be asserting the happy path under a misleading name. The contract it
    // is here to pin is the one that survives the retries: an exhausted settle is REPORTED
    // and the run carries on. vendor-settle-retry.test.ts pins the retry itself and the two
    // report levels.
    vi.mocked(settleVendorSubmission).mockRejectedValue(new Error("deadlock detected"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    // Not best-effort as in optional — best-effort as in "must not throw HERE": a rejection
    // at this call site sits between the entry write and the delete, and audio_path is
    // already null, so a redelivery takes the already-submitted early return and the Storage
    // object is never removed.
    expect(res.status).toBe("done");
    expect(deleteAudio).toHaveBeenCalledWith("uid/j1.wav");
    // And the failure is not silent: the transcript is still reachable through the entry,
    // but the upload row it could not retire is counted as residue against this account
    // forever.
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("vendor settle exhausted"),
      "e1",
      "t_1",
      UPLOAD,
    );
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });
});

describe("processEntry sends post-enrichment through the locked gate", () => {
  it("uses the gated enqueue, not the unlocked one", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    const res = await processEntry("e1", OWNER, [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(enqueueUnlessWithdrawn).toHaveBeenCalledWith(expect.anything(), OWNER, {
      entry_id: "e1",
      user_id: OWNER,
      generation: 4,
    });
    // The bare primitive writes to a queue the confirming pass reads as evidence without
    // holding the lock that pass holds, which is the defect.
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("finishes the entry when the gate withholds the message", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(enqueueUnlessWithdrawn).mockResolvedValueOnce("stopped");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processEntry("e1", OWNER, [noopStage]);

    // Not a loss to fail over: post-enrichment is additive, the entry is already enriched,
    // and the account has asked us to stop deriving from it.
    expect(res).toEqual({ status: "done" });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
