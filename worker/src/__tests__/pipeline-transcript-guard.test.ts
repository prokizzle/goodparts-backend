import { describe, it, expect, vi, beforeEach } from "vitest";

// pipeline.ts imports every stage, and each stage imports from db.ts — keep the mock
// complete so ESM named-import validation doesn't choke on a missing binding.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  failEntryAndJob: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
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

import { ENTRY_STAGES, processEntry, processPostEnrichment } from "../pipeline.ts";
import {
  getEntry,
  updateEntry,
  failEntryAndJob,
  completeJob,
  enqueue,
  chargeTrialOnce,
} from "../db.ts";
import { captureError } from "../sentry.ts";
import type { Stage } from "../stages/types.ts";

import { ENTRY_STAGE_KEYS } from "../entry-stage-keys.ts";

it("executes the ordered entry contract with matching persisted stage names", () => {
  expect(ENTRY_STAGES.map((stage) => stage.name)).toEqual([...ENTRY_STAGE_KEYS]);
});

beforeEach(() => vi.clearAllMocks());

/** A stage that records the transcript it was handed, so we can prove a null never
 *  reaches StageContext (whose `transcript` is typed `string`). */
function recordingStage(seen: (string | null | undefined)[]): Stage {
  return {
    name: "cleaning",
    run: async (ctx) => {
      seen.push(ctx.transcript);
    },
  };
}

const ENTRY = {
  id: "e1",
  user_id: "u1",
  transcript: null as string | null,
  cleaned_transcript: null,
  status: "received",
  transcript_provider_id: null,
  // Added with the columns in 20260812000002 (GOO-430). The fixture stands in for an
  // EntryRow, so it has to carry every field the type does or it stops representing one.
  analysis_error: null,
  analysis_error_code: null,
};

describe("processEntry with a null transcript (entries.transcript is nullable since the audio-first path)", () => {
  it("fails the entry and the job terminally instead of running any stage", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: null });
    const seen: (string | null | undefined)[] = [];

    const res = await processEntry("e1", "u1", [recordingStage(seen)]);

    expect(res).toEqual({ status: "failed", error: "transcript missing" });
    expect(seen).toEqual([]); // no stage ran — no null ever reached StageContext
    // ONE guarded transaction, not two loose writes. The last two arguments are the owner
    // and the generation this run claimed at: a claim can re-own the entry and
    // reanalyze_entry can reset the job underneath an in-flight worker, and a terminal
    // write from a stale run must land on neither (GOO-659).
    expect(failEntryAndJob).toHaveBeenCalledWith(
      "e1",
      "transcript missing",
      "transcript missing",
      { owner: "u1", attempt: 1 },
    );
  });

  it("does not enrich, complete the job, count the trial, or enqueue post-enrichment", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: null });

    await processEntry("e1", "u1", [recordingStage([])]);

    expect(completeJob).not.toHaveBeenCalled();
    expect(chargeTrialOnce).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalledWith("e1", { status: "enriched" });
  });

  it("reports the broken invariant to Sentry with processEntry's tag shape", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: null });

    await processEntry("e1", "u1", [recordingStage([])]);

    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "processEntry", entryId: "e1", userId: "u1" }),
    );
  });

  it("still runs normally when the transcript is present", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: "spoken words" });
    const seen: (string | null | undefined)[] = [];

    const res = await processEntry("e1", "u1", [recordingStage(seen)]);

    expect(res).toEqual({ status: "done" });
    expect(seen).toEqual(["spoken words"]);
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("treats an empty-string transcript as present (only null is the broken invariant)", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: "" });
    const seen: (string | null | undefined)[] = [];

    const res = await processEntry("e1", "u1", [recordingStage(seen)]);

    expect(res.status).toBe("done");
    expect(seen).toEqual([""]);
  });
});

describe("processPostEnrichment with a null transcript", () => {
  it("skips (best-effort queue) without running any stage or failing the enriched entry", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: null, status: "enriched" });
    const seen: (string | null | undefined)[] = [];

    const res = await processPostEnrichment("e1", "u1", [recordingStage(seen)]);

    expect(res).toEqual({ status: "skipped" });
    expect(seen).toEqual([]);
    expect(updateEntry).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("runs the stages normally when the transcript is present", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, transcript: "spoken words", status: "enriched" });
    const seen: (string | null | undefined)[] = [];

    const res = await processPostEnrichment("e1", "u1", [recordingStage(seen)]);

    expect(res).toEqual({ status: "done" });
    expect(seen).toEqual(["spoken words"]);
  });
});
