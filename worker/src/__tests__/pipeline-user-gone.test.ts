import { describe, it, expect, vi, beforeEach } from "vitest";

// Same complete-mock shape as pipeline-transcript-guard.test.ts — pipeline.ts imports
// every stage and each stage imports from db.ts, so every named binding must exist.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1 })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  setJobStage: vi.fn(async () => {}),
  failJob: vi.fn(async () => {}),
  userExists: vi.fn(async () => true),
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
import { getEntry, userExists } from "../db.ts";
import { captureError } from "../sentry.ts";
import type { Stage } from "../stages/types.ts";

beforeEach(() => vi.clearAllMocks());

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

/** The exact error shape postgres.js threw live on 2026-08-19 (GOODPARTS-SERVER-F). */
const USER_GONE_FK = Object.assign(new Error('insert or update on table "memory" violates foreign key constraint "memory_user_id_fkey"'), {
  code: "23503",
  constraint_name: "memory_user_id_fkey",
});

function throwingStage(name: string, err: unknown): Stage {
  return { name, run: async () => { throw err; } } as Stage;
}

function countingStage(name: string, calls: string[]): Stage {
  return { name, run: async () => { calls.push(name); } } as Stage;
}

// GOO-510: delete_account cascade-deletes the user while post-enrichment is mid-run.
// The FK burst that produced Sentry errors (and auto-filed Linear dupes) on every
// deploy-verification probe must instead be a quiet skip — but ONLY when the user is
// confirmed gone, so a genuine FK bug against a live user still pages.
describe("processPostEnrichment when the user was deleted mid-run", () => {
  it("skips quietly: no Sentry, remaining stages not run, status skipped", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(userExists).mockResolvedValueOnce(false);
    const calls: string[] = [];
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
      countingStage("forecasting", calls),
      countingStage("embedding", calls),
    ]);
    expect(result.status).toBe("skipped");
    expect(calls).toEqual([]);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("still pages when the same FK error hits a LIVE user — a genuine bug", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(userExists).mockResolvedValueOnce(true);
    const calls: string[] = [];
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
      countingStage("forecasting", calls),
    ]);
    expect(result.status).toBe("done");
    expect(calls).toEqual(["forecasting"]);
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("fails safe when the existence check itself throws — report, do not swallow", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    vi.mocked(userExists).mockRejectedValueOnce(new Error("db unreachable"));
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", USER_GONE_FK),
    ]);
    expect(result.status).toBe("done");
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("leaves non-FK failures on the existing loud path", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(ENTRY);
    const result = await processPostEnrichment("e1", "u1", [
      throwingStage("synthesizing", Object.assign(new Error("no col"), { code: "42703" })),
    ]);
    expect(result.status).toBe("done");
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(userExists).not.toHaveBeenCalled();
  });
});
