import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { config } from "../../config.ts";
import { sql } from "../../db.ts";
import {
  oweResynthesis,
  parkResynthesis,
  RESYNTHESIS_OWED_MAX_IDS,
  releaseOwedResynthesis,
} from "../../resynthesisOwed.ts";
import { confirmEnforcedCollectionWithdrawals } from "../../withdrawalGate.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1048: a resynthesis dropped under a collection withdrawal is owed to the account, in the
 * transaction that drops it, and re-sent once the withdrawal is lifted. Both drops are covered: the
 * drain's (parkResynthesis) and the confirming pass's delete of an unread delayed copy.
 */
describeDb("resyntheses owed under a collection withdrawal (real database)", () => {
  let user: Fixture;
  const P1 = randomUUID();
  const P2 = randomUUID();
  const Q1 = randomUUID();

  async function owed(): Promise<{ part_ids: string[]; person_ids: string[] } | null> {
    const [row] = await sql<{ part_ids: string[]; person_ids: string[] }[]>`
      select part_ids::text[] as part_ids, person_ids::text[] as person_ids
        from public.resynthesis_owed where user_id = ${user.userId}
    `;
    return row ?? null;
  }

  async function queuedPayloads(): Promise<{ part_ids?: string[]; person_ids?: string[] }[]> {
    const rows = await sql<{ message: { part_ids?: string[]; person_ids?: string[] } }[]>`
      select public.pgmq_payload(message) as message
        from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${user.userId}
    `;
    return rows.map((r) => r.message);
  }

  async function withdraw(): Promise<void> {
    await sql`
      insert into public.processing_withdrawals (user_id, app, scope, requested_by)
      values (${user.userId}, 'goodparts', 'collection', 'account_holder')
    `;
  }

  async function reinstate(): Promise<void> {
    await sql`update public.processing_withdrawals set reinstated_at = now()
               where user_id = ${user.userId} and reinstated_at is null`;
  }

  beforeEach(async () => {
    user = await seedUser();
    await withdraw();
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${user.userId}`;
    await sql`delete from public.processing_withdrawals where user_id = ${user.userId}`;
    await teardown(user);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("the drain's drop retires the message and owes its ids in one go", async () => {
    await sql`select pgmq.send(${config.queues.resynthesis},
                ${sql.json({ user_id: user.userId, part_ids: [P1], person_ids: [Q1] })}::jsonb)`;
    const [msg] = await sql<{ msg_id: string }[]>`
      select msg_id from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${user.userId}
    `;

    expect(await parkResynthesis(Number(msg!.msg_id), user.userId, [P1], [Q1])).toBe("parked");
    expect(await queuedPayloads()).toEqual([]);
    expect(await owed()).toEqual({ part_ids: [P1], person_ids: [Q1] });

    // The same message again is gone: nothing more is owed for it.
    expect(await parkResynthesis(Number(msg!.msg_id), user.userId, [P2], [])).toBe("gone");
    expect(await owed()).toEqual({ part_ids: [P1], person_ids: [Q1] });
  });

  it("merges later drops into the account's row, each id once", async () => {
    await oweResynthesis(sql, user.userId, [P1], [Q1]);
    await oweResynthesis(sql, user.userId, [P2, P1], [Q1]);
    const row = await owed();
    expect([...row!.part_ids].sort()).toEqual([P1, P2].sort());
    expect(row!.person_ids).toEqual([Q1]);
  });

  it("holds at most the cap of ids, and says when it is at it", async () => {
    const many = Array.from({ length: RESYNTHESIS_OWED_MAX_IDS + 50 }, () => randomUUID());
    expect(await oweResynthesis(sql, user.userId, many, [])).toBe(true);
    expect((await owed())!.part_ids).toHaveLength(RESYNTHESIS_OWED_MAX_IDS);
    expect(await oweResynthesis(sql, randomUUID(), [], []).catch(() => "fk")).toBe("fk");
  });

  it("the confirming pass owes the ids of a delayed copy it drops", async () => {
    const payload = { user_id: user.userId, part_ids: [P1, "not-a-uuid"], person_ids: [Q1], step_retries: 4 };
    await sql`select pgmq.send('resynthesis', ${sql.json(payload)}::jsonb, 3600)`;

    await confirmEnforcedCollectionWithdrawals();

    expect(await queuedPayloads()).toEqual([]);
    expect(await owed()).toEqual({ part_ids: [P1], person_ids: [Q1] });
  });

  it("re-sends nothing while the withdrawal stands, then one run with every id once it is lifted", async () => {
    await oweResynthesis(sql, user.userId, [P1, P2], [Q1]);

    await releaseOwedResynthesis(1000);
    expect(await queuedPayloads()).toEqual([]);
    expect(await owed()).not.toBeNull();

    await reinstate();
    await releaseOwedResynthesis(1000);
    const sent = await queuedPayloads();
    expect(sent).toHaveLength(1);
    expect([...(sent[0]!.part_ids ?? [])].sort()).toEqual([P1, P2].sort());
    expect(sent[0]!.person_ids).toEqual([Q1]);
    expect(await owed()).toBeNull();
  });

  it("goes with the account", async () => {
    await oweResynthesis(sql, user.userId, [P1], []);
    await teardown(user);
    const [row] = await sql`select 1 from public.resynthesis_owed where user_id = ${user.userId}`;
    expect(row).toBeUndefined();
    user = await seedUser();
  });
});
