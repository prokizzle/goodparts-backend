import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The branch where the RECORDER rejects, not the create request.
 *
 * `/v2/upload` has already returned: AssemblyAI holds the whole recording. The fail-closed
 * abort then stops the create — correctly, because creating a transcript over audio we have
 * just failed to make erasable is the one thing this path exists to prevent — but it used to
 * take the upload URL down with the frame, and that URL is the only handle that ever exists
 * for a copy with no transcript.
 *
 * Nothing downstream can recover it. `deletion_register` is keyed on
 * `(artifact_kind, artifact_ref)` with no entry_id, so a later run cannot look up what this
 * one uploaded, and AssemblyAI publishes no list-uploads endpoint. The redelivery re-uploads
 * (audio_path is still set, recordTranscriptionSubmission never ran), so every aborted
 * attempt adds one more orphan. Once the entry finally succeeds or fails past the ceiling,
 * the in-flight readiness clause — bounded by `j.updated_at > now() - interval '45 minutes'`
 * — stops matching, and the next confirming pass stamps effective_at with
 * `unerased_vendor_copies = 0` over copies AssemblyAI still holds.
 *
 * The failures this branch can actually see are transient by construction:
 * reserveTranscriptionSubmission answers "unknown" on a database error and never reaches
 * the upload, so what is left is a deadlock, a lock/statement timeout, a dropped pooled
 * connection, or pool exhaustion at max: 5 — exactly the failures a second attempt moments
 * later wins. So the record is retried inside this run, before it returns.
 */
const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const UPLOAD = "https://cdn.assemblyai.com/upload/abc";

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });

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

// NOT mocked. The real submitTranscription is what wraps the recorder's rejection, and the
// pipeline's recovery reads the url off that error — mocking it away would leave both halves
// of the contract untested.
import { submitTranscription, VendorUploadUnrecordedError } from "../assemblyai.ts";
import { processTranscription } from "../pipeline.ts";
import { deleteAudio } from "../storage.ts";
import { captureError } from "../sentry.ts";
import { registerVendorUpload, settleVendorSubmission } from "../withdrawalGate.ts";

function uploadOnly(): ReturnType<typeof vi.fn> {
  return vi.fn(async (url: string) =>
    String(url).includes("/v2/upload") ? ok({ upload_url: UPLOAD }) : ok({ id: "t_1" }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(registerVendorUpload).mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe("the abort carries the upload url out with it", () => {
  it("throws a typed error naming the copy, instead of only the cause", async () => {
    const fetchMock = uploadOnly();
    vi.stubGlobal("fetch", fetchMock);

    const err = await submitTranscription(new Uint8Array([1]), "https://w/hook", "s", null, async () => {
      throw new Error("deadlock detected");
    }).then(
      () => null,
      (e: unknown) => e,
    );

    // Without the url on the error, the caller's only route to it is the hook's own
    // assignment landing before the await inside it — a silent dependency on statement
    // ordering inside a callback, on the one path where losing the value is permanent.
    expect(err).toBeInstanceOf(VendorUploadUnrecordedError);
    expect((err as VendorUploadUnrecordedError).uploadUrl).toBe(UPLOAD);
    // The operational fact still reaches the log line: a deadlock and a dropped connection
    // want different responses from whoever reads it.
    expect((err as Error).message).toContain("deadlock detected");
    // The fail-closed abort stands. Swallowing it and creating anyway trades an unnamed
    // upload for an unnamed TRANSCRIPT — billed, retained, and the artifact every readiness
    // predicate keys off.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/v2/upload");
  });
});

describe("processTranscription re-records a copy the recorder failed to write", () => {
  it("retries the record inside the same run and still sends no create request", async () => {
    const fetchMock = uploadOnly();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(registerVendorUpload)
      .mockRejectedValueOnce(new Error("deadlock detected"))
      .mockResolvedValueOnce(undefined);

    await expect(processTranscription("e1", OWNER)).rejects.toThrow("deadlock detected");

    // Twice, with the same url, owner and entry anchor: the second call is the recovery, and
    // the insert it repeats is `on conflict (artifact_kind, artifact_ref) do nothing`. The
    // anchor matters most on THIS path — a copy with no transcript id can only ever be found
    // through the entry, and only if the row carries it.
    expect(registerVendorUpload).toHaveBeenCalledTimes(2);
    expect(registerVendorUpload).toHaveBeenNthCalledWith(1, OWNER, UPLOAD, "e1");
    expect(registerVendorUpload).toHaveBeenNthCalledWith(2, OWNER, UPLOAD, "e1");
    // Still fail-closed, and still no transcript to settle or audio to delete.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settleVendorSubmission).not.toHaveBeenCalled();
    expect(deleteAudio).not.toHaveBeenCalled();
  });

  it("names the copy in the log and in Sentry when the retry fails too", async () => {
    const fetchMock = uploadOnly();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(registerVendorUpload).mockRejectedValue(new Error("deadlock detected"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(processTranscription("e1", OWNER)).rejects.toThrow("deadlock detected");

    // Evidence for residue accounting only, never a handle for erasure — there is no delete
    // for a bare upload. But an unnamed copy is the one outcome nothing can ever account for.
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("vendor upload left unrecorded"),
      "e1",
      UPLOAD,
      expect.anything(),
    );
    expect(captureError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ uploadUrl: UPLOAD, entryId: "e1", userId: OWNER }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it("does not re-record a copy the recorder already wrote", async () => {
    // Round four's case, which this must not disturb: the recorder committed and the CREATE
    // is what failed. The row already names the copy, so a second insert would be noise.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: UPLOAD }))
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}), text: async () => "" });
    vi.stubGlobal("fetch", fetchMock);

    await expect(processTranscription("e1", OWNER)).rejects.toThrow("assemblyai create failed: 503");

    expect(registerVendorUpload).toHaveBeenCalledTimes(1);
  });
});
