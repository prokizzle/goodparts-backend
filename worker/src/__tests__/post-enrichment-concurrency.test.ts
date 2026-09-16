import { describe, expect, it, vi, beforeEach } from "vitest";

// pipeline.ts imports every stage, and each stage imports from db.ts — keep the mock
// complete so ESM named-import validation doesn't choke on a missing binding. Mocking
// setup copied verbatim from pipeline-transcript-guard.test.ts, which solves this exact
// problem for processEntry/processPostEnrichment.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1 })),
  getEntryAudio: vi.fn(async () => null),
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
  openAudioStream: vi.fn(async () => ({ body: new ReadableStream<Uint8Array>(), contentLength: 1 })),
  deleteAudio: vi.fn(async () => {}),
}));
vi.mock("../assemblyai.ts", () => ({ submitTranscription: vi.fn(async () => "t_1") }));
vi.mock("../sentry.ts", () => ({
  captureError: vi.fn(),
  initSentry: vi.fn(),
  flushSentry: vi.fn(async () => {}),
}));

import { processPostEnrichment } from "../pipeline.ts";
import { getEntry } from "../db.ts";
import { suggestPromptsStage } from "../stages/suggest-prompts.ts";
import type { Stage } from "../stages/types.ts";

beforeEach(() => vi.clearAllMocks());

// processPostEnrichment(entryId, userId, stages) — stages injectable, confirmed by
// reading pipeline.ts:~282 (default param `stages: Stage[] = POST_ENRICHMENT_STAGES`).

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

function recordingStage(name: string, log: string[], opts?: { failing?: boolean; delayMs?: number }): Stage {
  return {
    name,
    run: async () => {
      log.push(`start:${name}`);
      if (opts?.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      log.push(`end:${name}`);
      if (opts?.failing) throw new Error(`${name} exploded`);
    },
  };
}

describe("post-enrichment concurrency", () => {
  // The serial head is TWO stages, not one: embedStage writes ctx.embedding (read by
  // similarity consumers), and summarizePersonsStage writes persons.summary (read by
  // suggest-prompts) — see the SERIAL_HEAD_STAGES comment in pipeline.ts.
  it("the two-stage serial head completes, in order, before any other stage starts", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    const log: string[] = [];
    const stages = [
      recordingStage("embedding", log, { delayMs: 30 }),
      recordingStage("summarizePersons", log, { delayMs: 20 }),
      recordingStage("a", log),
      recordingStage("b", log),
    ];
    await processPostEnrichment("e1", "u1", stages);

    expect(log.indexOf("end:embedding")).toBeLessThan(log.indexOf("start:summarizePersons"));
    expect(log.indexOf("end:summarizePersons")).toBeLessThan(log.indexOf("start:a"));
    expect(log.indexOf("end:summarizePersons")).toBeLessThan(log.indexOf("start:b"));
  });

  it("stages after the serial head overlap instead of running serially", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    const log: string[] = [];
    const stages = [
      recordingStage("embedding", log),
      recordingStage("summarizePersons", log),
      recordingStage("a", log, { delayMs: 40 }),
      recordingStage("b", log, { delayMs: 40 }),
    ];
    await processPostEnrichment("e1", "u1", stages);

    // The first two stages are still strictly ordered...
    expect(log.indexOf("end:embedding")).toBeLessThan(log.indexOf("start:summarizePersons"));
    // ...but a and b, both after the serial head, overlap: serial execution would give
    // start:a, end:a, start:b, end:b. Overlap gives start:b before end:a.
    expect(log.indexOf("start:b")).toBeLessThan(log.indexOf("end:a"));
  });

  it("one stage rejecting does not stop the others (existing non-fatal contract)", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    const log: string[] = [];
    const stages = [
      recordingStage("embedding", log),
      recordingStage("summarizePersons", log),
      recordingStage("boom", log, { failing: true }),
      recordingStage("after", log),
    ];
    const res = await processPostEnrichment("e1", "u1", stages);

    expect(res.status).toBe("done");
    expect(log).toContain("end:after");
  });

  // suggest-prompts reads parts.summary (written by summarize-parts) in addition to
  // persons.summary (written by summarize-persons, in the serial head). summarize-parts
  // is the longest stage here, so it stays in the concurrent batch rather than growing
  // the head — instead suggest-prompts itself runs as a SERIAL TAIL, alone, after the
  // whole batch finishes. Uses the REAL suggestPromptsStage object (identity-matched by
  // the implementation) so this test also proves the identity match actually fires.
  it("suggest-prompts runs as a serial tail, starting only after the whole batch ends", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    const log: string[] = [];
    const runSpy = vi.spyOn(suggestPromptsStage, "run").mockImplementation(async () => {
      log.push(`start:${suggestPromptsStage.name}`);
      log.push(`end:${suggestPromptsStage.name}`);
    });
    try {
      const stages = [
        recordingStage("h1", log),
        recordingStage("h2", log),
        recordingStage("a", log, { delayMs: 40 }),
        recordingStage("b", log, { delayMs: 40 }),
        suggestPromptsStage,
      ];
      await processPostEnrichment("e1", "u1", stages);

      const tailStart = log.indexOf(`start:${suggestPromptsStage.name}`);
      expect(tailStart).toBeGreaterThan(log.indexOf("end:a"));
      expect(tailStart).toBeGreaterThan(log.indexOf("end:b"));
    } finally {
      runSpy.mockRestore();
    }
  });
});
