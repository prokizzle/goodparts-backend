import { afterAll, expect, it } from "vitest";
import { renewLeases, sql } from "../../db.ts";
import { describeDb } from "./harness.ts";

/**
 * renewLeases against a real pgmq (GOO-751).
 *
 * The lease keeper's unit tests use a fake renewal, so they cannot show that the SQL
 * actually moves a leased message's visibility timeout, or that an id that has already
 * gone is skipped rather than failing the whole renewal.
 */

const QUEUE = "entry_pipeline";
const created: string[] = [];

async function send(): Promise<number> {
  const entryId = crypto.randomUUID();
  created.push(entryId);
  const rows = await sql<{ msg_id: number }[]>`
    select pgmq.send(${QUEUE}, ${JSON.stringify({ entry_id: entryId, user_id: crypto.randomUUID() })}::text::jsonb) as msg_id
  `;
  return Number(rows[0]!.msg_id);
}

/** Lease the message as pgmq.read would, returning the read_ct that lease carries. */
async function lease(msgId: number, vtSec: number): Promise<number> {
  const rows = await sql<{ read_ct: number }[]>`
    update pgmq.q_entry_pipeline
       set vt = clock_timestamp() + make_interval(secs => ${vtSec}), read_ct = read_ct + 1
     where msg_id = ${msgId}
    returning read_ct
  `;
  return Number(rows[0]!.read_ct);
}

async function secondsLeased(msgId: number): Promise<number> {
  const rows = await sql<{ s: number }[]>`
    select extract(epoch from (vt - clock_timestamp()))::float8 as s
      from pgmq.q_entry_pipeline where msg_id = ${msgId}
  `;
  return Number(rows[0]!.s);
}

describeDb("renewLeases", () => {
  afterAll(async () => {
    await sql`
      delete from pgmq.q_entry_pipeline
       where public.pgmq_payload(message)->>'entry_id' = any(${created})
    `;
  });

  it("pushes each message's lease out by the requested seconds", async () => {
    const a = await send();
    const b = await send();
    const leases = [
      { msgId: a, readCt: await lease(a, 5) },
      { msgId: b, readCt: await lease(b, 5) },
    ];
    expect(await secondsLeased(a)).toBeLessThan(10);

    await renewLeases(QUEUE, leases, 900);

    expect(await secondsLeased(a)).toBeGreaterThan(890);
    expect(await secondsLeased(b)).toBeGreaterThan(890);
  });

  it("skips an id that is already gone instead of failing the renewal", async () => {
    const live = await send();
    const gone = await send();
    const liveCt = await lease(live, 5);
    const goneCt = await lease(gone, 5);
    await sql`select pgmq.archive(${QUEUE}, ${gone}::bigint)`;

    await expect(
      renewLeases(QUEUE, [{ msgId: gone, readCt: goneCt }, { msgId: live, readCt: liveCt }], 900),
    ).resolves.toBeUndefined();
    expect(await secondsLeased(live)).toBeGreaterThan(890);
  });

  it("does not extend a lease another read has taken since", async () => {
    // The keeper's own lease expired (a long database outage, say) and a second worker read the
    // message. The first worker's late renewal must not extend the second worker's lease.
    const msgId = await send();
    const mine = await lease(msgId, 5);
    const theirs = await lease(msgId, 30);
    expect(theirs).toBe(mine + 1);

    await renewLeases(QUEUE, [{ msgId, readCt: mine }], 900);

    expect(await secondsLeased(msgId)).toBeLessThan(31);
  });

  it("refuses a queue it does not know, rather than building a table name from it", async () => {
    await expect(renewLeases("entry_pipeline; drop table x", [{ msgId: 1, readCt: 1 }], 900)).rejects.toThrow(
      /unknown queue/,
    );
  });
});
