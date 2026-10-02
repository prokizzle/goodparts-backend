import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { collectionGate, confirmEnforcedCollectionWithdrawals } from "../../withdrawalGate.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * Withdrawals are per app (GOO-836), against the real schema.
 *
 * This worker drains GoodParts' queues only. A BecomingOne withdrawal must neither stop a
 * GoodParts take nor be confirmed by the GoodParts pass: nothing here measured BecomingOne's
 * enforcement, so stamping its effective_at would put false evidence in the column an auditor
 * reads. The unit suite holds the query text (withdrawal-reads-are-goodparts.test.ts); this
 * holds the answers the database gives.
 */
describeDb("withdrawals by app (real database)", () => {
  let user: Fixture;

  async function withdraw(app: string): Promise<void> {
    await sql`
      insert into public.processing_withdrawals (user_id, app, scope, requested_by)
      values (${user.userId}, ${app}, 'collection', 'account_holder')
    `;
  }

  async function effectiveAt(app: string): Promise<Date | null> {
    const [row] = await sql<{ effective_at: Date | null }[]>`
      select effective_at from public.processing_withdrawals
       where user_id = ${user.userId} and app = ${app} and reinstated_at is null
    `;
    return row?.effective_at ?? null;
  }

  beforeEach(async () => {
    user = await seedUser();
  });

  afterEach(async () => {
    await sql`delete from public.processing_withdrawals where user_id = ${user.userId}`;
    await teardown(user);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("does not stop a GoodParts take for a BecomingOne withdrawal", async () => {
    await withdraw("becomingone");

    expect(await collectionGate(user.userId)).toBe("proceed");
  });

  it("stops a GoodParts take for a GoodParts withdrawal", async () => {
    await withdraw("goodparts");

    expect(await collectionGate(user.userId)).toBe("stop");
  });

  it("confirms the GoodParts episode and leaves the BecomingOne one unstamped", async () => {
    await withdraw("becomingone");
    await withdraw("goodparts");

    await confirmEnforcedCollectionWithdrawals();

    // Nothing is queued or in flight for this account, so the GoodParts episode is ready.
    expect(await effectiveAt("goodparts")).not.toBeNull();
    expect(await effectiveAt("becomingone")).toBeNull();
  });
});
