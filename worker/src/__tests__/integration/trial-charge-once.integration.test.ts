import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { chargeTrialOnce, claimJob, completeJob, sql, updateEntryForGeneration, userExistsForWrite } from "../../db.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * chargeTrialOnce and completeJob against a real database.
 *
 * Both are single-statement guarded transitions, and the guard IS the fix (GOO-551). A unit
 * test with a mocked `sql` can assert the function was called; it cannot assert that the
 * predicate holds under a second, concurrent caller — which is the only case that matters,
 * because a lost guard here charges a user one of five free entries with no refund path.
 *
 * The concurrent pair is the load-bearing case. Under READ COMMITTED the second statement
 * blocks on the row lock the first took, then re-evaluates its own predicate against the
 * committed row rather than its original snapshot. That is what makes `where
 * trial_counted_at is null` sufficient without an advisory lock or a serializable
 * transaction, and it is not something inspection can settle.
 */

let fx: Fixture;

async function seedEntry(): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into public.entries (id, user_id, status, transcript, themes, created_at, updated_at)
    values (${id}, ${fx.userId}, 'received'::public.entry_status, 'seeded', ${sql.array<string[]>([])}, now(), now())
  `;
  await sql`
    insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, created_at, updated_at)
    values (${id}, ${fx.userId}, 'received', 'running', 0, now(), now())
  `;
  return id;
}

async function trialUsed(): Promise<number> {
  const rows = await sql<{ trial_entries_used: number }[]>`
    select trial_entries_used from public.profiles where user_id = ${fx.userId}
  `;
  return rows[0]?.trial_entries_used ?? -1;
}

describeDb("chargeTrialOnce", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });
  afterEach(async () => {
    await sql`update public.profiles set trial_entries_used = 0 where user_id = ${fx.userId}`;
  });

  it("charges once and stamps the entry", async () => {
    const id = await seedEntry();

    await expect(chargeTrialOnce(id)).resolves.toBe(true);

    expect(await trialUsed()).toBe(1);
    const rows = await sql<{ trial_counted_at: Date | null }[]>`
      select trial_counted_at from public.entries where id = ${id}
    `;
    expect(rows[0]?.trial_counted_at).toBeInstanceOf(Date);
  });

  it("does not charge the same entry twice, sequentially", async () => {
    // The reanalyze_entry path: the job is reset to pending and re-enqueued, so the whole
    // pipeline legitimately runs again. The entry must not be charged again.
    const id = await seedEntry();

    await expect(chargeTrialOnce(id)).resolves.toBe(true);
    await expect(chargeTrialOnce(id)).resolves.toBe(false);

    expect(await trialUsed()).toBe(1);
  });

  it("does not charge the same entry twice, concurrently", async () => {
    const id = await seedEntry();

    const results = await Promise.all([chargeTrialOnce(id), chargeTrialOnce(id)]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await trialUsed()).toBe(1);
  });

  it("charges each entry separately", async () => {
    const [a, b] = [await seedEntry(), await seedEntry()];

    await expect(chargeTrialOnce(a)).resolves.toBe(true);
    await expect(chargeTrialOnce(b)).resolves.toBe(true);

    expect(await trialUsed()).toBe(2);
  });

  it("reports no charge for an entry that does not exist", async () => {
    await expect(chargeTrialOnce(randomUUID())).resolves.toBe(false);
    expect(await trialUsed()).toBe(0);
  });

  it("charges the entry's current owner, not a caller-supplied id", async () => {
    // claim_anonymous_data re-owns entries without rewriting the queued pgmq payloads, so
    // a message can still carry the pre-merge uid. Reading the owner from the row is what
    // keeps the charge landing on the account that now holds the entry.
    const other = await seedUser();
    const id = await seedEntry();
    await sql`update public.entries set user_id = ${other.userId} where id = ${id}`;

    await expect(chargeTrialOnce(id)).resolves.toBe(true);

    expect(await trialUsed()).toBe(0);
    const rows = await sql<{ trial_entries_used: number }[]>`
      select trial_entries_used from public.profiles where user_id = ${other.userId}
    `;
    expect(rows[0]?.trial_entries_used).toBe(1);
    await teardown(other);
  });
});

describeDb("claimJob generation guard", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  it("claims at the generation the message names, and advances it", async () => {
    const id = await seedEntry(); // attempt 0

    await expect(claimJob(id, 0)).resolves.toEqual({ attempt: 1, ownerId: fx.userId });
  });

  it("refuses a superseded generation and leaves the row alone", async () => {
    // The shape this exists for: a reanalysis (or the abandonment sweep) reset the job and
    // advanced it to 2 while an older message for generation 0 was still queued. Claiming
    // it would run the whole stage list a second time and bill the LLM for output every
    // guarded write would then reject anyway.
    const id = await seedEntry();
    await sql`update public.pipeline_jobs set attempt = 2 where entry_id = ${id}`;

    await expect(claimJob(id, 0)).resolves.toBeNull();

    const rows = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${id}
    `;
    // Untouched: a refused claim must not consume a generation of its own, or the live
    // run's number would move out from under it.
    expect(rows[0]).toEqual({ status: "running", attempt: 2 });
  });

  it("still claims when the message carries no generation", async () => {
    // Messages queued before 20260920000015 have no generation field. Null means "do not
    // check" -- reading it as generation zero would archive every one of them whose job
    // had since been claimed, which is most of a live backlog.
    const id = await seedEntry();
    await sql`update public.pipeline_jobs set attempt = 7 where entry_id = ${id}`;

    await expect(claimJob(id, null)).resolves.toEqual({ attempt: 8, ownerId: fx.userId });
  });

  it("refuses a terminal job even at a matching generation", async () => {
    const id = await seedEntry();
    await sql`update public.pipeline_jobs set status = 'done' where entry_id = ${id}`;

    await expect(claimJob(id, 0)).resolves.toBeNull();
  });
});

describeDb("updateEntryForGeneration", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  it("writes while the run still owns the generation", async () => {
    const id = await seedEntry(); // job at attempt 0

    await expect(updateEntryForGeneration(id, { status: "analyzing" }, 0)).resolves.toBe(true);

    const rows = await sql<{ status: string }[]>`
      select status::text from public.entries where id = ${id}
    `;
    expect(rows[0]?.status).toBe("analyzing");
  });

  it("refuses the write once the generation has moved on, leaving the entry untouched", async () => {
    // The bug this closes: the job writes were guarded and the ENTRY writes beside them
    // were not, so a superseded run wrote its stage status over the live run's and could
    // present an entry as 'enriched' while the job that owns it was still pending.
    const id = await seedEntry();
    await sql`update public.pipeline_jobs set attempt = 3 where entry_id = ${id}`;

    await expect(updateEntryForGeneration(id, { status: "enriched" }, 0)).resolves.toBe(false);

    const rows = await sql<{ status: string }[]>`
      select status::text from public.entries where id = ${id}
    `;
    expect(rows[0]?.status).toBe("received");
  });

  it("refuses the write when there is no job row at all", async () => {
    // Nothing owns the generation, and an entry with no job has nothing left to drive it
    // either -- so the run must stop rather than keep writing to it.
    const id = await seedEntry();
    await sql`delete from public.pipeline_jobs where entry_id = ${id}`;

    await expect(updateEntryForGeneration(id, { status: "enriched" }, 0)).resolves.toBe(false);
  });
});

describeDb("userExistsForWrite", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  it("answers truthfully for a live account", async () => {
    await expect(userExistsForWrite(fx.userId)).resolves.toBe(true);
  });

  it("answers false for an account that is gone", async () => {
    await expect(userExistsForWrite(randomUUID())).resolves.toBe(false);
  });

  it("waits for an in-flight claim on the same account rather than reading past it", async () => {
    // The bug: a bare read cannot see a claim_anonymous_data transaction that has not
    // committed, so it returns true and the caller spends an LLM call producing work for an
    // account in the act of disappearing. Holding the same advisory lock in another
    // transaction proves this call serializes against it instead of racing.
    const other = await seedUser();
    let released = false;
    // The holder has to be PROVEN to hold the lock before the call under test starts.
    // Without this the two race for it, and the call can simply win -- which is a green
    // test that asserts nothing.
    let acquired!: () => void;
    const lockHeld = new Promise<void>((r) => {
      acquired = r;
    });

    const holder = sql.begin(async (tx) => {
      await tx`select public.lock_account_for_write(${other.userId}::uuid)`;
      acquired();
      await new Promise((r) => setTimeout(r, 150));
      released = true;
    });

    await lockHeld;
    const answer = await userExistsForWrite(other.userId);

    // If the lock were not taken, this would have resolved while the holder still slept.
    expect(released).toBe(true);
    expect(answer).toBe(true);
    await holder;
    await teardown(other);
  });
});

describeDb("completeJob", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  it("wins once and then reports the job already complete", async () => {
    const id = await seedEntry();

    // 0 is the generation seedEntry wrote; completeJob only applies to the run that
    // claimed it, so a stale worker cannot complete a job reanalysis has moved on (GOO-659).
    await expect(completeJob(id, 0)).resolves.toBe(true);
    await expect(completeJob(id, 0)).resolves.toBe(false);

    const rows = await sql<{ status: string; stage: string }[]>`
      select status, stage from public.pipeline_jobs where entry_id = ${id}
    `;
    expect(rows[0]).toEqual({ status: "done", stage: "enriched" });
  });

  it("has exactly one winner among concurrent completions", async () => {
    const id = await seedEntry();

    const results = await Promise.all([completeJob(id, 0), completeJob(id, 0)]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("reports no completion when there is no job row", async () => {
    await expect(completeJob(randomUUID(), 0)).resolves.toBe(false);
  });

  it("does not complete a generation that has already been failed", async () => {
    // The poison guard in worker.ts can fail the very generation a run is still executing.
    // That run then reaches completeJob with the entry ALREADY showing the user a failure.
    // The old `status <> 'done'` guard let it flip failed -> done and return true, so the
    // caller went on to charge the trial, enqueue post-enrichment and push "your entry is
    // ready" over a row that still said failed. Completion transitions out of 'running'
    // only, so the first terminal write wins and the two cannot contradict each other.
    const id = await seedEntry();
    await sql`update public.pipeline_jobs set status = 'failed' where entry_id = ${id}`;

    await expect(completeJob(id, 0)).resolves.toBe(false);

    const rows = await sql<{ status: string }[]>`
      select status from public.pipeline_jobs where entry_id = ${id}
    `;
    expect(rows[0]!.status).toBe("failed");
  });

  it("does not complete a job whose generation has moved on", async () => {
    // reanalyze_entry leaves attempt monotonic, so a retry claims a strictly greater
    // number. A worker still finishing under the old one must not mark the new run done —
    // claimJob would then skip the message the RPC just enqueued.
    const id = await seedEntry();
    await sql`update public.pipeline_jobs set attempt = 1 where entry_id = ${id}`;

    await expect(completeJob(id, 0)).resolves.toBe(false);

    const rows = await sql<{ status: string }[]>`
      select status from public.pipeline_jobs where entry_id = ${id}
    `;
    expect(rows[0]!.status).toBe("running");
  });
});
