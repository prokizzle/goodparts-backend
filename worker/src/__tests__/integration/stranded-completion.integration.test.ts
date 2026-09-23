import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  findStrandedCompletions,
  finishStrandedCompletion,
  sql,
  STRANDED_COMPLETION_GRACE_SECONDS,
} from "../../db.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The stranded completion, against a real database (GOO-685).
 *
 * (entries 'enriched', pipeline_jobs 'running') is what an instance death between
 * pipeline.ts's 'enriched' write and its completeJob leaves behind. Its recoverability is a
 * property of SQL predicates over two tables and two clocks, so a unit test that doubles
 * postgres.js can pin the statement's SHAPE but not whether it matches the row — which is
 * the only thing in question here.
 */
describeDb("stranded completions (real database)", () => {
  let fx: Fixture;
  const entryIds: string[] = [];

  const STALE = `${STRANDED_COMPLETION_GRACE_SECONDS + 60} seconds`;
  const FRESH = "1 second";

  /**
   * Both clocks are set at INSERT, never by a later UPDATE: entries_updated_at and
   * pipeline_jobs_updated_at are BEFORE UPDATE triggers, so an update would rewrite them to
   * now() and every row would read as freshly written.
   */
  async function seedPair(opts: {
    entryStatus?: string;
    jobStatus?: string;
    attempt?: number;
    entryAge?: string;
    jobAge?: string;
  } = {}): Promise<string> {
    const {
      entryStatus = "enriched",
      jobStatus = "running",
      attempt = 3,
      entryAge = STALE,
      jobAge = STALE,
    } = opts;
    const entryId = randomUUID();
    entryIds.push(entryId);
    await sql`
      insert into public.entries (id, user_id, status, transcript, themes, created_at, updated_at)
      values (${entryId}, ${fx.userId}, ${entryStatus}::public.entry_status, 'seeded',
              ${sql.array<string[]>([])}, now(), now() - ${entryAge}::interval)
    `;
    await sql`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, created_at, updated_at)
      values (${entryId}, ${fx.userId}, 'mapping', ${jobStatus}, ${attempt}, now(), now() - ${jobAge}::interval)
    `;
    return entryId;
  }

  async function job(entryId: string): Promise<{ status: string; stage: string; attempt: number }> {
    const [row] = await sql<{ status: string; stage: string; attempt: number }[]>`
      select status, stage, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    return { ...row!, attempt: Number(row!.attempt) };
  }

  async function postEnrichmentPayloads(entryId: string): Promise<unknown[]> {
    const rows = await sql<{ payload: unknown }[]>`
      select public.pgmq_payload(message) as payload from pgmq.q_post_enrichment
       where public.pgmq_payload(message)->>'entry_id' = ${entryId}
    `;
    return rows.map((r) => (typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload));
  }

  async function strandedIds(): Promise<string[]> {
    const rows = await findStrandedCompletions(50);
    return rows.filter((r) => r.userId === fx.userId).map((r) => r.entryId);
  }

  beforeEach(async () => {
    fx = await seedUser();
    entryIds.length = 0;
  });

  afterEach(async () => {
    for (const entryId of entryIds) {
      await sql`delete from pgmq.q_post_enrichment where public.pgmq_payload(message)->>'entry_id' = ${entryId}`;
    }
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("finds the pair every other sweep passes over", async () => {
    const stranded = await seedPair();

    expect(await strandedIds()).toEqual([stranded]);
  });

  it("does not see a live run's own completion window", async () => {
    // processEntry writes 'enriched' and then calls completeJob: on a live run this pair
    // exists for one statement round trip. The grace is what tells it from a dead one.
    await seedPair({ entryAge: FRESH, jobAge: FRESH });

    expect(await strandedIds()).toEqual([]);
  });

  it("does not see a fresh claim on an already-enriched entry", async () => {
    // A legacy message carrying no generation can re-claim an enriched entry, and until the
    // first stage's own entry write the pair is genuine but ALIVE. claimJob and setJobStage
    // bump the job row, which is why the job clock is in the predicate too.
    await seedPair({ entryAge: STALE, jobAge: FRESH });

    expect(await strandedIds()).toEqual([]);
  });

  it("leaves the abandoned-job sweep's own territory alone", async () => {
    // Anything short of 'enriched' is reconcile_abandoned_pipeline_jobs' (20260920000015):
    // its recovery is a reset and a requeue, which is right for a run that has not finished
    // and wrong for one whose result is already on the user's screen.
    await seedPair({ entryStatus: "mapping" });
    await seedPair({ entryStatus: "failed" });
    await seedPair({ jobStatus: "done" });

    expect(await strandedIds()).toEqual([]);
  });

  it("finishes the job exactly as completeJob would, and queues the enrichment it owed", async () => {
    const entryId = await seedPair({ attempt: 4 });

    expect(await finishStrandedCompletion(entryId, fx.userId, 4)).toBe(true);

    expect(await job(entryId)).toEqual({ status: "done", stage: "enriched", attempt: 4 });
    // The entry is left exactly as the user has already seen it — no reset, no re-run.
    const [entry] = await sql<{ status: string }[]>`
      select status from public.entries where id = ${entryId}
    `;
    expect(entry).toEqual({ status: "enriched" });
    expect(await postEnrichmentPayloads(entryId)).toEqual([
      { entry_id: entryId, user_id: fx.userId, generation: 4 },
    ]);
    // And it is no longer stranded, so the next sweep passes over it.
    expect(await strandedIds()).toEqual([]);
  });

  it("refuses a generation a reanalysis has moved past", async () => {
    const entryId = await seedPair({ attempt: 4 });

    expect(await finishStrandedCompletion(entryId, fx.userId, 3)).toBe(false);

    expect(await job(entryId)).toEqual({ status: "running", stage: "mapping", attempt: 4 });
    expect(await postEnrichmentPayloads(entryId)).toEqual([]);
  });

  it("refuses a pair that is still inside the grace", async () => {
    const entryId = await seedPair({ entryAge: FRESH, jobAge: FRESH });

    // The decision is re-taken here under the row lock, not trusted from the scan.
    expect(await finishStrandedCompletion(entryId, fx.userId, 3)).toBe(false);
    expect(await job(entryId)).toEqual({ status: "running", stage: "mapping", attempt: 3 });
  });

  it("lets exactly one of two concurrent finishers own the completion", async () => {
    const entryId = await seedPair();

    // Two instances sweep on the same minute; a live run reaching completeJob is the same
    // race. 'running' -> 'done' is once-only, so only one may replay the push and the
    // post-enrichment enqueue — the double-drive this whole design exists to avoid.
    const results = await Promise.all([
      finishStrandedCompletion(entryId, fx.userId, 3),
      finishStrandedCompletion(entryId, fx.userId, 3),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await postEnrichmentPayloads(entryId)).toHaveLength(1);
  });

  it("does not queue post-enrichment for a withdrawn account, but still finishes the job", async () => {
    // The gate is READ HERE, under lock_account_for_write, inside the same transaction as the
    // send -- not handed in by the caller. A caller's answer is a snapshot, and
    // confirmOneCollectionWithdrawal can stamp effective_at between that snapshot and this
    // commit: its readiness proves "queued jobs stopped" partly from an empty
    // q_post_enrichment, and no clause of it matches an ('enriched','running') pair.
    const entryId = await seedPair();
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by)
      values (${fx.userId}, 'collection', 'account_holder')
    `;

    expect(await finishStrandedCompletion(entryId, fx.userId, 3)).toBe(true);

    // The completion itself still lands: that work finished BEFORE the withdrawal, and
    // leaving the job 'running' would only make it disagree with an entry the user can read.
    expect(await job(entryId)).toEqual({ status: "done", stage: "enriched", attempt: 3 });
    expect(await postEnrichmentPayloads(entryId)).toEqual([]);
  });

  it("queues it again once the account is reinstated", async () => {
    // The mirror of the case above, and the reason the read is an existence check on
    // `reinstated_at is null` rather than on the row: a reinstated episode is not a
    // withdrawal, and the sweep must not keep dropping enrichment for it forever.
    const entryId = await seedPair();
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by, reinstated_at)
      values (${fx.userId}, 'collection', 'account_holder', now())
    `;

    expect(await finishStrandedCompletion(entryId, fx.userId, 3)).toBe(true);

    expect(await postEnrichmentPayloads(entryId)).toEqual([
      { entry_id: entryId, user_id: fx.userId, generation: 3 },
    ]);
  });
});
