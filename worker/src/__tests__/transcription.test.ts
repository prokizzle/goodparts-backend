import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../db.ts", () => ({
  // pipeline.ts imports these too (transitively re-exercised by other stages);
  // keep the mock complete so ESM named-import validation doesn't choke on a
  // missing binding, even though processTranscription only touches the ones
  // actually asserted on below.
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1 })),
  getEntryAudio: vi.fn(async () => ({ audioPath: "uid/j1.wav", transcriptProviderId: null })),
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
  // Matches openAudioStream's contract: an UNREAD stream plus the declared length. The
  // stream is never consumed here because submitTranscription is mocked too — what these
  // tests pin is the ordering and the arguments, not the transfer.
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

import { processTranscription, assertTranscriptionCallbackConfigured } from "../pipeline.ts";
import { openAudioStream, deleteAudio } from "../storage.ts";
import { submitTranscription } from "../assemblyai.ts";
import { claimJob, getEntryAudio, updateEntry, failJob } from "../db.ts";
import { captureError } from "../sentry.ts";
import { config } from "../config.ts";

beforeEach(() => vi.clearAllMocks());

describe("processTranscription", () => {
  it("streams to AssemblyAI without materialising the take, then deletes the object", async () => {
    const res = await processTranscription("e1", "u1");

    expect(openAudioStream).toHaveBeenCalledWith("uid/j1.wav");
    expect(submitTranscription).toHaveBeenCalled();
    expect(deleteAudio).toHaveBeenCalledWith("uid/j1.wav");
    expect(res.status).toBe("done");
  });

  it("submits with a webhook URL carrying the entry id and the configured webhook secret", async () => {
    await processTranscription("e1", "u1");

    expect(submitTranscription).toHaveBeenCalledWith(
      expect.any(ReadableStream),
      expect.stringContaining("/webhooks/transcription?entry_id=e1"),
      config.transcriptionWebhookSecret,
      // Passed through from Storage so the upload stays length-delimited rather than
      // chunked — see submitTranscription's contentLength parameter.
      1,
    );
  });

  it("persists the provider transcript id and clears audio_path before deleting the object", async () => {
    await processTranscription("e1", "u1");

    expect(updateEntry).toHaveBeenCalledWith("e1", {
      audio_path: null,
      transcript_provider_id: "t_1",
    });
  });

  it("persists the provider transcript id BEFORE the irreversible delete (retry-safe ordering)", async () => {
    // If delete ran first and the subsequent updateEntry threw, pgmq would redeliver
    // the message and getEntryAudio would still return the original (never-cleared)
    // audioPath — so a retry's openAudioStream would hit an already-deleted object and
    // fail permanently, even though AssemblyAI may already hold/complete the
    // transcript. Persisting first (submission is durable) before touching the
    // object closes that gap.
    const calls: string[] = [];
    vi.mocked(updateEntry).mockImplementationOnce(async () => {
      calls.push("update");
    });
    vi.mocked(deleteAudio).mockImplementationOnce(async () => {
      calls.push("delete");
    });

    await processTranscription("e1", "u1");

    expect(calls).toEqual(["update", "delete"]);
  });

  it("does not delete the object when persisting the transcript id fails (object stays intact for retry)", async () => {
    vi.mocked(updateEntry).mockRejectedValueOnce(new Error("db unavailable"));

    await expect(processTranscription("e1", "u1")).rejects.toThrow("db unavailable");

    expect(deleteAudio).not.toHaveBeenCalled();
  });

  it("returns skipped without touching storage or AssemblyAI when the job is already claimed/terminal", async () => {
    vi.mocked(claimJob).mockResolvedValueOnce(null);

    const res = await processTranscription("e1", "u1");

    expect(res).toEqual({ status: "skipped" });
    expect(openAudioStream).not.toHaveBeenCalled();
    expect(submitTranscription).not.toHaveBeenCalled();
  });

  it("fails the job and marks the entry failed when audio_path AND transcript_provider_id are both missing (genuine failure)", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: null });

    const res = await processTranscription("e1", "u1");

    expect(res).toEqual({ status: "failed", error: "audio_path missing" });
    expect(updateEntry).toHaveBeenCalledWith("e1", {
      status: "failed",
      analysis_error: "audio missing",
    });
    expect(failJob).toHaveBeenCalledWith("e1", "audio_path missing");
    expect(openAudioStream).not.toHaveBeenCalled();
    expect(submitTranscription).not.toHaveBeenCalled();
  });

  it("reports the audio_path-missing terminal failure to Sentry, matching processEntry's tag shape", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: null });

    await processTranscription("e1", "u1");

    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "processTranscription", entryId: "e1", userId: "u1" }),
    );
  });

  it("fails the job and marks the entry failed when no entry-audio row is found at all", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce(null);

    const res = await processTranscription("e1", "u1");

    expect(res).toEqual({ status: "failed", error: "audio_path missing" });
    expect(openAudioStream).not.toHaveBeenCalled();
  });

  it("reports the audio_path-missing terminal failure even when no entry-audio row exists at all", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce(null);

    await processTranscription("e1", "u1");

    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "processTranscription", entryId: "e1", userId: "u1" }),
    );
  });

  describe("redelivery of an already-submitted job (audio_path null, transcript_provider_id set)", () => {
    it("returns done without re-submitting to AssemblyAI", async () => {
      vi.mocked(getEntryAudio).mockResolvedValueOnce({
        audioPath: null,
        transcriptProviderId: "t_already_submitted",
      });

      const res = await processTranscription("e1", "u1");

      expect(res).toEqual({ status: "done" });
      expect(openAudioStream).not.toHaveBeenCalled();
      expect(submitTranscription).not.toHaveBeenCalled();
    });

    it("does not fail the entry or the job", async () => {
      vi.mocked(getEntryAudio).mockResolvedValueOnce({
        audioPath: null,
        transcriptProviderId: "t_already_submitted",
      });

      await processTranscription("e1", "u1");

      expect(updateEntry).not.toHaveBeenCalled();
      expect(failJob).not.toHaveBeenCalled();
    });

    it("does not report to Sentry (this is not an error, just a stale redelivery)", async () => {
      vi.mocked(getEntryAudio).mockResolvedValueOnce({
        audioPath: null,
        transcriptProviderId: "t_already_submitted",
      });

      await processTranscription("e1", "u1");

      expect(captureError).not.toHaveBeenCalled();
    });
  });

  describe("missing callback configuration", () => {
    // config is a plain object frozen only by TypeScript's `as const`; overwrite the
    // two fields at runtime and restore them afterwards.
    const mutable = config as unknown as { publicWebhookBase: string; transcriptionWebhookSecret: string };
    const original = { base: config.publicWebhookBase, secret: config.transcriptionWebhookSecret };
    afterEach(() => {
      mutable.publicWebhookBase = original.base;
      mutable.transcriptionWebhookSecret = original.secret;
    });

    it("refuses to submit (naming PUBLIC_WEBHOOK_BASE) when the webhook base is unset", async () => {
      mutable.publicWebhookBase = "";

      await expect(processTranscription("e1", "u1")).rejects.toThrow(/PUBLIC_WEBHOOK_BASE/);

      expect(submitTranscription).not.toHaveBeenCalled();
    });

    it("refuses to submit (naming TRANSCRIPTION_WEBHOOK_SECRET) when the webhook secret is unset", async () => {
      mutable.transcriptionWebhookSecret = "";

      await expect(processTranscription("e1", "u1")).rejects.toThrow(/TRANSCRIPTION_WEBHOOK_SECRET/);

      expect(submitTranscription).not.toHaveBeenCalled();
    });

    it("throws BEFORE the irreversible delete and before the entry/job are touched, so the pgmq retry path can recover", async () => {
      mutable.publicWebhookBase = "";

      await expect(processTranscription("e1", "u1")).rejects.toThrow();

      expect(deleteAudio).not.toHaveBeenCalled();
      expect(updateEntry).not.toHaveBeenCalled();
      expect(failJob).not.toHaveBeenCalled();
      // Not even the download runs — nothing irreversible has happened at all.
      expect(openAudioStream).not.toHaveBeenCalled();
    });

    it("still lets an already-submitted redelivery archive cleanly (it needs no callback config)", async () => {
      mutable.publicWebhookBase = "";
      mutable.transcriptionWebhookSecret = "";
      vi.mocked(getEntryAudio).mockResolvedValueOnce({
        audioPath: null,
        transcriptProviderId: "t_already_submitted",
      });

      // Must NOT throw: a healthy in-flight entry would otherwise loop to
      // maxAttempts and be wrongly failed just because the deploy is misconfigured.
      await expect(processTranscription("e1", "u1")).resolves.toEqual({ status: "done" });
    });
  });
});

describe("assertTranscriptionCallbackConfigured", () => {
  it("passes when both values are set", () => {
    expect(() => assertTranscriptionCallbackConfigured("https://w", "s")).not.toThrow();
  });

  it("names only the missing base", () => {
    expect(() => assertTranscriptionCallbackConfigured("", "s")).toThrow(
      /PUBLIC_WEBHOOK_BASE is not configured/,
    );
    expect(() => assertTranscriptionCallbackConfigured("", "s")).not.toThrow(
      /TRANSCRIPTION_WEBHOOK_SECRET/,
    );
  });

  it("names only the missing secret", () => {
    expect(() => assertTranscriptionCallbackConfigured("https://w", "")).toThrow(
      /TRANSCRIPTION_WEBHOOK_SECRET is not configured/,
    );
  });

  it("names both when both are missing", () => {
    expect(() => assertTranscriptionCallbackConfigured("", "")).toThrow(
      /PUBLIC_WEBHOOK_BASE and TRANSCRIPTION_WEBHOOK_SECRET are not configured/,
    );
  });

  it("treats whitespace-only values as missing", () => {
    expect(() => assertTranscriptionCallbackConfigured("   ", "  ")).toThrow(/not configured/);
  });
});
