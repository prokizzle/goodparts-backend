import { describe, expect, it, vi, beforeEach } from "vitest";

// Same mock shape as worker-concurrency.test.ts: worker.ts's module graph pulls in db.ts
// (directly and transitively via observability.ts), pipeline.ts, and stages/seed-prompts.ts,
// so the db.ts mock must cover every binding any of them import or ESM named-import
// validation throws before a test runs.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  archiveMessage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => {}),
  failJob: vi.fn(async () => {}),
  getEntryAudio: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => "running"),
  readJobs: vi.fn(async () => []),
  readSeedJobs: vi.fn(async () => []),
  updateEntry: vi.fn(async () => {}),
  userExists: vi.fn(async () => true),
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({ processSeed: vi.fn(async () => {}) }));

import { config } from "../config.ts";
import { drainEntryPipeline } from "../worker.ts";
import { archiveMessage, failJob, getJobStatus, readJobs, updateEntry } from "../db.ts";
import type { PipelineMessage } from "../db.ts";
import { processEntry } from "../pipeline.ts";

beforeEach(() => vi.clearAllMocks());

const ENTRY_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

function poisonMessage(): PipelineMessage {
  return { msgId: 1, readCt: config.maxAttempts + 1, entryId: ENTRY_ID, userId: USER_ID };
}

/**
 * Repeated redelivery does not imply a broken entry (GOO-551).
 *
 * `drainTranscription` has understood this since the audio-first path: it reads the entry
 * before failing, because a take already submitted to AssemblyAI keeps being redelivered
 * whenever `archiveMessage` did not land, and failing on the delivery count alone would
 * mark a HEALTHY entry failed.
 *
 * `drainEntryPipeline` had the same loop with no such check. An entry whose enrichment
 * succeeded — job 'done', analysis written — was shown to the user as failed if its
 * archive kept throwing. The user then pressed Retry, which calls `reanalyze_entry`, and
 * the whole pipeline ran again. That was the first half of the double trial charge.
 *
 * The signal is the job row, not the delivery count: `completeJob` sets it to 'done' only
 * after every stage has written its output.
 */
describe("drainEntryPipeline poison guard", () => {
  it("archives without failing an entry whose job is already done", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockResolvedValueOnce("done");

    await drainEntryPipeline();

    expect(updateEntry).not.toHaveBeenCalled();
    expect(failJob).not.toHaveBeenCalled();
    // Archiving is what stops the redelivery loop, so it happens either way.
    expect(archiveMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
    expect(processEntry).not.toHaveBeenCalled();
  });

  it("fails an entry that never finished, exactly as before", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockResolvedValueOnce("running");

    await drainEntryPipeline();

    expect(updateEntry).toHaveBeenCalledWith(ENTRY_ID, {
      status: "failed",
      analysis_error: "Pipeline failed repeatedly. Please try again.",
    });
    expect(failJob).toHaveBeenCalledWith(ENTRY_ID, "max delivery attempts exceeded");
    expect(archiveMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
  });

  it("fails when there is no job row to read", async () => {
    // No row proves nothing about success, and the entry is still reachable by the user.
    // Absence must not be read as "already done" — that would archive a genuinely stuck
    // entry with no failure recorded and nothing left to retry into.
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockResolvedValueOnce(null);

    await drainEntryPipeline();

    expect(failJob).toHaveBeenCalledWith(ENTRY_ID, "max delivery attempts exceeded");
    expect(archiveMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
  });

  it("leaves the message for redelivery when the job read throws", async () => {
    // The existing catch: an unexpected error leaves the message so VT expiry redelivers
    // it. Archiving here would discard an entry on a transient database blip.
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockRejectedValueOnce(new Error("connection terminated"));

    await drainEntryPipeline();

    expect(updateEntry).not.toHaveBeenCalled();
    expect(failJob).not.toHaveBeenCalled();
    expect(archiveMessage).not.toHaveBeenCalled();
  });

  it("does not read the job row on an ordinary delivery", async () => {
    // One extra query per poisoned message is fine; one per message is not.
    vi.mocked(readJobs).mockResolvedValueOnce([{ ...poisonMessage(), readCt: 1 }]);

    await drainEntryPipeline();

    expect(getJobStatus).not.toHaveBeenCalled();
    expect(processEntry).toHaveBeenCalledWith(ENTRY_ID, USER_ID);
  });
});
