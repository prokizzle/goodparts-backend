import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The submit path's last gate, from processTranscription's side.
 *
 * An existence read here could be straddled: the withdrawal commits between the select and
 * the upload, and the audio reaches AssemblyAI anyway. What the submit path owes is a
 * RESERVATION — one transaction under the account lock — and these pin that it asks for one
 * and honours every answer, including the two the read could not produce.
 */
const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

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
vi.mock("../assemblyai.ts", () => ({ submitTranscription: vi.fn(async () => "t_1") }));
vi.mock("../sentry.ts", () => ({
  captureError: vi.fn(),
  initSentry: vi.fn(),
  flushSentry: vi.fn(async () => {}),
}));
vi.mock("../withdrawalGate.ts", () => ({
  collectionGate: vi.fn(async () => "proceed"),
  reserveTranscriptionSubmission: vi.fn(async () => "reserved"),
}));

import { processTranscription } from "../pipeline.ts";
import { submitTranscription } from "../assemblyai.ts";
import { deleteAudio } from "../storage.ts";
import { reserveTranscriptionSubmission } from "../withdrawalGate.ts";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(reserveTranscriptionSubmission).mockResolvedValue("reserved");
});

describe("processTranscription reserves the submit", () => {
  it("reserves against the account and the generation it claimed at", async () => {
    await processTranscription("e1", OWNER);

    expect(reserveTranscriptionSubmission).toHaveBeenCalledWith("e1", OWNER, 4);
    expect(submitTranscription).toHaveBeenCalled();
  });

  it("does not send the audio when the reservation sees the withdrawal", async () => {
    vi.mocked(reserveTranscriptionSubmission).mockResolvedValue("stop");

    const res = await processTranscription("e1", OWNER);

    expect(submitTranscription).not.toHaveBeenCalled();
    // The object survives: the take is parked, not destroyed.
    expect(deleteAudio).not.toHaveBeenCalled();
    expect(res).toEqual({ status: "withdrawn", attempt: 4, ownerId: OWNER });
  });

  it("leaves the take alone when the job moved under this run", async () => {
    vi.mocked(reserveTranscriptionSubmission).mockResolvedValue("stale");

    const res = await processTranscription("e1", OWNER);

    expect(submitTranscription).not.toHaveBeenCalled();
    expect(res.status).toBe("skipped");
  });

  it("keeps the message leased when the reservation could not be taken", async () => {
    vi.mocked(reserveTranscriptionSubmission).mockResolvedValue("unknown");

    const res = await processTranscription("e1", OWNER);

    expect(submitTranscription).not.toHaveBeenCalled();
    expect(res.status).toBe("retry");
  });
});
