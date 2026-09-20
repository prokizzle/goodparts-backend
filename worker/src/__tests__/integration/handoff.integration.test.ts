import { afterAll, beforeAll, expect, it } from "vitest";
import { handOffMessage, sql } from "../../db.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * handOffMessage against a real pgmq (GOO-659).
 *
 * The handoff's whole job is to retire one leased message and enqueue its replacement
 * without ever producing zero or two. A mocked client can assert both statements were
 * issued; it cannot assert what `pgmq.archive` RETURNS, and that return is the only thing
 * standing between a redelivery and a duplicate run.
 *
 * The duplicate is the sharp case. A visibility-timeout redelivery can put two workers on
 * the same msgId, and atomicity alone does not help — the two transactions are perfectly
 * consistent with each other. The first archives and sends; the second finds the message
 * already gone, and if it sends anyway the entry runs every stage twice and bills the LLM
 * twice. Only the archive result distinguishes "I retired this" from "someone already did".
 */

let fx: Fixture;
const QUEUE = "entry_pipeline";
/**
 * Every entry id this file enqueues under, so the queue can be left exactly as it was
 * found. Not optional hygiene: submit_entry_test asserts a GLOBAL count of one message on
 * q_entry_pipeline, so a row left behind here fails a pgTAP suite in a different language
 * with an error that points nowhere near this file. (It did.)
 */
const created: string[] = [];

async function queuedFor(entryId: string): Promise<number> {
  const rows = await sql<{ n: number }[]>`
    select count(*)::int as n from pgmq.q_entry_pipeline
     where message->>'entry_id' = ${entryId}
  `;
  return rows[0]?.n ?? 0;
}

describeDb("handOffMessage", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });

  afterAll(async () => {
    await sql`
      delete from pgmq.q_entry_pipeline
       where public.pgmq_payload(message)->>'entry_id' = any(${created})
    `;
    await teardown(fx);
  });

  it("retires the leased message and enqueues exactly one replacement", async () => {
    const entryId = crypto.randomUUID();
    created.push(entryId);
    const sent = await sql<{ msg_id: number }[]>`
      select pgmq.send(${QUEUE}, ${JSON.stringify({ entry_id: entryId, user_id: fx.userId })}::text::jsonb) as msg_id
    `;
    // bigint arrives as a string over the wire; compare as numbers below.
    const msgId = Number(sent[0]!.msg_id);

    const handed = await handOffMessage(QUEUE, msgId, {
      entry_id: entryId,
      user_id: fx.userId,
    });

    expect(handed).toBe(true);
    // One message, and NOT the original: the replacement starts at readCt 0, which is what
    // keeps it out of the poison guard's reach.
    expect(await queuedFor(entryId)).toBe(1);
    const remaining = await sql<{ msg_id: number }[]>`
      select msg_id from pgmq.q_entry_pipeline where message->>'entry_id' = ${entryId}
    `;
    expect(Number(remaining[0]!.msg_id)).toBeGreaterThan(msgId);
  });

  it("does not send a second replacement when the message was already retired", async () => {
    const entryId = crypto.randomUUID();
    created.push(entryId);
    const sent = await sql<{ msg_id: number }[]>`
      select pgmq.send(${QUEUE}, ${JSON.stringify({ entry_id: entryId, user_id: fx.userId })}::text::jsonb) as msg_id
    `;
    const msgId = Number(sent[0]!.msg_id);

    const first = await handOffMessage(QUEUE, msgId, { entry_id: entryId, user_id: fx.userId });
    // The second worker's view of the same redelivered msgId.
    const second = await handOffMessage(QUEUE, msgId, { entry_id: entryId, user_id: fx.userId });

    expect(first).toBe(true);
    expect(second).toBe(false);
    // Still one. Sending unconditionally here is what would run every stage twice.
    expect(await queuedFor(entryId)).toBe(1);
  });

  it("enqueues nothing when the message never existed", async () => {
    const entryId = crypto.randomUUID();
    created.push(entryId);

    const handed = await handOffMessage(QUEUE, 2_147_483_600, {
      entry_id: entryId,
      user_id: fx.userId,
    });

    expect(handed).toBe(false);
    expect(await queuedFor(entryId)).toBe(0);
  });
});
