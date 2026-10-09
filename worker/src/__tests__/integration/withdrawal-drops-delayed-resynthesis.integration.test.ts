import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { confirmEnforcedCollectionWithdrawals } from "../../withdrawalGate.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1040: a resynthesis re-send waits in q_resynthesis with a pgmq delay of up to an hour
 * (stepRetryDelaySeconds). The drain drops every resynthesis for a withdrawn account, but it
 * cannot see a delayed copy until its delay ends, so the confirming pass held the withdrawal
 * unconfirmed for that hour. A copy no delivery has read (read_ct 0) is no work in flight: the
 * confirming pass drops it under the account lock. A leased one is a run in progress and still
 * holds the episode, as before.
 */
describeDb("collection withdrawal confirmation and delayed resynthesis copies (real database)", () => {
  let user: Fixture;

  async function effectiveAt(): Promise<Date | null> {
    const [row] = await sql<{ effective_at: Date | null }[]>`
      select effective_at from public.processing_withdrawals
       where user_id = ${user.userId} and app = 'goodparts' and reinstated_at is null
    `;
    return row?.effective_at ?? null;
  }

  async function queued(): Promise<number> {
    const rows = await sql`
      select 1 from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${user.userId}
    `;
    return rows.length;
  }

  async function sendDelayed(): Promise<void> {
    const payload = { user_id: user.userId, part_ids: [], person_ids: [], step_retries: 4 };
    await sql`select pgmq.send('resynthesis', ${sql.json(payload)}::jsonb, 3600)`;
  }

  beforeEach(async () => {
    user = await seedUser();
    await sql`
      insert into public.processing_withdrawals (user_id, app, scope, requested_by)
      values (${user.userId}, 'goodparts', 'collection', 'account_holder')
    `;
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${user.userId}`;
    await sql`delete from public.processing_withdrawals where user_id = ${user.userId}`;
    await teardown(user);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("drops a delayed copy no delivery has read and confirms the episode on this pass", async () => {
    await sendDelayed();

    await confirmEnforcedCollectionWithdrawals();

    expect(await queued()).toBe(0);
    expect(await effectiveAt()).not.toBeNull();
  });

  it("keeps a leased copy, a run in progress, and leaves the episode unconfirmed", async () => {
    await sql`select pgmq.send('resynthesis', ${sql.json({ user_id: user.userId, part_ids: [], person_ids: [] })}::jsonb)`;
    await sql`update pgmq.q_resynthesis set read_ct = 1, vt = now() + interval '15 minutes'
               where public.pgmq_payload(message)->>'user_id' = ${user.userId}`;

    await confirmEnforcedCollectionWithdrawals();

    expect(await queued()).toBe(1);
    expect(await effectiveAt()).toBeNull();
  });
});
