import { beforeEach, describe, expect, it, vi } from "vitest";

// Same complete-mock shape as pipeline-user-gone.test.ts: pipeline.ts imports every stage and
// each stage imports from db.ts, so every named binding must exist. `sql` answers the epoch read.
const h = vi.hoisted(() => ({ epoch: 0 }));
vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) =>
    strings.join("?").includes("content_epoch") ? [{ content_epoch: h.epoch }] : [],
  ),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  retireHeldPostEnrichment: vi.fn(async () => "retired"),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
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
  enqueueUnlessWithdrawn: vi.fn(async () => "sent"),
  registerVendorUpload: vi.fn(async () => {}),
  reserveTranscriptionSubmission: vi.fn(async () => "reserved"),
  settleVendorSubmission: vi.fn(async () => {}),
}));

import { processEntry, processPostEnrichment } from "../pipeline.ts";
import { getEntry } from "../db.ts";
import { isTainted, markTainted } from "../sealing/taint.ts";
import type { Stage } from "../stages/types.ts";

/**
 * GOO-1146 B2: every job run is one taint scope. A value read before the stages (getEntry's opened
 * transcripts) taints every stage after it, and one run's taint never reaches the next run.
 */

const ENTRY = {
  id: "e1",
  user_id: "u1",
  transcript: "spoken words",
  cleaned_transcript: null,
  status: "enriched",
  transcript_provider_id: null,
  analysis_error: null,
  analysis_error_code: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.epoch = 0;
});

/** getEntry as the opener would leave it: `tainted` when the transcript it opened diverged. */
function entryRead(tainted: boolean) {
  return async () => {
    if (tainted) markTainted();
    return ENTRY;
  };
}

function recorder(seen: boolean[]): Stage {
  return { name: "analyzing", run: async () => void seen.push(isTainted()) } as Stage;
}

describe("a job run is a taint scope", () => {
  it.each([
    ["processPostEnrichment", (stages: Stage[]) => processPostEnrichment("e1", "u1", stages)],
    ["processEntry", (stages: Stage[]) => processEntry("e1", "u1", stages, 9, 1)],
  ] as const)("%s: a read before the stages taints them, and the next run starts clean", async (_name, run) => {
    const seen: boolean[] = [];
    vi.mocked(getEntry).mockImplementation(entryRead(true));
    await run([recorder(seen)]);
    vi.mocked(getEntry).mockImplementation(entryRead(false));
    await run([recorder(seen)]);
    expect(seen).toEqual([true, false]);
  });
});
