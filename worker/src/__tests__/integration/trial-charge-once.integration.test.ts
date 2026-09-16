import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { chargeTrialOnce, completeJob, sql } from "../../db.ts";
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

describeDb("completeJob", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  it("wins once and then reports the job already complete", async () => {
    const id = await seedEntry();

    await expect(completeJob(id)).resolves.toBe(true);
    await expect(completeJob(id)).resolves.toBe(false);

    const rows = await sql<{ status: string; stage: string }[]>`
      select status, stage from public.pipeline_jobs where entry_id = ${id}
    `;
    expect(rows[0]).toEqual({ status: "done", stage: "enriched" });
  });

  it("has exactly one winner among concurrent completions", async () => {
    const id = await seedEntry();

    const results = await Promise.all([completeJob(id), completeJob(id)]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("reports no completion when there is no job row", async () => {
    await expect(completeJob(randomUUID())).resolves.toBe(false);
  });
});
