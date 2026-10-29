import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The branch where the SETTLE fails, after AssemblyAI has already answered the create.
 *
 * By this point the vendor holds both the upload and a transcript made from it, and
 * `settleVendorSubmission` is the only actor that ever closes those books: it retires the
 * `assemblyai_upload` row the recorder wrote, and — when `recordTranscriptionSubmission`
 * refused, so the id is NOT on the entry — files the transcript in `deletion_register` so
 * the deletion drain can erase it.
 *
 * Nothing downstream can do it later. The register is keyed on
 * `(artifact_kind, artifact_ref)` with no entry_id, so no sweep can look up what this run
 * uploaded, and the redelivery of this very message cannot either: on the recorded branch
 * `audio_path` is now null with a provider id set, which processTranscription answers with
 * the already-submitted early return; on the refused branch the guard that refused
 * (`e.audio_path = $path and j.attempt = $attempt`) is exactly the guard `claimJob` re-tests,
 * so the redelivery is skipped as a superseded generation. Whatever this run does not write
 * before it returns is not written.
 *
 * So the retry lives HERE, in the run, the same stance registerVendorUpload's own recovery
 * takes one step earlier (vendor-upload-record-retry.test.ts). The failures it can see are
 * the transient ones — a deadlock, a lock_timeout on lock_account_for_write, a dropped
 * pooled connection, pool exhaustion at max: 5 — which a second attempt moments later wins.
 *
 * What it must NOT do is throw. This call sits between the entry write and `deleteAudio`
 * with `audio_path` already null, so a rejection escaping here would strand the Storage
 * object: the redelivery takes the already-submitted early return and never deletes it. The
 * exhausted run therefore reports and carries on — at `error` when the transcript id died
 * with the frame, at `warning` when the entry still names it.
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
// assemblyai.ts does, between the upload and the create, so this file exercises the window
// AFTER the create has succeeded without a fetch double.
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
  VendorUploadUnrecordedError: class VendorUploadUnrecordedError extends Error {
    constructor(
      message: string,
      readonly uploadUrl: string,
    ) {
      super(message);
    }
  },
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

import { processTranscription, VENDOR_SETTLE_ROUNDS } from "../pipeline.ts";
import { recordTranscriptionSubmission } from "../db.ts";
import { deleteAudio } from "../storage.ts";
import { captureError } from "../sentry.ts";
import { settleVendorSubmission } from "../withdrawalGate.ts";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(recordTranscriptionSubmission).mockReset().mockResolvedValue(true);
  vi.mocked(settleVendorSubmission).mockReset().mockResolvedValue(undefined);
});

describe("processTranscription retries the vendor settle inside the run", () => {
  it("settles on the second attempt rather than leaving the books open", async () => {
    vi.mocked(settleVendorSubmission)
      .mockRejectedValueOnce(new Error("deadlock detected"))
      .mockResolvedValueOnce(undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    // The same call twice: the settle is idempotent by construction (the transcript insert
    // is `on conflict do nothing`/`do update`, the upload delete is keyed on a url).
    expect(settleVendorSubmission).toHaveBeenCalledTimes(2);
    expect(settleVendorSubmission).toHaveBeenNthCalledWith(2, "e1", OWNER, UPLOAD, "t_1", true);
    expect(res.status).toBe("done");
    expect(deleteAudio).toHaveBeenCalledWith("uid/j1.wav");
    // A failure this run recovered from is not a loss, so it does not page anyone.
    expect(captureError).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("stops after a bounded number of rounds and still finishes the take", async () => {
    vi.mocked(settleVendorSubmission).mockRejectedValue(new Error("deadlock detected"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    // Bounded, not a loop: the audio still has to be deleted at the end of this run, and a
    // worker that never returns holds its pgmq lease open until the visibility timeout.
    expect(settleVendorSubmission).toHaveBeenCalledTimes(VENDOR_SETTLE_ROUNDS);
    expect(VENDOR_SETTLE_ROUNDS).toBe(3);
    // The trade this call site was built around: audio_path is already null, so a throw
    // here would strand the Storage object rather than retry anything.
    expect(res.status).toBe("done");
    expect(deleteAudio).toHaveBeenCalledWith("uid/j1.wav");
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("names the upload row it could not retire, at warning: the entry still holds the id", async () => {
    vi.mocked(settleVendorSubmission).mockRejectedValue(new Error("deadlock detected"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await processTranscription("e1", OWNER);

    // The transcript is reachable through `public.entries` (the entry-anchored readiness
    // clause), so nothing is unerasable. What survives is the `assemblyai_upload` row,
    // which confirmOneCollectionWithdrawal counts into unerased_vendor_copies
    // UNCONDITIONALLY and no drain ever clears — a healthy submission reported as permanent
    // residue. Over-reporting is the safe direction, so this is a warning and not an error,
    // but it is permanent, so it is not silent either.
    expect(captureError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entryId: "e1", userId: OWNER, uploadUrl: UPLOAD }),
      "warning",
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("vendor settle exhausted"),
      "e1",
      "t_1",
      UPLOAD,
    );
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("reports at error when the entry never took the id and the settle never landed", async () => {
    // The park released the job to 'pending' and the 20260920000014 trigger advanced the
    // generation, so recordTranscriptionSubmission's `j.attempt = ${attempt}` matched
    // nothing. AssemblyAI transcribes the recording regardless.
    vi.mocked(recordTranscriptionSubmission).mockResolvedValueOnce(false);
    vi.mocked(settleVendorSubmission).mockRejectedValue(new Error("deadlock detected"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    // This is the unrecoverable one, and it must not sort with the optional after-completion
    // effects. `entries.transcript_provider_id` does not hold this id and never will, the
    // register row was not written, and the transcript id exists only in this frame: no
    // readiness clause can see it, the deletion drain has nothing to erase, and the id is
    // gone the moment this run returns. Sentry is the last place it is written down.
    expect(captureError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entryId: "e1", userId: OWNER, transcriptId: "t_1" }),
      "error",
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("vendor settle exhausted"),
      "e1",
      "t_1",
      UPLOAD,
    );
    // Unchanged on this branch: the object belongs to the run that replaced this one, and
    // the message is archived because its own generation is superseded — a redelivery would
    // be refused by claimJob, so keeping it leased would only burn deliveries.
    expect(res.status).toBe("skipped");
    expect(deleteAudio).not.toHaveBeenCalled();
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });
});
