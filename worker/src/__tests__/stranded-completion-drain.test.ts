import { beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1040: the begun-delete gate (account-delete-gate.ts) lets every message through here.
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: vi.fn(async () => "proceed") }));

/**
 * The worker half of the stranded-completion recovery (GOO-685).
 *
 * WHAT IT RECOVERS. processEntry writes entries.status = 'enriched' and only THEN calls
 * completeJob. An instance that dies between those two statements leaves the pair
 * (entries 'enriched', pipeline_jobs 'running'), and nothing looked at it: the abandoned-job
 * sweep excludes 'enriched' on purpose, both transcription sweeps require 'transcribing',
 * and reinstate_account_processing replays only 'received'. Everything below completeJob was
 * therefore lost for that entry — the trial charge, the post-enrichment enqueue (and with it
 * the embedding, the summaries and the suggested prompts, permanently), the completion push.
 *
 * The same pair is what the withdrawal park reaches from the other side, by retiring the
 * delivery that carried it; this sweep needs no message at all, which is why it covers both.
 */
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  retireMessage: vi.fn(async () => {}),
  entryOwners: vi.fn(async () => new Map<string, string>()),
  failEntryAndJob: vi.fn(async () => true),
  getEntry: vi.fn(async () => null),
  getEntryAudio: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => null),
  readJobs: vi.fn(async () => []),
  readSeedJobs: vi.fn(async () => []),
  readResynthesisJobs: vi.fn(async () => []),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  userExistsForWrite: vi.fn(async () => true),
  handOffMessage: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  parkWithdrawnMessage: vi.fn(async () => {}),
  admitVendorErasureKinds: vi.fn(async () => 0),
  analyticsIdsOwned: vi.fn(async () => false),
  markDeletionCovered: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  recordDeletionFailure: vi.fn(async () => {}),
  StaleGenerationError: class StaleGenerationError extends Error {},
  // The sweep's own three bindings. worker.ts reaches them through a namespace import, so
  // the two dozen wholesale db.ts mocks that predate this file keep loading.
  findStrandedCompletions: vi.fn(async () => []),
  finishStrandedCompletion: vi.fn(async () => true),
  chargeTrialOnce: vi.fn(async () => true),
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({ processSeed: vi.fn(async () => {}) }));
vi.mock("../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import { drainStrandedCompletions } from "../worker.ts";
import * as db from "../db.ts";
import { sendEntryPush } from "../push-sender.ts";
import { endLiveActivities } from "../apns-sender.ts";

const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const STRANDED = { entryId: ENTRY, userId: OWNER, attempt: 3 };

/**
 * The sweep paces itself on a wall clock, so every call passes its own `now`. Monotonically
 * increasing and a long way apart, so a test that does not mean to exercise the pacing never
 * trips over it.
 */
let clock = 1_000_000;
function nextTick(): number {
  clock += 3_600_000;
  return clock;
}

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks clears calls, not implementations, so every default is restated here:
  // a leaked mockResolvedValue would silently change which branch a later test exercises.
  vi.mocked(db.sql).mockResolvedValue([] as never); // collectionGate: no withdrawal row
  vi.mocked(db.findStrandedCompletions).mockResolvedValue([STRANDED]);
  vi.mocked(db.finishStrandedCompletion).mockResolvedValue(true);
  vi.mocked(db.chargeTrialOnce).mockResolvedValue(true);
});

describe("drainStrandedCompletions", () => {
  it("finishes the completion an abandoned run left behind, and replays what it owed", async () => {
    expect(await drainStrandedCompletions(nextTick())).toBe(1);

    expect(db.finishStrandedCompletion).toHaveBeenCalledWith(ENTRY, OWNER, 3);
    // Everything processEntry does below completeJob, in the order it does it.
    expect(db.chargeTrialOnce).toHaveBeenCalledWith(ENTRY);
    expect(sendEntryPush).toHaveBeenCalledWith(OWNER, ENTRY, "completed");
    expect(endLiveActivities).toHaveBeenCalledWith(OWNER, ENTRY);
  });

  it("does not hand the gate's answer to the writer, for a withdrawn account either", async () => {
    // collectionGate: one un-reinstated 'collection' withdrawal row.
    vi.mocked(db.sql).mockResolvedValue([{ user_id: OWNER }] as never);

    expect(await drainStrandedCompletions(nextTick())).toBe(1);

    // The post_enrichment decision is re-taken inside finishStrandedCompletion's own
    // transaction, under lock_account_for_write, because that is the only place it serialises
    // with confirmOneCollectionWithdrawal -- an answer read out here is a snapshot the stamp
    // can overtake. So the call carries no gate argument in either direction.
    expect(db.finishStrandedCompletion).toHaveBeenCalledWith(ENTRY, OWNER, 3);
    // The completion itself is not collection: the work finished BEFORE the withdrawal, and
    // leaving the job 'running' would only make it disagree with an entry the user can read.
    expect(sendEntryPush).toHaveBeenCalledWith(OWNER, ENTRY, "completed");
  });

  it("leaves the pair alone when the withdrawal lookup fails", async () => {
    vi.mocked(db.sql).mockRejectedValue(new Error("pool exhausted") as never);

    expect(await drainStrandedCompletions(nextTick())).toBe(0);

    // Unknown is not "proceed": the enqueue is the irreversible half, and the pair costs
    // one more minute of waiting rather than a post-enrichment run for a withdrawn account.
    expect(db.finishStrandedCompletion).not.toHaveBeenCalled();
  });

  it("replays nothing when a live run or another instance won the transition", async () => {
    vi.mocked(db.finishStrandedCompletion).mockResolvedValue(false);

    expect(await drainStrandedCompletions(nextTick())).toBe(0);

    // The once-only 'running' -> 'done' transition is what decides who owns the effects.
    // Replaying them here as well is the double-drive the guard exists to prevent — a
    // second "your entry is ready" push for one entry.
    expect(db.chargeTrialOnce).not.toHaveBeenCalled();
    expect(sendEntryPush).not.toHaveBeenCalled();
    expect(endLiveActivities).not.toHaveBeenCalled();
  });

  it("does not scan on every poll", async () => {
    const at = nextTick();
    await drainStrandedCompletions(at);
    expect(db.findStrandedCompletions).toHaveBeenCalledTimes(1);

    // The poll loop spins every two seconds when idle and the scan has no index to sit on.
    await drainStrandedCompletions(at + 2_000);
    await drainStrandedCompletions(at + 30_000);
    expect(db.findStrandedCompletions).toHaveBeenCalledTimes(1);

    await drainStrandedCompletions(at + 60_000);
    expect(db.findStrandedCompletions).toHaveBeenCalledTimes(2);
  });

  it("does not let a failed scan reach the poll loop", async () => {
    vi.mocked(db.findStrandedCompletions).mockRejectedValue(new Error("connection reset"));

    await expect(drainStrandedCompletions(nextTick())).resolves.toBe(0);
  });

  it("an imported stranded completion is finished, charged and its card ended, without a push", async () => {
    // GOO-620 (017:28-29): an import never pushes, on this path either. The charge is still
    // attempted (a no-op for an import, stamped at admission) and the Lock Screen card still
    // ends, because it counts imports in flight.
    vi.mocked(db.findStrandedCompletions).mockResolvedValue([{ ...STRANDED, source: "import" }]);

    expect(await drainStrandedCompletions(nextTick())).toBe(1);

    expect(db.finishStrandedCompletion).toHaveBeenCalledWith(ENTRY, OWNER, 3);
    expect(db.chargeTrialOnce).toHaveBeenCalledWith(ENTRY);
    expect(endLiveActivities).toHaveBeenCalledWith(OWNER, ENTRY);
    expect(sendEntryPush).not.toHaveBeenCalled();
  });

  it("does not let one entry's failure abandon the rest of the batch", async () => {
    const other = { entryId: "22222222-2222-2222-2222-222222222222", userId: OWNER, attempt: 1 };
    vi.mocked(db.findStrandedCompletions).mockResolvedValue([STRANDED, other]);
    vi.mocked(db.finishStrandedCompletion).mockImplementation(async (entryId: string) => {
      if (entryId === ENTRY) throw new Error("deadlock detected");
      return true;
    });

    expect(await drainStrandedCompletions(nextTick())).toBe(1);

    expect(sendEntryPush).toHaveBeenCalledWith(OWNER, other.entryId, "completed");
  });
});
