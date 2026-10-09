import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { completeTranscription, failTranscription, sql } from "../../db.ts";
import { analysisErrorCopy } from "../../analysis-error.ts";
import { TRANSCRIPTION_TIMEOUT_CODE } from "../../util.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * completeTranscription / failTranscription against a real database.
 *
 * Both carry a guarantee that only a real transaction can demonstrate: the entry write,
 * the pipeline_jobs write and the pgmq enqueue either all land or none do, and the guard
 * on "is this entry still awaiting THIS transcription" is part of the UPDATE's own
 * predicate rather than a separate read. A unit test with a mocked client can assert the
 * calls were made; it cannot assert they were atomic, or that the predicate matched what
 * the database actually holds.
 *
 * That matters here more than most places. The audio is deleted immediately after
 * submission, so a write that half-lands leaves an entry whose only recording is gone —
 * the failure mode the whole redelivery design exists to avoid.
 */

let fx: Fixture;
const QUEUE = "entry_pipeline";

interface SeedOpts {
  status?: string;
  providerId?: string | null;
  transcript?: string | null;
  analysisError?: string | null;
  /**
   * The machine half of the failure, and the one the recovery predicate reads
   * (`db.ts` matches `analysis_error_code`, never the sentence — that separation is the
   * whole point of GOO-430). Seeding only `analysisError` leaves this null, so a row
   * meant to represent a timed-out entry does not match and the recovery path under
   * test is never entered.
   */
  analysisErrorCode?: string | null;
  jobStatus?: string;
}

async function seedEntry(opts: SeedOpts = {}): Promise<string> {
  const {
    status = "transcribing",
    providerId = "t_provider",
    transcript = null,
    analysisError = null,
    analysisErrorCode = null,
    jobStatus = "running",
  } = opts;
  const id = randomUUID();
  await sql`
    insert into public.entries (id, user_id, status, transcript, transcript_provider_id, analysis_error, analysis_error_code, themes, created_at, updated_at)
    values (${id}, ${fx.userId}, ${status}::public.entry_status, ${transcript}, ${providerId},
            ${analysisError}, ${analysisErrorCode}, ${sql.array<string[]>([])}, now(), now())
  `;
  await sql`
    insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, created_at, updated_at)
    values (${id}, ${fx.userId}, 'transcribing', ${jobStatus}, 0, now(), now())
  `;
  return id;
}

/**
 * Messages currently on the queue for this entry. pgmq rows are not FK-attached, so they
 * are cleaned up separately from the fixture.
 *
 * The normalisation covers a shape older messages may still have. `enqueue` and
 * `completeTranscription` used to send `${JSON.stringify(payload)}::jsonb`: postgres.js resolves
 * that parameter as jsonb and serializes the string a second time, so the column held a jsonb
 * STRING SCALAR rather than an object, `message->>'entry_id'` was null, and a SQL-side filter
 * silently counted zero. Both now send `::text::jsonb` (db.ts), and the unit suite bans a bare
 * `}::jsonb` bind in worker source (no-bare-jsonb-bind.test.ts, GOO-939).
 *
 * `db.ts:parsePgmqMessage` normalises both shapes on the read side. This mirrors that, so the
 * assertion reflects what the worker really sees rather than what the payload looks like in
 * TypeScript.
 */
async function queuedPayloads(entryId: string): Promise<{ generation?: number }[]> {
  const rows = await sql<{ message: unknown }[]>`select message from pgmq.q_entry_pipeline`;
  return rows
    .map((r) => (typeof r.message === "string" ? JSON.parse(r.message) : r.message))
    .filter((p: { entry_id?: string }) => p?.entry_id === entryId);
}

async function queuedFor(entryId: string): Promise<number> {
  return (await queuedPayloads(entryId)).length;
}

describeDb("transcription transactions (real database)", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  beforeEach(async () => {
    await sql`delete from pgmq.q_entry_pipeline`;
  });
  afterEach(async () => {
    await sql`delete from public.entries where user_id = ${fx.userId}`;
  });

  it("writes the transcript and enqueues the next stage together", async () => {
    const id = await seedEntry();

    const applied = await completeTranscription(id, "t_provider", "the words", QUEUE, {
      entry_id: id,
      user_id: fx.userId,
    });

    expect(applied).toBe(true);
    const [entry] = await sql<{ status: string; transcript: string; transcript_provider_id: string | null }[]>`
      select status::text, transcript, transcript_provider_id from public.entries where id = ${id}
    `;
    expect(entry.status).toBe("received");
    expect(entry.transcript).toBe("the words");
    // Cleared so a redelivery cannot re-apply against the same provider id.
    expect(entry.transcript_provider_id).toBeNull();
    expect(await queuedFor(id)).toBe(1);
  });

  // The guard lives in the UPDATE's predicate. A stale provider id means this delivery is
  // for a transcription the entry is no longer waiting on — nothing may be written, and
  // critically nothing may be enqueued, or the pipeline would run on an absent transcript.
  it("writes nothing and enqueues nothing when the provider id does not match", async () => {
    const id = await seedEntry({ providerId: "t_current" });

    const applied = await completeTranscription(id, "t_stale", "wrong words", QUEUE, {
      entry_id: id,
      user_id: fx.userId,
    });

    expect(applied).toBe(false);
    const [entry] = await sql<{ status: string; transcript: string | null }[]>`
      select status::text, transcript from public.entries where id = ${id}
    `;
    expect(entry.status).toBe("transcribing");
    expect(entry.transcript).toBeNull();
    expect(await queuedFor(id)).toBe(0);
  });

  it("refuses to overwrite an entry that already has a transcript", async () => {
    const id = await seedEntry({ transcript: "already here" });

    const applied = await completeTranscription(id, "t_provider", "second write", QUEUE, {
      entry_id: id,
      user_id: fx.userId,
    });

    expect(applied).toBe(false);
    const [entry] = await sql<{ transcript: string }[]>`
      select transcript from public.entries where id = ${id}
    `;
    expect(entry.transcript).toBe("already here");
    expect(await queuedFor(id)).toBe(0);
  });

  // reconcile_stuck_transcriptions fails both the entry and its job. A late-but-valid
  // webhook must be able to recover that, which is the one 'failed' state that is not
  // terminal — and the job row has to be reset or entry_pipeline's claimJob will not run.
  it("recovers a timeout-failed entry and resets its failed job", async () => {
    const id = await seedEntry({
      status: "failed",
      // Both halves, exactly as reconcile_stuck_transcriptions writes them: the sentence a
      // user reads and the code the worker matches. The sentence is deliberately a
      // different string from the constant the worker knows about — that independence is
      // the property GOO-430 buys, and seeding them together is what proves recovery keys
      // on the code rather than on the copy.
      analysisError: "Transcription timed out. Please try again.",
      analysisErrorCode: TRANSCRIPTION_TIMEOUT_CODE,
      jobStatus: "failed",
    });

    const applied = await completeTranscription(id, "t_provider", "late but valid", QUEUE, {
      entry_id: id,
      user_id: fx.userId,
    });

    expect(applied).toBe(true);
    const [entry] = await sql<{ status: string; analysis_error: string | null }[]>`
      select status::text, analysis_error from public.entries where id = ${id}
    `;
    expect(entry.status).toBe("received");
    expect(entry.analysis_error).toBeNull();
    const [job] = await sql<{ status: string; stage: string; attempt: number; error: string | null }[]>`
      select status, stage, attempt, error from public.pipeline_jobs where entry_id = ${id}
    `;
    // attempt is 1, not the 0 this recovery passes: a transition into 'pending' ADVANCES
    // the generation, enforced by a trigger on pipeline_jobs (GOO-659). The worker's
    // terminal writes are guarded on that number, so a reset reusing a generation still in
    // flight would let the stale run mark this fresh one terminal — after which claimJob
    // skips the message this recovery just enqueued.
    expect(job).toMatchObject({ status: "pending", stage: "received", attempt: 1, error: null });
    const queued = await queuedPayloads(id);
    expect(queued).toHaveLength(1);
    // And the message names that ADVANCED generation, not the 0 the recovery passed. The
    // payload is stamped after the reset, inside the same transaction, precisely so the
    // trigger's increment is reflected -- a payload built beforehand would name a
    // generation the row had already moved past and the claim would refuse it, stranding
    // the transcript this recovery exists to rescue (GOO-659).
    expect(queued[0]?.generation).toBe(1);
  });

  it("leaves a non-timeout failure terminal", async () => {
    // A DIFFERENT code, not a null one. With `analysis_error_code` left null this test
    // passes whether the predicate discriminates on the code or merely on its presence —
    // it would keep passing against a `where analysis_error_code is not null`. Seeding a
    // real, non-matching code is what makes it prove the thing it claims to.
    const id = await seedEntry({
      status: "failed",
      analysisError: analysisErrorCopy("analysis_failed"),
      analysisErrorCode: "analysis_failed",
    });

    const applied = await completeTranscription(id, "t_provider", "too late", QUEUE, {
      entry_id: id,
      user_id: fx.userId,
    });

    expect(applied).toBe(false);
    expect(await queuedFor(id)).toBe(0);
  });

  it("fails the entry and its job together", async () => {
    const id = await seedEntry();

    const applied = await failTranscription(id, "t_provider", "transcription_failed", "job gave up");

    expect(applied).toBe(true);
    const [entry] = await sql<{ status: string; analysis_error: string; analysis_error_code: string }[]>`
      select status::text, analysis_error, analysis_error_code from public.entries where id = ${id}
    `;
    // A code and its fixed copy, never free text (GOO-1039).
    expect(entry).toMatchObject({
      status: "failed",
      analysis_error: analysisErrorCopy("transcription_failed"),
      analysis_error_code: "transcription_failed",
    });
    const [job] = await sql<{ status: string; error: string }[]>`
      select status, error from public.pipeline_jobs where entry_id = ${id}
    `;
    expect(job).toMatchObject({ status: "failed", error: "job gave up" });
  });

  it("does not fail an entry that has moved on", async () => {
    const id = await seedEntry({ status: "enriched" });

    const applied = await failTranscription(id, "t_provider", "transcription_failed", "job gave up");

    expect(applied).toBe(false);
    const [entry] = await sql<{ status: string }[]>`select status::text from public.entries where id = ${id}`;
    expect(entry.status).toBe("enriched");
    const [job] = await sql<{ status: string }[]>`select status from public.pipeline_jobs where entry_id = ${id}`;
    // The job write is inside the same transaction, past the early return — so a guard
    // that rejected the entry must have left the job untouched too.
    expect(job.status).toBe("running");
  });
});
