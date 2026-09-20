import { describe, expect, it, vi, beforeEach } from "vitest";

// worker.ts's module graph pulls in db.ts (directly, and transitively via
// observability.ts's `import { sql } from "./db.ts"`), pipeline.ts, and
// stages/seed-prompts.ts. Mock pattern copied from transcription-webhook.test.ts,
// which mocks db.ts for the identical reason ("index.ts's module graph transitively
// pulls in worker.ts -> pipeline.ts -> every stage, so the mock for a shared module
// must cover every binding any of those files import from it, or ESM named-import
// validation throws before any test runs"). pipeline.ts and stages/seed-prompts.ts
// are mocked wholesale (rather than deep-mocking db.ts for every stage they pull in)
// so drainEntryPipeline/drainPostEnrichment can be exercised with fully-controlled
// process* implementations.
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
  // worker.ts now also pulls in deletion-register.ts, which imports these four from
  // db.ts. ESM named-import validation runs before any test, so a mock of a shared
  // module must cover every binding the whole graph imports from it — the same reason
  // this mock already lists bindings none of these tests exercise.
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  recordDeletionFailure: vi.fn(async () => {}),
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({
  processSeed: vi.fn(async () => {}),
}));

import { config } from "../config.ts";
import { drainEntryPipeline, drainPostEnrichment } from "../worker.ts";
import { archiveMessage, readJobs } from "../db.ts";
import type { PipelineMessage } from "../db.ts";
import { processEntry, processPostEnrichment } from "../pipeline.ts";

beforeEach(() => vi.clearAllMocks());

// worker.ts's groupByUserId only groups messages under a valid UUID (isUuid(userId)) —
// a message with anything else becomes its own singleton group (see groupByUserId's
// doc comment). Test fixtures use real UUID-shaped userIds so "different users" and
// "same user" actually exercise that grouping, not the invalid-userId fallback.
const USER_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

function message(overrides: Partial<PipelineMessage>): PipelineMessage {
  return { msgId: 1, readCt: 1, entryId: "11111111-1111-1111-1111-111111111111", userId: USER_A, ...overrides };
}

describe("worker concurrency config", () => {
  it("entryConcurrency defaults to 2 and reads WORKER_ENTRY_CONCURRENCY", () => {
    expect(config.entryConcurrency).toBe(2);
  });

  it("visibility timeout default covers a worst-case pipeline run", () => {
    // 300s was shorter than a slow entry's 13-stage run. With >1 concurrent consumer a
    // VT expiry mid-run redelivers a message that is STILL BEING PROCESSED to a second
    // consumer in the same process — the idempotency guards make that safe but wasteful,
    // and post-enrichment would run twice. 900s clears the observed worst case.
    //
    // This exercises the DEFAULT, not an env override: vitest.config.ts's injected test
    // env does not set PGMQ_VT_SECONDS (confirmed by reading vitest.config.ts), so
    // config.visibilityTimeoutSec here is exactly optionalInt("PGMQ_VT_SECONDS", 900)'s
    // fallback value.
    expect(config.visibilityTimeoutSec).toBeGreaterThanOrEqual(900);
  });
});

describe("drainEntryPipeline concurrency", () => {
  it("processes messages from DIFFERENT users with overlap, not serially", async () => {
    const log: string[] = [];
    const m1 = message({ msgId: 1, entryId: "11111111-1111-1111-1111-111111111111", userId: USER_A });
    const m2 = message({ msgId: 2, entryId: "22222222-2222-2222-2222-222222222222", userId: USER_B });
    vi.mocked(readJobs).mockResolvedValueOnce([m1, m2]);
    vi.mocked(processEntry).mockImplementation(async (entryId: string) => {
      log.push(`start:${entryId}`);
      await new Promise((r) => setTimeout(r, 30));
      log.push(`end:${entryId}`);
      return { status: "done" };
    });

    await drainEntryPipeline();

    // Serial execution would give start:m1, end:m1, start:m2, end:m2. Overlap gives
    // start:m2 before end:m1. Concurrency is only guaranteed across DIFFERENT users
    // (see the same-user test below) — that's why m1 and m2 use different userIds here.
    expect(log.indexOf(`start:${m2.entryId}`)).toBeLessThan(log.indexOf(`end:${m1.entryId}`));
  });

  it("processes two messages for the SAME user strictly serially, never overlapped", async () => {
    // endLiveActivities (pipeline.ts) ends a user's Live Activity once THAT USER's
    // pending job count reaches zero, assuming a single observer of that drained
    // state. Two of the same user's entries finishing concurrently could each
    // independently observe pending===0 and both fire the end push — so same-user
    // messages must stay serial even though different users' messages overlap (see
    // the test above). groupByUserId in worker.ts is what enforces this.
    const log: string[] = [];
    const m1 = message({ msgId: 1, entryId: "11111111-1111-1111-1111-111111111111", userId: USER_A });
    const m2 = message({ msgId: 2, entryId: "22222222-2222-2222-2222-222222222222", userId: USER_A });
    vi.mocked(readJobs).mockResolvedValueOnce([m1, m2]);
    vi.mocked(processEntry).mockImplementation(async (entryId: string) => {
      log.push(`start:${entryId}`);
      await new Promise((r) => setTimeout(r, 10));
      log.push(`end:${entryId}`);
      return { status: "done" };
    });

    await drainEntryPipeline();

    // Strictly serial: the first message's end precedes the second message's start.
    expect(log).toEqual([
      `start:${m1.entryId}`,
      `end:${m1.entryId}`,
      `start:${m2.entryId}`,
      `end:${m2.entryId}`,
    ]);
  });

  it("one message throwing does not prevent the other from processing", async () => {
    const m1 = message({ msgId: 1, entryId: "11111111-1111-1111-1111-111111111111" });
    const m2 = message({ msgId: 2, entryId: "22222222-2222-2222-2222-222222222222" });
    vi.mocked(readJobs).mockResolvedValueOnce([m1, m2]);
    vi.mocked(processEntry).mockImplementation(async (entryId: string) => {
      if (entryId === m1.entryId) throw new Error("boom");
      return { status: "done" };
    });

    await drainEntryPipeline();

    // Existing contract, unchanged by concurrency (and unchanged by grouping — both
    // messages share the default USER_A here, so this also proves a throw inside one
    // same-user message doesn't block its serial successor): a throwing message is
    // left unarchived for VT redelivery; its neighbor is archived and proceeds.
    expect(archiveMessage).toHaveBeenCalledWith(config.queues.entryPipeline, m2.msgId);
    expect(archiveMessage).not.toHaveBeenCalledWith(config.queues.entryPipeline, m1.msgId);
  });
});

describe("drainPostEnrichment concurrency", () => {
  it("processes messages from DIFFERENT users with overlap, not serially", async () => {
    const log: string[] = [];
    const m1 = message({ msgId: 1, entryId: "11111111-1111-1111-1111-111111111111", userId: USER_A });
    const m2 = message({ msgId: 2, entryId: "22222222-2222-2222-2222-222222222222", userId: USER_B });
    vi.mocked(readJobs).mockResolvedValueOnce([m1, m2]);
    vi.mocked(processPostEnrichment).mockImplementation(async (entryId: string) => {
      log.push(`start:${entryId}`);
      await new Promise((r) => setTimeout(r, 30));
      log.push(`end:${entryId}`);
      return { status: "done" };
    });

    await drainPostEnrichment();

    // Concurrency is only guaranteed across DIFFERENT users (see the same-user test
    // below) — that's why m1 and m2 use different userIds here.
    expect(log.indexOf(`start:${m2.entryId}`)).toBeLessThan(log.indexOf(`end:${m1.entryId}`));
  });

  it("processes two messages for the SAME user strictly serially, never overlapped", async () => {
    // summarize-persons/summarize-parts recompute and last-write persons.summary /
    // parts.summary rows keyed to the user's people/parts. Two of that user's
    // messages racing wouldn't corrupt a row (each write is a self-consistent
    // recompute), but it burns the LLM call twice and leaves the outcome dependent on
    // write order — so same-user messages stay serial here too.
    const log: string[] = [];
    const m1 = message({ msgId: 1, entryId: "11111111-1111-1111-1111-111111111111", userId: USER_A });
    const m2 = message({ msgId: 2, entryId: "22222222-2222-2222-2222-222222222222", userId: USER_A });
    vi.mocked(readJobs).mockResolvedValueOnce([m1, m2]);
    vi.mocked(processPostEnrichment).mockImplementation(async (entryId: string) => {
      log.push(`start:${entryId}`);
      await new Promise((r) => setTimeout(r, 10));
      log.push(`end:${entryId}`);
      return { status: "done" };
    });

    await drainPostEnrichment();

    expect(log).toEqual([
      `start:${m1.entryId}`,
      `end:${m1.entryId}`,
      `start:${m2.entryId}`,
      `end:${m2.entryId}`,
    ]);
  });

  it("one message rejecting does not stop the other, and both are still archived (best-effort contract)", async () => {
    const m1 = message({ msgId: 1, entryId: "11111111-1111-1111-1111-111111111111" });
    const m2 = message({ msgId: 2, entryId: "22222222-2222-2222-2222-222222222222" });
    vi.mocked(readJobs).mockResolvedValueOnce([m1, m2]);
    vi.mocked(processPostEnrichment).mockImplementation(async (entryId: string) => {
      if (entryId === m1.entryId) throw new Error("boom");
      return { status: "done" };
    });

    await drainPostEnrichment();

    // post_enrichment is best-effort and must never loop, unlike entry_pipeline: both
    // messages are archived regardless of outcome.
    expect(archiveMessage).toHaveBeenCalledWith(config.queues.postEnrichment, m1.msgId);
    expect(archiveMessage).toHaveBeenCalledWith(config.queues.postEnrichment, m2.msgId);
  });
});
