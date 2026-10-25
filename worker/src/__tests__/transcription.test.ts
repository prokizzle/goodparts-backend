import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The owner is a real UUID, and `sql` is a working double, on purpose.
 *
 * `withdrawalGate.ts` is NOT mocked here: this suite is the one that walks the whole submit
 * path, and the last gate before the irreversible upload — `reserveTranscriptionSubmission`
 * — is part of that path. Two things used to make it a no-op without saying so. It returns
 * early for a non-uuid owner, so an owner of `"u1"` skipped the gate entirely; and it runs
 * its reservation inside `sql.begin`, which a bare `vi.fn()` does not have, so the one call
 * that did reach it would have thrown inside the gate's own try/catch and been reported as
 * `"unknown"`. Either way the suite would have kept passing while asserting nothing about
 * the gate. A real uuid and a transactional double make the path it claims to cover the
 * path it actually runs.
 *
 * `reservation` is what that double answers with, so a test can put a committed withdrawal
 * or a job that has moved on in front of the REAL gate rather than in place of it.
 */
const { OWNER, MOVED_OWNER, reservation, sqlDouble } = vi.hoisted(() => {
  const reservation = { withdrawn: false, jobHeld: true };
  const answer = (strings: unknown) => {
    const query = (strings as string[]).join("?");
    // The gate's existence check for an active collection withdrawal.
    if (query.includes("public.processing_withdrawals")) {
      return Promise.resolve([{ withdrawn: reservation.withdrawn }]);
    }
    // The reservation itself: the guarded re-stamp of this run's claimed job. No rows
    // means the job moved under this run (a reanalysis, or the recovery sweep).
    if (query.includes("update public.pipeline_jobs")) {
      return Promise.resolve(reservation.jobHeld ? [{ entry_id: "e1" }] : []);
    }
    return Promise.resolve([]);
  };
  const sqlDouble = Object.assign(vi.fn(answer), {
    begin: vi.fn(async (fn: (tx: unknown) => unknown) => fn(sqlDouble)),
  });
  return {
    OWNER: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    MOVED_OWNER: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    reservation,
    sqlDouble,
  };
});

vi.mock("../db.ts", () => ({
  // pipeline.ts imports these too (transitively re-exercised by other stages);
  // keep the mock complete so ESM named-import validation doesn't choke on a
  // missing binding, even though processTranscription only touches the ones
  // actually asserted on below.
  sql: sqlDouble,
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: OWNER })),
  getEntryAudio: vi.fn(async () => ({ audioPath: "uid/j1.wav", transcriptProviderId: null, userId: OWNER })),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  recordTranscriptionSubmission: vi.fn(async () => true),
  recordAudioDeleted: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  StaleGenerationError: class StaleGenerationError extends Error {},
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
  deleteAudio: vi.fn(async () => true),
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
import {
  claimJob,
  getEntryAudio,
  updateEntry,
  failEntryAndJob,
  recordTranscriptionSubmission,
  recordAudioDeleted,
} from "../db.ts";
import { captureError } from "../sentry.ts";
import { config } from "../config.ts";

/** Every query the reservation issued, in order, as flattened text. */
const queries = () => sqlDouble.mock.calls.map((call) => (call[0] as string[]).join("?"));

beforeEach(() => {
  vi.clearAllMocks();
  // An account that has not withdrawn, on a job this run still holds — the ordinary case
  // the rest of this suite is written against.
  reservation.withdrawn = false;
  reservation.jobHeld = true;
});

describe("processTranscription", () => {
  it("streams to AssemblyAI without materialising the take, then deletes the object", async () => {
    const res = await processTranscription("e1", OWNER);

    expect(openAudioStream).toHaveBeenCalledWith("uid/j1.wav");
    expect(submitTranscription).toHaveBeenCalled();
    expect(deleteAudio).toHaveBeenCalledWith("uid/j1.wav");
    expect(res.status).toBe("done");
  });

  it("times the delete once the provider confirmed it (GOO-596)", async () => {
    await processTranscription("e1", OWNER);

    expect(recordAudioDeleted).toHaveBeenCalledWith("e1", "uid/j1.wav", "t_1");
    expect(vi.mocked(recordAudioDeleted).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(deleteAudio).mock.invocationCallOrder[0],
    );
  });

  it("leaves the delete time unknown when the delete was not confirmed", async () => {
    vi.mocked(deleteAudio).mockResolvedValueOnce(false);

    const res = await processTranscription("e1", OWNER);

    expect(recordAudioDeleted).not.toHaveBeenCalled();
    expect(res.status).toBe("done");
  });

  it("submits with a webhook URL carrying the entry id and the configured webhook secret", async () => {
    await processTranscription("e1", OWNER);

    expect(submitTranscription).toHaveBeenCalledWith(
      expect.any(ReadableStream),
      expect.stringContaining("/webhooks/transcription?entry_id=e1"),
      config.transcriptionWebhookSecret,
      // Passed through from Storage so the upload stays length-delimited rather than
      // chunked — see submitTranscription's contentLength parameter.
      1,
      // The vendor-copy recorder. submitTranscription awaits it between /v2/upload and
      // /v2/transcript, which is the only moment the uploaded audio has a handle the
      // database can hold; an omitted argument here would put that window back.
      expect.any(Function),
    );
  });

  it("persists the provider transcript id and clears audio_path before deleting the object", async () => {
    await processTranscription("e1", OWNER);

    // Guarded on the audio_path this run opened: a re-admit during the upload puts a NEW
    // recording at a new path, and an unconditional write would clear ITS audio_path and
    // install this run's provider id over it (GOO-659).
    // The generation is part of the guard too: audio_path is NOT a unique admission token,
    // because the idempotent replay path re-admits a failed take against the SAME storage
    // path. Without it, an old upload completing after a re-admit installs its stale
    // provider id on the fresh take and the shared object is deleted underneath it.
    expect(recordTranscriptionSubmission).toHaveBeenCalledWith("e1", "uid/j1.wav", "t_1", 1);
  });

  it("persists the provider transcript id BEFORE the irreversible delete (retry-safe ordering)", async () => {
    // If delete ran first and the subsequent updateEntry threw, pgmq would redeliver
    // the message and getEntryAudio would still return the original (never-cleared)
    // audioPath — so a retry's openAudioStream would hit an already-deleted object and
    // fail permanently, even though AssemblyAI may already hold/complete the
    // transcript. Persisting first (submission is durable) before touching the
    // object closes that gap.
    const calls: string[] = [];
    vi.mocked(recordTranscriptionSubmission).mockImplementationOnce(async () => {
      calls.push("update");
      return true;
    });
    vi.mocked(deleteAudio).mockImplementationOnce(async () => {
      calls.push("delete");
      return true;
    });

    await processTranscription("e1", OWNER);

    expect(calls).toEqual(["update", "delete"]);
  });

  it("does not delete the object when persisting the transcript id fails (object stays intact for retry)", async () => {
    vi.mocked(recordTranscriptionSubmission).mockRejectedValueOnce(new Error("db unavailable"));

    await expect(processTranscription("e1", OWNER)).rejects.toThrow("db unavailable");

    expect(deleteAudio).not.toHaveBeenCalled();
  });

  it("returns skipped without touching storage or AssemblyAI when the job is already claimed/terminal", async () => {
    vi.mocked(claimJob).mockResolvedValueOnce(null);

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "skipped" });
    expect(openAudioStream).not.toHaveBeenCalled();
    expect(submitTranscription).not.toHaveBeenCalled();
  });

  it("fails the job and marks the entry failed when audio_path AND transcript_provider_id are both missing (genuine failure)", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: null, userId: OWNER });

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "failed", error: "audio_path missing" });
    // One guarded transaction. This path never claimed a job, so it has no generation —
    // but reanalyze_entry moves the entry to 'received' as part of the same reset, so the
    // entry status serves as one here (GOO-659).
    expect(failEntryAndJob).toHaveBeenCalledWith("e1", "audio_missing", "audio_path missing", {
      owner: OWNER,
      entryStatus: "transcribing",
      // submit_audio_entry re-admits a failed entry as 'transcribing' with a fresh job, so
      // owner and status alone still match afterwards; the generation is what separates a
      // stale worker from the run that replaced it.
      attempt: 1,
    });
    expect(openAudioStream).not.toHaveBeenCalled();
    expect(submitTranscription).not.toHaveBeenCalled();
  });

  it("reports the audio_path-missing terminal failure to Sentry, matching processEntry's tag shape", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: null, userId: OWNER });

    await processTranscription("e1", OWNER);

    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "processTranscription", entryId: "e1", userId: OWNER }),
    );
  });

  it("fails the job and marks the entry failed when no entry-audio row is found at all", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce(null);

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "failed", error: "audio_path missing" });
    expect(openAudioStream).not.toHaveBeenCalled();
  });

  it("reports the audio_path-missing terminal failure even when no entry-audio row exists at all", async () => {
    vi.mocked(getEntryAudio).mockResolvedValueOnce(null);

    await processTranscription("e1", OWNER);

    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "processTranscription", entryId: "e1", userId: OWNER }),
    );
  });

  describe("redelivery of an already-submitted job (audio_path null, transcript_provider_id set)", () => {
    it("returns done without re-submitting to AssemblyAI", async () => {
      vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: "t_already_submitted", userId: OWNER });

      const res = await processTranscription("e1", OWNER);

      expect(res).toEqual({ status: "done" });
      expect(openAudioStream).not.toHaveBeenCalled();
      expect(submitTranscription).not.toHaveBeenCalled();
    });

    it("does not fail the entry or the job", async () => {
      vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: "t_already_submitted", userId: OWNER });

      await processTranscription("e1", OWNER);

      expect(updateEntry).not.toHaveBeenCalled();
      expect(failEntryAndJob).not.toHaveBeenCalled();
    });

    it("does not report to Sentry (this is not an error, just a stale redelivery)", async () => {
      vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: "t_already_submitted", userId: OWNER });

      await processTranscription("e1", OWNER);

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

      await expect(processTranscription("e1", OWNER)).rejects.toThrow(/PUBLIC_WEBHOOK_BASE/);

      expect(submitTranscription).not.toHaveBeenCalled();
    });

    it("refuses to submit (naming TRANSCRIPTION_WEBHOOK_SECRET) when the webhook secret is unset", async () => {
      mutable.transcriptionWebhookSecret = "";

      await expect(processTranscription("e1", OWNER)).rejects.toThrow(/TRANSCRIPTION_WEBHOOK_SECRET/);

      expect(submitTranscription).not.toHaveBeenCalled();
    });

    it("throws BEFORE the irreversible delete and before the entry/job are touched, so the pgmq retry path can recover", async () => {
      mutable.publicWebhookBase = "";

      await expect(processTranscription("e1", OWNER)).rejects.toThrow();

      expect(deleteAudio).not.toHaveBeenCalled();
      expect(updateEntry).not.toHaveBeenCalled();
      expect(failEntryAndJob).not.toHaveBeenCalled();
      // Not even the download runs — nothing irreversible has happened at all.
      expect(openAudioStream).not.toHaveBeenCalled();
    });

    it("still lets an already-submitted redelivery archive cleanly (it needs no callback config)", async () => {
      mutable.publicWebhookBase = "";
      mutable.transcriptionWebhookSecret = "";
      vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: "t_already_submitted", userId: OWNER });

      // Must NOT throw: a healthy in-flight entry would otherwise loop to
      // maxAttempts and be wrongly failed just because the deploy is misconfigured.
      await expect(processTranscription("e1", OWNER)).resolves.toEqual({ status: "done" });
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

  it("leaves a take that was re-owned mid-run to its replacement", async () => {
    // claim_anonymous_data deletes and re-sends q_transcription, and a re-send cannot reach
    // a message pgmq.read already holds — so the replacement becomes visible to another
    // worker while this run is still going. Both would submit the same audio to AssemblyAI
    // and bill two transcriptions. The entry row is correct on both sides of a claim, so a
    // moved owner means this run is the stale one.
    vi.mocked(claimJob).mockResolvedValueOnce({ attempt: 1, ownerId: OWNER });
    vi.mocked(getEntryAudio).mockResolvedValueOnce({
      audioPath: "u1/take.wav",
      transcriptProviderId: null,
      userId: MOVED_OWNER,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "skipped" });
    expect(submitTranscription).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("does not delete the object when the entry was re-admitted during the upload", async () => {
    // submit_audio_entry can re-admit the same failed entry while this upload is in flight,
    // putting a NEW recording at a new path into 'transcribing'. The guarded write then
    // matches nothing — and deleting here would destroy the take that belongs to the run
    // that replaced this one, which is the user's only copy of what they said.
    vi.mocked(recordTranscriptionSubmission).mockResolvedValueOnce(false);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "skipped" });
    expect(deleteAudio).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

/**
 * The REAL reserveTranscriptionSubmission, reached through processTranscription.
 *
 * transcription-reservation.test.ts pins that this path honours each answer the gate can
 * give, with the gate itself mocked. These pin that the gate is on the path at all and that
 * it runs where it has to — a mocked gate cannot tell a call site from an absent one, which
 * is exactly how an owner id that could never pass `isUuid` went unnoticed here.
 */
describe("the submit reservation runs for real on this path", () => {
  it("reserves inside a transaction, under the account lock, before anything is uploaded", async () => {
    await processTranscription("e1", OWNER);

    // At least one: the reservation. The submit path opens a second transaction AFTER the
    // create returns, to settle the vendor-copy bookkeeping, so this is no longer an
    // exact count. The ordering below is what pins the reservation itself.
    expect(sqlDouble.begin).toHaveBeenCalled();
    const order = queries();
    const lock = order.findIndex((q) => q.includes("lock_account_for_write"));
    const withdrawal = order.findIndex((q) => q.includes("public.processing_withdrawals"));
    const stamp = order.findIndex((q) => q.includes("update public.pipeline_jobs"));
    expect(lock).toBe(0);
    expect(withdrawal).toBeGreaterThan(lock);
    expect(stamp).toBeGreaterThan(withdrawal);
    expect(submitTranscription).toHaveBeenCalled();
  });

  it("does not send the audio when the withdrawal is already committed", async () => {
    reservation.withdrawn = true;

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "withdrawn", attempt: 1, ownerId: OWNER });
    expect(openAudioStream).not.toHaveBeenCalled();
    expect(submitTranscription).not.toHaveBeenCalled();
    // The object survives: the take is parked, not destroyed.
    expect(deleteAudio).not.toHaveBeenCalled();
  });

  it("leaves the take alone when the job moved under this run", async () => {
    reservation.jobHeld = false;

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "skipped" });
    expect(submitTranscription).not.toHaveBeenCalled();
    expect(deleteAudio).not.toHaveBeenCalled();
  });

  it("leaves the message leased rather than uploading when the reservation cannot be taken", async () => {
    // A failed read must not be answered as "not withdrawn" — nor as "withdrawn", which
    // would park a healthy take. The message stays leased and pgmq redelivers it.
    sqlDouble.begin.mockRejectedValueOnce(new Error("db unavailable"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processTranscription("e1", OWNER);

    expect(res).toEqual({ status: "retry" });
    expect(submitTranscription).not.toHaveBeenCalled();
    expect(deleteAudio).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("reserves against the generation this run claimed, not just the entry", async () => {
    vi.mocked(claimJob).mockResolvedValueOnce({ attempt: 9, ownerId: OWNER });

    await processTranscription("e1", OWNER);

    const stamp = sqlDouble.mock.calls.find((call) => (call[0] as string[]).join("?").includes("update public.pipeline_jobs"));
    expect(stamp).toBeDefined();
    expect(stamp?.slice(1)).toEqual(["e1", OWNER, 9]);
  });
});
