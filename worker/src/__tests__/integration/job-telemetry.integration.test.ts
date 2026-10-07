import { afterAll, expect, it } from "vitest";
import { readJobs, retireMessage, sql } from "../../db.ts";
import { queueLength, timeJob } from "../../job-telemetry.ts";
import { describeDb } from "./harness.ts";

/**
 * Job telemetry's SQL against a real pgmq and the worker_job_runs migration (GOO-971).
 *
 * The unit tests use a fake port, so they cannot show that pgmq.read hands back enqueued_at,
 * that pgmq.metrics answers for a configured queue, that the queue lookup tells a retired message
 * from one still queued, or that the row satisfies the table's checks.
 */

const QUEUE = "entry_pipeline";
const created: string[] = [];
const msgIds: number[] = [];

async function send(): Promise<number> {
  const entryId = crypto.randomUUID();
  created.push(entryId);
  const rows = await sql<{ msg_id: number }[]>`
    select pgmq.send(${QUEUE}, ${JSON.stringify({ entry_id: entryId, user_id: crypto.randomUUID() })}::text::jsonb) as msg_id
  `;
  const msgId = Number(rows[0]!.msg_id);
  msgIds.push(msgId);
  return msgId;
}

async function runRows(msgId: number) {
  return sql<{ outcome: string; read_ct: number; enqueued_at: Date | null; queue_length: number | null; ms: number }[]>`
    select outcome, read_ct, enqueued_at, queue_length,
           extract(epoch from finished_at - started_at)::float8 * 1000 as ms
      from public.worker_job_runs
     where queue = ${QUEUE} and msg_id = ${msgId}
  `;
}

describeDb("job telemetry", () => {
  afterAll(async () => {
    await sql`
      delete from pgmq.q_entry_pipeline
       where public.pgmq_payload(message)->>'entry_id' = any(${created})
    `;
    await sql`delete from public.worker_job_runs where queue = ${QUEUE} and msg_id = any(${msgIds})`;
  });

  it("reads each message's enqueue time with its lease", async () => {
    const before = Date.now();
    const msgId = await send();
    const leased = (await readJobs(QUEUE, 50)).find((m) => m.msgId === msgId);
    expect(leased?.enqueuedAt).toBeInstanceOf(Date);
    expect(Math.abs(leased!.enqueuedAt!.getTime() - before)).toBeLessThan(60_000);
  });

  it("reads the queue's length, leased messages included", async () => {
    await send();
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from pgmq.q_entry_pipeline`;
    expect(await queueLength(QUEUE)).toBe(n);
  });

  it("returns null for a queue the worker does not consume, without querying", async () => {
    expect(await queueLength("pgmq_meta")).toBeNull();
  });

  it("records a message the run retired", async () => {
    const msgId = await send();
    const lease = (await readJobs(QUEUE, 50)).find((m) => m.msgId === msgId)!;

    await timeJob(QUEUE, lease, 3, () => retireMessage(QUEUE, msgId));

    const rows = await runRows(msgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "retired", read_ct: 1, queue_length: 3 });
    expect(rows[0]!.enqueued_at).toBeInstanceOf(Date);
    expect(rows[0]!.ms).toBeGreaterThanOrEqual(0);
  });

  it("records a message the run left for redelivery", async () => {
    const msgId = await send();
    const lease = (await readJobs(QUEUE, 50)).find((m) => m.msgId === msgId)!;

    await timeJob(QUEUE, lease, null, async () => {});

    const rows = await runRows(msgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "left", queue_length: null });
  });

  it("feeds the hourly summary", async () => {
    const [row] = await sql<{ jobs: number }[]>`
      select coalesce(sum(jobs), 0)::int as jobs from public.worker_job_stats
       where queue = ${QUEUE} and hour >= date_trunc('hour', now() - interval '1 hour')
    `;
    expect(row!.jobs).toBeGreaterThanOrEqual(2);
  });
});
