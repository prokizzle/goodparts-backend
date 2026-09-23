import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * processTranscription's side of the same race: what it does once the reservation says the
 * take was re-owned rather than superseded.
 *
 * `skipped` makes drainTranscription archive the leased message. For a claim that is the
 * destructive answer — `claim_anonymous_data` cannot replace a message `pgmq.read` already
 * handed out, so archiving it leaves the entry at 'transcribing' with audio still in
 * Storage, no provider id, and nothing driving it until recover_unsubmitted_transcriptions'
 * 45 minutes elapse. The entry-owner branch earlier in this same function already had to
 * stop doing exactly this and hand off instead; this is the same fix one gate later.
 */
const ANON = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const DEST = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 4, ownerId: ANON })),
  getEntryAudio: vi.fn(async () => ({
    audioPath: "uid/j1.wav",
    transcriptProviderId: null,
    // The pre-claim snapshot. The claim commits between this read and the reservation,
    // which is why the owner mismatch is not caught by the branch above it.
    userId: ANON,
  })),
  getEntry: vi.fn(async () => ({
    id: "e1",
    user_id: DEST,
    transcript: null,
    cleaned_transcript: null,
    status: "transcribing",
    transcript_provider_id: null,
    analysis_error: null,
    analysis_error_code: null,
  })),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  recordTranscriptionSubmission: vi.fn(async () => true),
  failEntryAndJob: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  getJobStatus: vi.fn(async () => null),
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
  enqueueUnlessWithdrawn: vi.fn(async () => "enqueued"),
}));

import { processTranscription } from "../pipeline.ts";
import { config } from "../config.ts";
import { submitTranscription } from "../assemblyai.ts";
import { deleteAudio } from "../storage.ts";
import { getEntry, handOffMessage } from "../db.ts";
import { reserveTranscriptionSubmission } from "../withdrawalGate.ts";

const MSG_ID = 77;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(reserveTranscriptionSubmission).mockResolvedValue("moved");
  vi.mocked(handOffMessage).mockResolvedValue(true);
});

describe("a take re-owned before the submit is handed over, not dropped", () => {
  it("enqueues a replacement naming the new owner and retires the leased message", async () => {
    const res = await processTranscription("e1", ANON, 4, MSG_ID);

    expect(handOffMessage).toHaveBeenCalledWith(config.queues.transcription, MSG_ID, {
      entry_id: "e1",
      user_id: DEST,
      // This run's own generation. claim_anonymous_data rewrites pipeline_jobs.user_id and
      // leaves attempt alone, and the reservation only answers `moved` while the attempt
      // still matches — so the replacement must name the number the row holds now.
      generation: 4,
    });
    // handOffMessage archives in the same transaction that enqueues, so the drain must not
    // archive a second time.
    expect(res).toEqual({ status: "handed-off" });
    // Nothing irreversible happened: no upload, and the object the replacement needs is
    // still there.
    expect(submitTranscription).not.toHaveBeenCalled();
    expect(deleteAudio).not.toHaveBeenCalled();
  });

  it("reads the new owner from the entry row rather than the leased payload", async () => {
    await processTranscription("e1", ANON, 4, MSG_ID);

    // The payload uid is the account the claim is about to delete; the entry row moved
    // inside the claim's transaction and is the one source correct on both sides of it.
    expect(getEntry).toHaveBeenCalledWith("e1");
  });

  it("keeps the message leased when the handoff itself fails", async () => {
    vi.mocked(handOffMessage).mockResolvedValue(false);

    const res = await processTranscription("e1", ANON, 4, MSG_ID);

    // `retry` and not `skipped`: the leased message is still the only copy.
    expect(res.status).toBe("retry");
    expect(submitTranscription).not.toHaveBeenCalled();
  });

  it("keeps the message leased when there is no message id to hand over", async () => {
    const res = await processTranscription("e1", ANON, 4, null);

    expect(handOffMessage).not.toHaveBeenCalled();
    expect(res.status).toBe("retry");
    expect(submitTranscription).not.toHaveBeenCalled();
  });

  it("still archives a genuinely superseded generation", async () => {
    vi.mocked(reserveTranscriptionSubmission).mockResolvedValue("stale");

    const res = await processTranscription("e1", ANON, 4, MSG_ID);

    // A reset enqueued its own replacement; this message is redundant and archiving it is
    // what stops it paying for a second submission.
    expect(res.status).toBe("skipped");
    expect(handOffMessage).not.toHaveBeenCalled();
    expect(submitTranscription).not.toHaveBeenCalled();
  });
});
