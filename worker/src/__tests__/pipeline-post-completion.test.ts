import { describe, it, expect, vi, beforeEach } from "vitest";

// Same shape as pipeline-transcript-guard.test.ts: pipeline.ts pulls in every stage and each
// stage imports from db.ts, so the mock has to be complete or ESM named-import validation
// fails on a missing binding.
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
  // The post-enrichment enqueue is no longer db.ts's unlocked `enqueue`: it takes the
  // account lock and re-checks the withdrawal in the same transaction that sends, so the
  // confirming pass cannot stamp effective_at with this message about to appear behind it.
  enqueueUnlessWithdrawn: vi.fn(async () => "enqueued"),
}));
vi.mock("../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import { processEntry } from "../pipeline.ts";
import { failEntryAndJob, getEntry, claimJob, completeJob, updateEntry, updateEntryForGeneration, enqueue, chargeTrialOnce, userExists } from "../db.ts";
import { enqueueUnlessWithdrawn } from "../withdrawalGate.ts";
import { captureError } from "../sentry.ts";
import { sendEntryPush } from "../push-sender.ts";
import type { Stage } from "../stages/types.ts";

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks clears CALLS, not implementations or queued once-values, so a
  // mockResolvedValueOnce set by one test can still be waiting for the next one to consume.
  // updateEntryForGeneration decides whether a run continues at all, so a leaked `false`
  // silently turns unrelated tests into "the generation was superseded" and they stop
  // before the effects they are actually asserting. Re-assert the ordinary case explicitly.
  vi.mocked(updateEntryForGeneration).mockReset().mockResolvedValue(true);
});

const ENTRY = {
  id: "e1",
  user_id: "u1",
  transcript: "I noticed the planner showing up again today.",
  cleaned_transcript: null,
  status: "received",
  transcript_provider_id: null,
  analysis_error: null,
  analysis_error_code: null,
};

/** Same shape as pipeline-user-gone.test.ts: what postgres.js threw live (GOODPARTS-SERVER-F). */
const USER_GONE_FK = Object.assign(
  new Error('insert or update on table "memory" violates foreign key constraint "memory_user_id_fkey"'),
  { code: "23503", constraint_name: "memory_user_id_fkey" },
);

const noopStage: Stage = { name: "cleaning", run: async () => {} };

/**
 * Post-completion bookkeeping must not be able to fail a finished entry.
 *
 * The trial charge and the enqueue run after updateEntry(enriched) and completeJob. Both are bare
 * `await sql` calls in db.ts, so a transient database or pgmq error rejects them. Before this
 * guard, that rejection fell into processEntry's catch, which calls failJob — overwriting a
 * completed job with an error and surfacing a successfully analysed entry to the user as
 * failed. The caller archives the message as terminal, so nothing ever retried it, and the
 * work genuinely was done so a redelivery would be skipped as stale anyway.
 */
describe("processEntry post-completion bookkeeping", () => {
  it("still reports done when the trial charge rejects, and never fails the job", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(chargeTrialOnce).mockRejectedValueOnce(new Error("deadlock detected"));

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(completeJob).toHaveBeenCalledWith("e1", 1);
    expect(failEntryAndJob).not.toHaveBeenCalled();
    // The entry stays enriched — nothing wrote a failed status over it. That write is
    // generation-guarded now, so it names the claim's attempt: a run whose generation was
    // superseded must not present an entry as finished while the run that actually owns it
    // is still pending (GOO-659).
    expect(updateEntryForGeneration).toHaveBeenCalledWith("e1", { status: "enriched" }, 1);
    expect(updateEntry).not.toHaveBeenCalledWith("e1", expect.objectContaining({ status: "failed" }));
  });

  it("continues to post-enrichment even when the trial charge was the thing that failed", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(chargeTrialOnce).mockRejectedValueOnce(new Error("deadlock detected"));

    await processEntry("e1", "u1", [noopStage]);

    // Each effect is guarded independently, so one failing does not skip the next. If they
    // shared a try block, losing the trial charge would silently cost the user their
    // prompts and part summaries too.
    expect(enqueueUnlessWithdrawn).toHaveBeenCalledTimes(1);
    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "completed");
  });

  it("bills the entry's CURRENT owner, not the uid the message was enqueued with", async () => {
    // claim_anonymous_data re-owns an anonymous account's entries and rewrites the queued
    // messages naming it. What it cannot reach is a message a worker has ALREADY leased:
    // that payload is in memory, holding a uid the claim is about to delete. Everything
    // billed to it — the trial charge, the push, the post_enrichment enqueue — would then
    // name a non-existent account, and the FK-backed writes downstream fail.
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY, user_id: "permanent" });
    // The owner now comes back FROM the claim, in the same statement that claims, so that
    // a claim landing between the pre-claim read and the claim cannot leave this run
    // holding the old uid (GOO-659).
    vi.mocked(claimJob).mockResolvedValueOnce({ attempt: 1, ownerId: "permanent" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processEntry("e1", "anon-deleted", [noopStage]);

    expect(res).toEqual({ status: "done" });
    // chargeTrialOnce resolves the account from the entry itself, so it takes only the id.
    // The two that DO carry a uid are the ones that mattered here.
    expect(enqueueUnlessWithdrawn).toHaveBeenCalledWith(expect.anything(), "permanent", {
      entry_id: "e1",
      user_id: "permanent",
      generation: 1,
    });
    expect(sendEntryPush).toHaveBeenCalledWith("permanent", "e1", "completed");
    // The divergence is logged rather than passed over silently: it means a claim landed
    // mid-flight, which is rare enough to be worth seeing in the Cloud Run logs.
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("re-reads the owner after the stages, so a mid-run claim bills the new account", async () => {
    // The stages take minutes and a claim can commit anywhere in that window, so the owner
    // read before them is stale by the time these effects run. This is where staleness
    // costs something: the charge bills an account and the enqueue writes the uid the next
    // worker acts on.
    vi.mocked(getEntry)
      .mockResolvedValueOnce({ ...ENTRY, user_id: "anon" })
      .mockResolvedValueOnce({ ...ENTRY, user_id: "permanent" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await processEntry("e1", "anon", [noopStage]);

    expect(enqueueUnlessWithdrawn).toHaveBeenCalledWith(expect.anything(), "permanent", {
      entry_id: "e1",
      user_id: "permanent",
      generation: 1,
    });
    expect(sendEntryPush).toHaveBeenCalledWith("permanent", "e1", "completed");
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("never fails a completed job because the owner re-read threw", async () => {
    // The re-read sits below completeJob, where the invariant is that nothing may reach the
    // catch: a throw there would overwrite a finished job with an error and show the user a
    // successfully analysed entry as failed, with no retry because the caller archives the
    // message as terminal.
    vi.mocked(getEntry)
      .mockResolvedValueOnce({ ...ENTRY, user_id: "u1" })
      .mockRejectedValueOnce(new Error("db down"));

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalledWith("e1", expect.objectContaining({ status: "failed" }));
    // And the effects still run, addressed to the owner known before the stages.
    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "completed");
  });

  it("stops before the next stage once its generation is superseded", async () => {
    // The race: a reanalysis (or the abandonment sweep) advances the generation while this
    // run is mid-pipeline. Before the guard, the run carried on through every remaining
    // stage, paying for each LLM call, and only had its JOB writes rejected at the end --
    // while its unguarded entry writes dragged the status the user is watching backwards
    // through stages the live run had already passed (GOO-659).
    const second = { name: "analyze", run: vi.fn(async () => {}) } as unknown as Stage;
    vi.mocked(updateEntryForGeneration).mockResolvedValueOnce(false);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processEntry("e1", "u1", [noopStage, second]);

    // Archived, not failed: the work is not lost, it belongs to the run that superseded
    // this one. Nothing is marked failed and no push goes out.
    expect(res).toEqual({ status: "skipped" });
    expect(second.run).not.toHaveBeenCalled();
    expect(completeJob).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(sendEntryPush).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("does not present an entry as enriched once its generation is superseded", async () => {
    // The sharpest case: 'enriched' is what the user reads as "done". A stale run writing
    // it left an entry shown as finished whose own job was still pending, with the run
    // that actually owns it yet to produce anything.
    vi.mocked(updateEntryForGeneration)
      .mockResolvedValueOnce(true) // the stage-status write
      .mockResolvedValueOnce(false); // the 'enriched' write, after the claim moved on
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "skipped" });
    expect(completeJob).not.toHaveBeenCalled();
    expect(sendEntryPush).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("falls back to the pre-stage owner when the re-read finds nothing", async () => {
    // A deleted entry must not turn the post-completion effects into no-ops addressed to
    // undefined — the analysis still happened and the user is still owed the notification.
    vi.mocked(getEntry)
      .mockResolvedValueOnce({ ...ENTRY, user_id: "u1" })
      .mockResolvedValueOnce(null);

    await processEntry("e1", "u1", [noopStage]);

    expect(sendEntryPush).toHaveBeenCalledWith("u1", "e1", "completed");
  });

  it("requeues under the new owner instead of failing an entry a claim re-owned mid-stage", async () => {
    // The stages write user-scoped rows, so the first one to touch them after a claim fails
    // the FK. Failing the entry there would show a live user a terminal analysis failure for
    // a merge they just completed — the journal is alive under the destination account.
    vi.mocked(getEntry)
      .mockResolvedValueOnce({ ...ENTRY, user_id: "anon" })
      .mockResolvedValueOnce({ ...ENTRY, user_id: "permanent" });
    vi.mocked(userExists).mockResolvedValueOnce(false);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await processEntry("e1", "anon", [
      { name: "cleaning", run: async () => { throw USER_GONE_FK; } } as Stage,
    ]);

    // `skipped` lets the drain archive THIS message, which is correct only because a fresh
    // one now exists under the new owner. A fresh message also starts at readCt 0, out of
    // reach of the drain's delivery-ceiling guard.
    expect(result.status).toBe("skipped");
    // The generation travels with the handoff. The claim already advanced it, so the
    // replacement has to name the number the row holds now, or it would arrive as its
    // own stale message and be archived instead of run (GOO-659).
    // requeueEntryPipeline, which is db.ts's plain enqueue: this is entry_pipeline, not the
    // post-enrichment queue the confirming pass reads as evidence.
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), {
      entry_id: "e1",
      user_id: "permanent",
      generation: 1,
    });
    // Nothing is marked failed and nothing is pushed: this run simply has not finished.
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalledWith("e1", expect.objectContaining({ status: "failed" }));
    expect(sendEntryPush).not.toHaveBeenCalledWith("anon", "e1", "failed");
    warnSpy.mockRestore();
  });

  it("still reports done when the post-enrichment enqueue rejects", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    vi.mocked(enqueueUnlessWithdrawn).mockRejectedValueOnce(new Error("pgmq unavailable"));

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });

  it("reports the failure at warning rather than swallowing it", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });
    const boom = new Error("pgmq unavailable");
    vi.mocked(enqueueUnlessWithdrawn).mockRejectedValueOnce(boom);

    await processEntry("e1", "u1", [noopStage]);

    // Not silent: a lost enqueue means this entry never gets prompts or refreshed part
    // summaries, which is worth an alert even though it is not worth failing the entry.
    expect(captureError).toHaveBeenCalledWith(
      boom,
      { flow: "enqueuePostEnrichment", entryId: "e1", userId: "u1" },
      "warning",
    );
  });

  it("does not report anything when both effects succeed", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...ENTRY });

    const res = await processEntry("e1", "u1", [noopStage]);

    expect(res).toEqual({ status: "done" });
    expect(chargeTrialOnce).toHaveBeenCalledWith("e1");
    expect(enqueueUnlessWithdrawn).toHaveBeenCalledTimes(1);
    expect(captureError).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
  });
});
