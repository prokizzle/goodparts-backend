import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The import lane (GOO-620 PR 2, decision 017 §1): an entry whose row says source = 'import'
 * runs analyze and detect-persons, then embed alone in post-enrichment, and never pushes.
 *
 * Every producer and recovery path sends only {entry_id, user_id, generation}, so the lane is
 * read from the entries row, never from the payload. These tests drive the real stage lists and
 * the real processEntry/processPostEnrichment; only llmContext.run is replaced, because it is the
 * one call that invokes every stage in both loops. That makes the recorded names exactly the
 * stages the lane chose, without mocking any stage module, so the file keeps working when a
 * stage is added to a take list.
 */

const h = vi.hoisted(() => ({
  ran: [] as string[],
  /** A stage name whose run rejects, to drive the failure path. */
  failOn: null as string | null,
  /** Stage names whose real run() is invoked, for the tests that read the context it gets. */
  passThrough: new Set<string>(),
}));

vi.mock("../observability.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability.ts")>();
  return {
    ...actual,
    llmContext: {
      run: vi.fn(async (ctx: { stage: string }, fn: () => Promise<void>) => {
        h.ran.push(ctx.stage);
        if (h.failOn === ctx.stage) throw new Error("stage failed");
        if (h.passThrough.has(ctx.stage)) await fn();
      }),
      getStore: () => undefined,
    },
  };
});

// Same shape as pipeline-post-completion.test.ts, with getJobStatus added for post-enrichment.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  recordTranscriptionSubmission: vi.fn(async () => {}),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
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
vi.mock("../withdrawalGate.ts", () => ({
  collectionGate: vi.fn(async () => "proceed"),
  reserveTranscriptionSubmission: vi.fn(async () => "reserved"),
  registerVendorUpload: vi.fn(async () => {}),
  settleVendorSubmission: vi.fn(async () => {}),
  enqueueUnlessWithdrawn: vi.fn(async () => "enqueued"),
}));
vi.mock("../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import {
  ENTRY_STAGES,
  IMPORT_ENTRY_STAGES,
  IMPORT_POST_ENRICHMENT_STAGES,
  POST_ENRICHMENT_STAGES,
  SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES,
  processEntry,
  processPostEnrichment,
} from "../pipeline.ts";
import { suggestPartsStage } from "../stages/suggest-parts.ts";
import { ENTRY_STAGE_KEYS } from "../entry-stage-keys.ts";
import { embedStage } from "../stages/embed.ts";
import { config } from "../config.ts";
import {
  chargeTrialOnce,
  completeJob,
  failEntryAndJob,
  getEntry,
  setJobStage,
  updateEntryForGeneration,
  type EntryRow,
} from "../db.ts";
import { enqueueUnlessWithdrawn } from "../withdrawalGate.ts";
import { sendEntryPush, sendLookBackPush } from "../push-sender.ts";
import { endLiveActivities } from "../apns-sender.ts";
import type { Stage } from "../stages/types.ts";

const BASE: EntryRow = {
  id: "e1",
  user_id: "u1",
  transcript: "I wrote this in a notebook two winters ago, about the critic and my sister.",
  cleaned_transcript: null,
  status: "received",
  transcript_provider_id: null,
  analysis_error: null,
  analysis_error_code: null,
};

function row(source: EntryRow["source"] | "absent", over: Partial<EntryRow> = {}): EntryRow {
  const base = source === "absent" ? { ...BASE } : { ...BASE, source };
  return { ...base, ...over };
}

/** The pipeline_jobs.stage values processEntry wrote, in order. */
function jobStages(): string[] {
  return vi.mocked(setJobStage).mock.calls.map((c) => c[1]);
}

/** Every entries.status processEntry wrote through the generation guard, in order. */
function statusWrites(): unknown[] {
  return vi.mocked(updateEntryForGeneration).mock.calls
    .map((c) => (c[1] as { status?: unknown }).status)
    .filter((s) => s !== undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.ran.length = 0;
  h.failOn = null;
  h.passThrough.clear();
  // clearAllMocks leaves implementations and queued once-values; restate the ones a branch
  // depends on so a leak from one test cannot steer the next.
  vi.mocked(updateEntryForGeneration).mockReset().mockResolvedValue(true);
  vi.mocked(getEntry).mockReset().mockResolvedValue(null);
});

describe("processEntry picks its lane from the entries row", () => {
  it("an imported entry runs analysis then person detection, writing only entry_status values", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import"));

    const res = await processEntry("e1", "u1", undefined, null, 1);

    expect(res).toEqual({ status: "done" });
    expect(jobStages()).toEqual(["analyzing", "detecting_persons"]);
    expect(h.ran).toEqual(["analyzing", "detecting_persons"]);
    expect(statusWrites()).toEqual(["analyzing", "detecting_persons", "enriched"]);
  });

  it("a take runs the whole entry contract", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("take"));

    await processEntry("e1", "u1", undefined, null, 1);

    expect(jobStages()).toEqual([...ENTRY_STAGE_KEYS]);
    expect(h.ran).toEqual([...ENTRY_STAGE_KEYS]);
  });

  it("a row read without source runs as a take", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("absent"));

    await processEntry("e1", "u1", undefined, null, 1);

    expect(jobStages()).toEqual([...ENTRY_STAGE_KEYS]);
  });

  it("an explicit stage list wins over the lane, and the row still silences the push", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import"));
    const stub: Stage = { name: "cleaning", run: async () => {} };

    const res = await processEntry("e1", "u1", [stub], null, 1);

    expect(res).toEqual({ status: "done" });
    expect(h.ran).toEqual(["cleaning"]);
    expect(sendEntryPush).not.toHaveBeenCalled();
  });
});

describe("an imported entry never pushes", () => {
  it("an imported entry completes without a push but keeps every other effect", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import"));

    const res = await processEntry("e1", "u1", undefined, null, 1);

    expect(res).toEqual({ status: "done" });
    expect(completeJob).toHaveBeenCalledWith("e1", 1);
    // A no-op for an import at the database (stamped at admission), but still attempted: the
    // lane does not fork the bookkeeping.
    expect(chargeTrialOnce).toHaveBeenCalledWith("e1");
    expect(enqueueUnlessWithdrawn).toHaveBeenCalledWith(config.queues.postEnrichment, "u1", {
      entry_id: "e1",
      user_id: "u1",
      generation: 1,
    });
    // The Lock Screen card counts imports too, so an import's completion may be the one that
    // drains it.
    expect(endLiveActivities).toHaveBeenCalledWith("u1", "e1");
    expect(sendEntryPush).not.toHaveBeenCalled();
    // GOO-603: nor the look-back push, which would spend a part's one push mid-batch.
    expect(sendLookBackPush).not.toHaveBeenCalled();
  });

  it("an imported entry that fails is failed without a push, and its card still ends", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import"));
    h.failOn = "detecting_persons";

    const res = await processEntry("e1", "u1", undefined, null, 1);

    expect(res).toEqual({ status: "failed", error: "stage failed" });
    expect(failEntryAndJob).toHaveBeenCalledWith("e1", "analysis_failed", "stage failed", {
      owner: "u1",
      attempt: 1,
    });
    expect(endLiveActivities).toHaveBeenCalledWith("u1", "e1");
    expect(sendEntryPush).not.toHaveBeenCalled();
  });

  it("an imported entry with no transcript fails without a push", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import", { transcript: null }));

    const res = await processEntry("e1", "u1", undefined, null, 1);

    expect(res).toEqual({ status: "failed", error: "transcript missing" });
    expect(failEntryAndJob).toHaveBeenCalledTimes(1);
    expect(h.ran).toEqual([]);
    expect(endLiveActivities).toHaveBeenCalledWith("u1", "e1");
    expect(sendEntryPush).not.toHaveBeenCalled();
  });

});

describe("a take still pushes", () => {
  it("a take pushes on completion", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("take"));

    await processEntry("e1", "u1", undefined, null, 1);

    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "completed");
    expect(sendLookBackPush).toHaveBeenCalledWith("u1", "e1");
  });

  it("a take pushes on a stage failure", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("take"));
    h.failOn = "analyzing";

    await processEntry("e1", "u1", undefined, null, 1);

    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "failed");
  });

  it("a take with no transcript pushes a failure", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("take", { transcript: null }));

    await processEntry("e1", "u1", undefined, null, 1);

    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "failed");
  });
});

describe("processPostEnrichment picks its lane from the entries row", () => {
  it("post-enrichment for an imported entry runs the embedding alone", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import", { status: "enriched" }));

    const res = await processPostEnrichment("e1", "u1");

    expect(res).toEqual({ status: "done" });
    expect(h.ran).toEqual(["embedding"]);
  });

  it("post-enrichment for a take runs every post-enrichment stage", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("take", { status: "enriched" }));

    await processPostEnrichment("e1", "u1");

    // Compared as a multiset: the batch runs concurrently and suggest-prompts is moved to the
    // tail, so the order is not the array's.
    expect([...h.ran].sort()).toEqual(POST_ENRICHMENT_STAGES.map((s) => s.name).sort());
  });

  it("an explicit stage list wins over the lane here too", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import", { status: "enriched" }));
    const stub: Stage = { name: "forecasting", run: async () => {} };

    await processPostEnrichment("e1", "u1", [stub]);

    expect(h.ran).toEqual(["forecasting"]);
  });
});

describe("the import lists", () => {
  it("the import lists are allowlists of take stages", () => {
    // An ordered subsequence of ENTRY_STAGES, by identity: every status the import loop writes
    // is one the take contract already writes, in the same order.
    let cursor = 0;
    for (const stage of IMPORT_ENTRY_STAGES) {
      const at = ENTRY_STAGES.indexOf(stage, cursor);
      expect(at, `${stage.name} is a take stage, in take order`).toBeGreaterThanOrEqual(0);
      cursor = at + 1;
    }
    expect(IMPORT_ENTRY_STAGES.map((s) => s.name)).toEqual(["analyzing", "detecting_persons"]);
    expect(IMPORT_POST_ENRICHMENT_STAGES).toHaveLength(1);
    expect(IMPORT_POST_ENRICHMENT_STAGES[0]).toBe(embedStage);
  });
});

describe("a suggest-only import (GOO-785, decision 020)", () => {
  it("post-enrichment for a journal export runs the embedding, then part suggestions", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("import", { status: "enriched", import_source_kind: "journal_export" }));

    const res = await processPostEnrichment("e1", "u1");

    expect(res).toEqual({ status: "done" });
    expect(h.ran).toEqual(["embedding", "suggesting_parts"]);
  });

  it("the generic seed classes keep the embedding alone", async () => {
    for (const kind of ["chatgpt", "text", "file", null]) {
      h.ran.length = 0;
      vi.mocked(getEntry).mockResolvedValue(row("import", { status: "enriched", import_source_kind: kind }));

      await processPostEnrichment("e1", "u1");

      expect(h.ran, String(kind)).toEqual(["embedding"]);
    }
  });

  it("a take never runs part suggestions, whatever the row says", async () => {
    vi.mocked(getEntry).mockResolvedValue(row("take", { status: "enriched", import_source_kind: "journal_export" }));

    await processPostEnrichment("e1", "u1");

    expect(h.ran).not.toContain("suggesting_parts");
    expect(POST_ENRICHMENT_STAGES).not.toContain(suggestPartsStage);
  });

  it("the suggest-only list is the import list plus suggest-parts, and the core lane is unchanged", async () => {
    expect(SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES).toEqual([embedStage, suggestPartsStage]);
    vi.mocked(getEntry).mockResolvedValue(row("import", { import_source_kind: "journal_export" }));

    await processEntry("e1", "u1", undefined, null, 1);

    expect(jobStages()).toEqual(["analyzing", "detecting_persons"]);
  });

  it("both loops hand the stages the entry's import class", async () => {
    const seen: unknown[] = [];
    const probe: Stage = { name: "probe", run: async (ctx) => void seen.push(ctx.importSourceKind) };
    h.passThrough.add("probe");
    vi.mocked(getEntry).mockResolvedValue(row("import", { import_source_kind: "journal_export" }));

    await processEntry("e1", "u1", [probe], null, 1);
    await processPostEnrichment("e1", "u1", [probe]);
    vi.mocked(getEntry).mockResolvedValue(row("take"));
    await processPostEnrichment("e1", "u1", [probe]);

    expect(seen).toEqual(["journal_export", "journal_export", null]);
  });
});
