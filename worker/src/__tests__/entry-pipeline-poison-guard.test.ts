import { describe, expect, it, vi, beforeEach } from "vitest";

// GOO-1040: the begun-delete gate (account-delete-gate.ts) lets every message through here.
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

// Same mock shape as worker-concurrency.test.ts: worker.ts's module graph pulls in db.ts
// (directly and transitively via observability.ts), pipeline.ts, and stages/seed-prompts.ts,
// so the db.ts mock must cover every binding any of them import or ESM named-import
// validation throws before a test runs.
// GOO-1019: every switch on; kill-switches.test.ts covers the reads.
vi.mock("../kill-switches.ts", () => ({ CLOUD_VOICE_PAUSE_SECONDS: 300, cloudVoiceEnabled: vi.fn(async () => true) }));
vi.mock("../db.ts", () => ({
  // Required by the wholesale mock: the drain CALLS this, so a missing binding is
  // `undefined is not a function` at drain time, not a module-init failure.
  entryOwners: vi.fn(async () => new Map<string, string>()),
  enqueue: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => {}),
  sql: vi.fn(),
  retireMessage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
  getEntryAudio: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => ({ status: "running", attempt: 1 })),
  readJobs: vi.fn(async () => []),
  readSeedJobs: vi.fn(async () => []),
  readResynthesisJobs: vi.fn(async () => []),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  userExistsForWrite: vi.fn(async () => true),
  parkWithdrawnMessage: vi.fn(async () => {}),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({ processSeed: vi.fn(async () => {}) }));

import { config } from "../config.ts";
import { drainEntryPipeline, drainSeedPrompts, drainTranscription } from "../worker.ts";
import {
  retireMessage,
  entryOwners,
  failEntryAndJob,
  getEntryAudio,
  getJobStatus,
  handOffMessage,
  readJobs,
  readSeedJobs,
  StaleGenerationError,
  updateEntry,
  userExists,
  userExistsForWrite,
} from "../db.ts";
import type { PipelineMessage } from "../db.ts";
import { processEntry } from "../pipeline.ts";
import { processSeed } from "../stages/seed-prompts.ts";

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks clears CALLS, not implementations, so a mockResolvedValue set by one test
  // would otherwise leak into the next. entryOwners decides the re-own branch below, so a
  // leaked owner silently changes what every other test in this file exercises.
  // The DEFAULT is "the entry exists and the payload names its owner" -- the ordinary case.
  // An empty map now means something specific (the entry is gone, so the message is an
  // orphan to archive), so tests that want that shape set it explicitly.
  vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_ID, USER_ID]]));
});

const ENTRY_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

function poisonMessage(): PipelineMessage {
  return { msgId: 1, readCt: config.maxAttempts + 1, entryId: ENTRY_ID, userId: USER_ID, generation: null };
}

/**
 * Repeated redelivery does not imply a broken entry (GOO-551).
 *
 * `drainTranscription` has understood this since the audio-first path: it reads the entry
 * before failing, because a take already submitted to AssemblyAI keeps being redelivered
 * whenever `retireMessage` did not land, and failing on the delivery count alone would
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
  it("requeues a re-owned entry instead of burying it at the delivery ceiling", async () => {
    // claim_anonymous_data can move an entry to the destination while its message sits near
    // the ceiling. The run then fails on the old uid's FK and requeues — but if THIS is the
    // last allowed delivery, the guard would fail a perfectly healthy entry before anyone
    // resolved its new owner, turning the recovery into the permanent failure it prevents.
    vi.mocked(readJobs).mockResolvedValueOnce([
      {
        msgId: 1,
        entryId: "11111111-1111-1111-1111-111111111111",
        userId: "a0000000-0000-0000-0000-00000000000a",
        readCt: config.maxAttempts + 1,
      } as never,
    ]);
    // mockResolvedValue, not Once: the drain resolves owners for grouping AND again on the
    // poison path, and a one-shot mock would leave the second call empty.
    vi.mocked(entryOwners).mockResolvedValue(
      new Map([["11111111-1111-1111-1111-111111111111", "destination"]]),
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainEntryPipeline();

    // Handed to the new owner as a fresh message, and NOT failed. The retirement of the
    // leased message rides in the SAME transaction, so there is no separate archive.
    expect(handOffMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1, {
      entry_id: "11111111-1111-1111-1111-111111111111",
      user_id: "destination",
    });
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("keeps the leased message when the owner lookup itself fails", async () => {
    // Collapsing a thrown lookup into an empty map read as "not re-owned" and fell through
    // to the failure path below, marking a healthy re-owned entry failed on its last
    // delivery — the race this branch exists to prevent, reintroduced by its own error
    // handling. A transient error must cost a redelivery, not the entry.
    vi.mocked(readJobs).mockResolvedValueOnce([
      {
        msgId: 1,
        entryId: "11111111-1111-1111-1111-111111111111",
        userId: "a0000000-0000-0000-0000-00000000000a",
        readCt: config.maxAttempts + 1,
      } as never,
    ]);
    // First call is the grouping lookup, which tolerates failure; the poison-path call is
    // the one under test.
    vi.mocked(entryOwners)
      .mockResolvedValueOnce(new Map())
      .mockRejectedValueOnce(new Error("connection reset"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainEntryPipeline();

    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("keeps the leased message when the re-own handoff fails", async () => {
    // The old shape swallowed the enqueue error and archived anyway: the new owner never
    // got the work, the only remaining copy was deleted, and nothing was marked failed —
    // the entry left the pipeline silently. A transient pgmq failure must cost a
    // redelivery, not the entry. The handoff is now one transaction, so a failure leaves
    // BOTH halves undone — there is no window where the replacement exists without the
    // original being retired, or the reverse.
    vi.mocked(readJobs).mockResolvedValueOnce([
      {
        msgId: 1,
        entryId: "11111111-1111-1111-1111-111111111111",
        userId: "a0000000-0000-0000-0000-00000000000a",
        readCt: config.maxAttempts + 1,
      } as never,
    ]);
    vi.mocked(entryOwners).mockResolvedValue(
      new Map([["11111111-1111-1111-1111-111111111111", "destination"]]),
    );
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq unavailable"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainEntryPipeline();

    expect(retireMessage).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("archives without failing an entry whose job is already done", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockResolvedValueOnce({ status: "done", attempt: 1 });

    await drainEntryPipeline();

    expect(updateEntry).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    // Archiving is what stops the redelivery loop, so it happens either way.
    expect(retireMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
    expect(processEntry).not.toHaveBeenCalled();
  });

  it("fails an entry that never finished, exactly as before", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockResolvedValueOnce({ status: "running", attempt: 1 });

    await drainEntryPipeline();

    // One guarded transaction now, carrying the owner this message names — a claim can
    // land between the owner lookup and this write, and a stale delivery must not bury a
    // healthy re-owned entry (GOO-659).
    expect(failEntryAndJob).toHaveBeenCalledWith(
      ENTRY_ID,
      "pipeline_delivery_exhausted",
      "max delivery attempts exceeded",
      // The generation rides along, so a newer claim or a reanalysis landing in between is
      // not failed by a decision about a run that is already over. This message carries
      // none, so the status read's number is the fallback.
      { owner: USER_ID, attempt: 1 },
    );
    expect(retireMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
  });

  it("names the generation the MESSAGE carries, not the one the status read saw", async () => {
    // The race this closes: reanalyze_entry commits between this message being enqueued
    // and the status read below, so the read reports the FRESH run's generation. Failing
    // on that number marks the run the user just asked for as failed, and claimJob then
    // skips the message the RPC queued -- the retry silently never happens. The message's
    // own generation can only match the run this delivery actually belongs to (GOO-659).
    vi.mocked(readJobs).mockResolvedValueOnce([{ ...poisonMessage(), generation: 3 }]);
    vi.mocked(getJobStatus).mockResolvedValueOnce({ status: "running", attempt: 9 });

    await drainEntryPipeline();

    expect(failEntryAndJob).toHaveBeenCalledWith(
      ENTRY_ID,
      "pipeline_delivery_exhausted",
      "max delivery attempts exceeded",
      { owner: USER_ID, attempt: 3 },
    );
  });

  it("fails when there is no job row to read", async () => {
    // No row proves nothing about success, and the entry is still reachable by the user.
    // Absence must not be read as "already done" — that would archive a genuinely stuck
    // entry with no failure recorded and nothing left to retry into.
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockResolvedValueOnce(null);

    await drainEntryPipeline();

    // No job row means no generation to name — and failEntryAndJob treats a missing job as
    // its own case rather than a mismatch, so the entry is still marked failed instead of
    // being stranded non-terminal with nothing left to drive it.
    expect(failEntryAndJob).toHaveBeenCalledWith(
      ENTRY_ID,
      "pipeline_delivery_exhausted",
      "max delivery attempts exceeded",
      { owner: USER_ID },
    );
    expect(retireMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
  });

  it("leaves the message for redelivery when the job read throws", async () => {
    // The existing catch: an unexpected error leaves the message so VT expiry redelivers
    // it. Archiving here would discard an entry on a transient database blip.
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockRejectedValueOnce(new Error("connection terminated"));

    await drainEntryPipeline();

    expect(updateEntry).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
  });

  it("does not read the job row on an ordinary delivery", async () => {
    // One extra query per poisoned message is fine; one per message is not.
    vi.mocked(readJobs).mockResolvedValueOnce([{ ...poisonMessage(), readCt: 1 }]);

    await drainEntryPipeline();

    expect(getJobStatus).not.toHaveBeenCalled();
    // msgId rides along so a re-own mid-run can retire this message and enqueue its
    // replacement in one transaction rather than as two separately-failable steps.
    // The message's generation rides along too, and a null one has to reach processEntry
    // as null rather than be dropped: the claim reads null as "do not check", which is
    // what keeps messages queued before 20260920000015 draining instead of being archived
    // on their first read (GOO-659).
    expect(processEntry).toHaveBeenCalledWith(ENTRY_ID, USER_ID, undefined, 1, null, 0);
  });

  it("hands processEntry the key-retry count a hand-off carried (GOO-1139)", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([{ ...poisonMessage(), readCt: 1, generation: 4, keyRetries: 2 }]);

    await drainEntryPipeline();

    expect(processEntry).toHaveBeenCalledWith(ENTRY_ID, USER_ID, undefined, 1, 4, 2);
  });
});

  it("archives when the terminal write reports a stale generation", async () => {
    // failEntryAndJob does not return false for a moved generation: it rolls back the entry
    // half and throws StaleGenerationError. Unhandled, that reached the loop's catch, which
    // leaves the message leased -- and the message is already past the delivery ceiling, so
    // every redelivery threw again and it looped forever beside the replacement run.
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(getJobStatus).mockResolvedValueOnce({ status: "running", attempt: 1 });
    vi.mocked(failEntryAndJob).mockRejectedValueOnce(new StaleGenerationError("moved on"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainEntryPipeline();

    expect(retireMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
    warnSpy.mockRestore();
  });

describe("drainTranscription poison guard", () => {
  it("hands a re-owned take over instead of failing it at the ceiling", async () => {
    // claim_anonymous_data rewrites q_transcription, but pgmq.read has already LEASED this
    // message, so the rewrite cannot reach it — the payload still names the anonymous uid
    // while the entry row belongs to the destination. Without a re-own check the guard
    // marks a healthy take failed, and its audio is already deleted, so there is nothing
    // left to retry into: the recording is gone.
    vi.mocked(readJobs).mockResolvedValueOnce([
      { msgId: 7, entryId: ENTRY_ID, userId: USER_ID, readCt: config.maxAttempts + 1 } as never,
    ]);
    vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_ID, "destination"]]));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainTranscription();

    expect(handOffMessage).toHaveBeenCalledWith(config.queues.transcription, 7, {
      entry_id: ENTRY_ID,
      user_id: "destination",
    });
    expect(failEntryAndJob).not.toHaveBeenCalled();
    // The handoff retired the message inside its own transaction.
    expect(retireMessage).not.toHaveBeenCalled();
    // And it short-circuits before the audio read the fail path needs.
    expect(getEntryAudio).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("keeps a re-owned take when its handoff fails", async () => {
    vi.mocked(readJobs).mockResolvedValueOnce([
      { msgId: 7, entryId: ENTRY_ID, userId: USER_ID, readCt: config.maxAttempts + 1 } as never,
    ]);
    vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_ID, "destination"]]));
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq unavailable"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainTranscription();

    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("archives a take whose entry no longer exists", async () => {
    // The lookup SUCCEEDS and simply has no row for this entry: the account was deleted.
    // The guarded failEntryAndJob then returns false because there is nothing to update —
    // and reading that as an ownership race left the message unarchived, redelivering an
    // orphan forever. Distinguishing the two is the whole point of checking the map first.
    vi.mocked(readJobs).mockResolvedValueOnce([
      { msgId: 7, entryId: ENTRY_ID, userId: USER_ID, readCt: config.maxAttempts + 1 } as never,
    ]);
    vi.mocked(entryOwners).mockResolvedValue(new Map());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainTranscription();

    expect(retireMessage).toHaveBeenCalledWith(config.queues.transcription, 7);
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(handOffMessage).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("fails a genuinely stuck take guarded on owner AND entry status", async () => {
    // entryStatus is this path's generation surrogate: it never claimed a job, and
    // reanalyze_entry moves the entry to 'received' as part of the same reset that advances
    // the job generation. Without it a stale delivery could fail the run the retry is about
    // to perform, and claimJob would then skip the message that RPC enqueued.
    vi.mocked(readJobs).mockResolvedValueOnce([
      { msgId: 7, entryId: ENTRY_ID, userId: USER_ID, readCt: config.maxAttempts + 1 } as never,
    ]);
    vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_ID, USER_ID]]));
    vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: null, userId: "u1" } as never);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainTranscription();

    expect(failEntryAndJob).toHaveBeenCalledWith(
      ENTRY_ID,
      "transcription_delivery_exhausted",
      "max delivery attempts exceeded",
      { owner: USER_ID, entryStatus: "transcribing" },
    );
    expect(retireMessage).toHaveBeenCalledWith(config.queues.transcription, 7);
    warnSpy.mockRestore();
  });

  it("also names the generation when the message carries one", async () => {
    // entryStatus alone is not enough, and re-admission is where it breaks:
    // submit_audio_entry re-admits a FAILED audio entry and restores status =
    // 'transcribing', so a stale message matches the status predicate AGAIN and fails the
    // freshly re-admitted run before anything has processed it -- the user retried, and the
    // retry is what killed it. The message's own generation names the run the ceiling
    // decision was actually about (GOO-659).
    vi.mocked(readJobs).mockResolvedValueOnce([
      { msgId: 8, entryId: ENTRY_ID, userId: USER_ID, readCt: config.maxAttempts + 1, generation: 2 } as never,
    ]);
    vi.mocked(entryOwners).mockResolvedValue(new Map([[ENTRY_ID, USER_ID]]));
    vi.mocked(getEntryAudio).mockResolvedValueOnce({ audioPath: null, transcriptProviderId: null, userId: "u1" } as never);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainTranscription();

    expect(failEntryAndJob).toHaveBeenCalledWith(
      ENTRY_ID,
      "transcription_delivery_exhausted",
      "max delivery attempts exceeded",
      { owner: USER_ID, entryStatus: "transcribing", attempt: 2 },
    );
    warnSpy.mockRestore();
  });
});

describe("drainSeedPrompts", () => {
  it("leaves the message when the existence lookup fails, rather than archiving it", async () => {
    // seed_prompts stamps profiles.prompts_seeded_at BEFORE enqueueing, so nothing later
    // recreates this work. Archiving on a transient database error therefore discarded a
    // user's onboarding prompts permanently -- not what "best-effort" was meant to license.
    // The readCt ceiling still bounds the retries (GOO-659).
    vi.mocked(readSeedJobs).mockResolvedValueOnce([
      { msgId: 5, readCt: 1, userId: USER_ID, firstPart: null, focus: null },
    ]);
    vi.mocked(userExistsForWrite).mockRejectedValueOnce(new Error("connection reset"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainSeedPrompts();

    expect(processSeed).not.toHaveBeenCalled();
    expect(retireMessage).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("does not seed a uid that no longer exists, but still archives", async () => {
    // claim_anonymous_data deletes and re-sends this queue so the destination gets the
    // seed — but a re-send cannot cancel a message pgmq.read has ALREADY leased. Without
    // this check the leased worker spends an LLM call producing prompts for an account
    // that is gone, while the fresh message spends another for the destination: the
    // "nobody is seeded twice" guarantee needs the consumer's help, not just the re-send.
    vi.mocked(readSeedJobs).mockResolvedValueOnce([
      { msgId: 4, userId: USER_ID, firstPart: null, focus: "boundaries", readCt: 1 } as never,
    ]);
    vi.mocked(userExistsForWrite).mockResolvedValueOnce(false);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainSeedPrompts();

    expect(processSeed).not.toHaveBeenCalled();
    // Still archived: seeding is best-effort and must never loop.
    expect(retireMessage).toHaveBeenCalledWith(config.queues.seedPrompts, 4);
    warnSpy.mockRestore();
  });

  it("seeds normally when the account is still there", async () => {
    vi.mocked(readSeedJobs).mockResolvedValueOnce([
      { msgId: 5, userId: USER_ID, firstPart: null, focus: "boundaries", readCt: 1 } as never,
    ]);
    vi.mocked(userExistsForWrite).mockResolvedValueOnce(true);

    await drainSeedPrompts();

    expect(processSeed).toHaveBeenCalledWith(USER_ID, null, "boundaries");
  });

  it("archives an entry-pipeline message whose entry no longer exists", async () => {
    // A successful lookup with no row means the entry is gone with its account. The guarded
    // write would return false for that reason, and reading that as "the entry moved" kept
    // the message — redelivering an orphan forever. drainTranscription already archived
    // this shape; the entry pipeline now matches it.
    vi.mocked(readJobs).mockResolvedValueOnce([poisonMessage()]);
    vi.mocked(entryOwners).mockResolvedValue(new Map());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainEntryPipeline();

    expect(retireMessage).toHaveBeenCalledWith(config.queues.entryPipeline, 1);
    expect(failEntryAndJob).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
