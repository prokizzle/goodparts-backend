import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { parkWithdrawnMessage, sql } from "../../db.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

describeDb("parkWithdrawnMessage (real database)", () => {
  let fx: Fixture;
  const entryIds: string[] = [];

  /**
   * `jobAge` backdates the job row's heartbeat, which is what tells a live run from an
   * abandoned one. INSERTed rather than UPDATEd because the pipeline_jobs updated_at trigger
   * would rewrite it to now() and the row would read as freshly written.
   */
  async function seedJob(
    status: "pending" | "running",
    attempt: number,
    entryStatus: "received" | "analyzing" | "enriched" = "received",
    jobAge = "0 seconds",
  ): Promise<string> {
    const entryId = randomUUID();
    entryIds.push(entryId);
    await sql`
      insert into public.entries (id, user_id, status, transcript, themes, created_at, updated_at)
      values (${entryId}, ${fx.userId}, ${entryStatus}::public.entry_status, 'seeded', ${sql.array<string[]>([])}, now(), now())
    `;
    await sql`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, created_at, updated_at)
      values (${entryId}, ${fx.userId}, 'received', ${status}, ${attempt}, now(), now() - ${jobAge}::interval)
    `;
    return entryId;
  }

  async function enqueue(entryId: string, generation?: number): Promise<number> {
    const payload = { entry_id: entryId, user_id: fx.userId, ...(generation === undefined ? {} : { generation }) };
    const rows = await sql<{ msg_id: string }[]>`
      select pgmq.send('entry_pipeline', ${JSON.stringify(payload)}::text::jsonb)::text as msg_id
    `;
    return Number(rows[0]!.msg_id);
  }

  async function queuedMessageIds(entryId: string): Promise<number[]> {
    const rows = await sql<{ msg_id: string }[]>`
      select msg_id::text from pgmq.q_entry_pipeline
       where public.pgmq_payload(message)->>'entry_id' = ${entryId}
    `;
    return rows.map((row) => Number(row.msg_id));
  }

  beforeEach(async () => {
    fx = await seedUser();
    entryIds.length = 0;
  });

  afterEach(async () => {
    for (const entryId of entryIds) {
      await sql`delete from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${entryId}`;
    }
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("requeues a pending job when reinstatement wins the gate-to-park race", async () => {
    const entryId = await seedJob("pending", 0);
    const original = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, 0);

    const [job] = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    const queued = await queuedMessageIds(entryId);
    expect(job).toEqual({ status: "pending", attempt: 0 });
    expect(queued).toHaveLength(1);
    expect(queued[0]).not.toBe(original);
  });

 it("releases the attempt claimed by this delivery after a visibility-timeout redelivery", async () => {
    const entryId = await seedJob("running", 1, "analyzing");
    const original = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, 0);

    const [job] = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    const queued = await queuedMessageIds(entryId);
    expect(job).toEqual({ status: "pending", attempt: 2 });
    expect(queued).toHaveLength(1);
    expect(queued[0]).not.toBe(original);
    const [entry] = await sql<{ status: string }[]>`
      select status from public.entries where id = ${entryId}
    `;
    expect(entry).toEqual({ status: "received" });
  });

  it("does not enqueue another copy when a legacy duplicate is already queued", async () => {
    const entryId = await seedJob("pending", 0);
    await enqueue(entryId, 0);
    const duplicate = await enqueue(entryId);

    const idsBefore = await queuedMessageIds(entryId);
    const original = idsBefore.find((id) => id !== duplicate)!;
    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, 0);

    expect(await queuedMessageIds(entryId)).toEqual([duplicate]);
  });

  it("does not release a running job for a legacy message without a generation", async () => {
    const entryId = await seedJob("running", 9);
    const original = await enqueue(entryId);

    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, null);

    const [job] = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    expect(job).toEqual({ status: "running", attempt: 9 });
    expect(await queuedMessageIds(entryId)).toEqual([]);
  });

  it("does not release a newer running generation for a stale delivery", async () => {
    const entryId = await seedJob("running", 2);
    const original = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, 0);

    const [job] = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    expect(job).toEqual({ status: "running", attempt: 2 });
    expect(await queuedMessageIds(entryId)).toEqual([]);
  });

  it("leaves an already-enriched entry's job to the run that owns its completion", async () => {
    // processEntry writes 'enriched' and only then calls completeJob. Releasing the running
    // job inside that window used to break both halves: completeJob no longer matched
    // 'running' (no trial charge, no push, no post-enrichment enqueue), and the job was left
    // 'pending' behind an entry reinstate_account_processing never re-enqueues -- its
    // entry_pipeline replay selects entries at 'received' only.
    const entryId = await seedJob("running", 1, "enriched");
    const original = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, 0);

    const [job] = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    const [entry] = await sql<{ status: string }[]>`
      select status from public.entries where id = ${entryId}
    `;
    expect(job).toEqual({ status: "running", attempt: 1 });
    expect(entry).toEqual({ status: "enriched" });
    // The delivery itself is retired: leaving it leased would only redeliver until the
    // ceiling fails a finished entry.
    expect(await queuedMessageIds(entryId)).toEqual([]);
  });

  it("leaves an abandoned completion for the sweep rather than finishing it here", async () => {
    // The other side of the window above. If the instance that wrote 'enriched' died before
    // completeJob, the pair (entries 'enriched', pipeline_jobs 'running') is left behind --
    // and reconcile_abandoned_pipeline_jobs skips entries at 'enriched' on purpose, because
    // its recovery is a reset and a requeue.
    //
    // This branch used to make the transition itself, guarded on a heartbeat. It must not.
    // drainStrandedCompletions (GOO-685) is the finisher for that pair, and it does more than
    // flip 'running' -> 'done': on winning it replays chargeTrialOnce, sendEntryPush and
    // endLiveActivities, which db.ts cannot reach. Both halves of the sweep require
    // j.status = 'running', so a job finished here was out of its reach for good.
    const entryId = await seedJob("running", 1, "enriched", "20 minutes");
    const original = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, 0);

    const [job] = await sql<{ status: string; stage: string; attempt: number }[]>`
      select status, stage, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    const [entry] = await sql<{ status: string }[]>`
      select status from public.entries where id = ${entryId}
    `;
    // Untouched on both rows -- no completion, no release, no entry dragged backwards.
    expect(job).toEqual({ status: "running", stage: "received", attempt: 1 });
    expect(entry).toEqual({ status: "enriched" });
    // The delivery is still retired: leaving it leased only redelivers into the read ceiling.
    expect(await queuedMessageIds(entryId)).toEqual([]);
  });

  it("does not release a newer claim when a stale post-claim withdrawal result arrives", async () => {
    const entryId = await seedJob("running", 2);
    const original = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", original, entryId, fx.userId, 1, true);

    const [job] = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    expect(job).toEqual({ status: "running", attempt: 2 });
  });
});
