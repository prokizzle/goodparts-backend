import { config } from "./config.ts";
import { sql } from "./db.ts";

/**
 * Per-message job telemetry (GOO-971, GOO-948 part a): how long a message waited in its queue,
 * how long the worker spent on it, what became of it, and how deep the queue was when its batch
 * was read. public.worker_job_runs holds one row per run; public.worker_job_stats summarises them
 * per queue and hour, so scaling triggers ("p95 queue wait over two minutes for a day") read off
 * data instead of one user's anecdote.
 *
 * The row names no account and no entry, only the pgmq message id, so no deletion, claim or
 * export path has to know the table exists.
 *
 * Best-effort, like llm_calls: telemetry must never change what happens to a job. A failure to
 * ask the queue or to write the row is logged once per kind per process and swallowed. That also
 * makes the worker safe to deploy before the migration: every insert fails, one warning says so.
 */

/**
 * What became of the message, read from the queue after the run rather than threaded through
 * every branch of the drains, which retire, park, hand off or leave a message in two dozen places:
 * - `retired`: gone from the queue (deleted, parked or handed off; each removes it).
 * - `left`: still there, so visibility-timeout expiry redelivers it.
 * - `error`: the run threw. The drains catch their own errors, so this is rare.
 * - `unknown`: the queue could not be asked.
 */
export type JobOutcome = "retired" | "left" | "error" | "unknown";

/** The message as pgmq.read handed it out. enqueuedAt is absent where a reader did not select it. */
export interface JobLease {
  msgId: number;
  readCt: number;
  enqueuedAt?: Date | null;
}

export interface JobRunRow {
  queue: string;
  msgId: number;
  readCt: number;
  enqueuedAt: Date | null;
  startedAt: Date;
  finishedAt: Date;
  outcome: JobOutcome;
  /** pgmq.metrics' queue_length when the batch was read, leased messages included. */
  queueLength: number | null;
}

export interface JobTelemetryPort {
  now(): Date;
  /** Whether the message is still in the queue after its run. */
  stillQueued(queue: string, msgId: number): Promise<boolean>;
  record(row: JobRunRow): Promise<void>;
}

const QUEUE_NAMES: ReadonlySet<string> = new Set(Object.values(config.queues));

function assertQueue(queue: string): void {
  if (!QUEUE_NAMES.has(queue)) throw new Error(`job telemetry: unknown queue ${queue}`);
}

const databasePort: JobTelemetryPort = {
  now: () => new Date(),
  async stillQueued(queue, msgId) {
    // The table name is built from the queue, so only the configured queues are accepted.
    assertQueue(queue);
    const rows = await sql<{ present: boolean }[]>`
      select exists (select 1 from ${sql(`pgmq.q_${queue}`)} where msg_id = ${msgId}::bigint) as present
    `;
    return rows[0]?.present === true;
  },
  async record(row) {
    await sql`
      insert into public.worker_job_runs
        (queue, msg_id, read_ct, enqueued_at, started_at, finished_at, outcome, queue_length)
      values
        (${row.queue}, ${row.msgId}::bigint, ${row.readCt}, ${row.enqueuedAt}, ${row.startedAt},
         ${row.finishedAt}, ${row.outcome}, ${row.queueLength})
    `;
  },
};

/** Failure kinds already logged this process: a missing table must not log once per message. */
let warned: ReadonlySet<string> = new Set();

function warnOnce(kind: string, queue: string, error: unknown): void {
  if (warned.has(kind)) return;
  warned = new Set([...warned, kind]);
  console.warn(`job telemetry: ${kind} failed (non-fatal, logged once) queue=${queue}`, error);
}

/**
 * The queue's length as one batch is read, or null when it cannot be read. Called once per
 * non-empty batch, not per poll: an idle loop asks nothing.
 */
export async function queueLength(queue: string): Promise<number | null> {
  try {
    assertQueue(queue);
    const rows = await sql<{ queue_length: number | string }[]>`
      select queue_length from pgmq.metrics(${queue})
    `;
    const length = Number(rows[0]?.queue_length);
    return Number.isFinite(length) ? length : null;
  } catch (error) {
    warnOnce("queue length", queue, error);
    return null;
  }
}

async function outcomeAfter(port: JobTelemetryPort, queue: string, msgId: number): Promise<JobOutcome> {
  try {
    return (await port.stillQueued(queue, msgId)) ? "left" : "retired";
  } catch (error) {
    warnOnce("queue lookup", queue, error);
    return "unknown";
  }
}

/**
 * Runs one message's work and records how it went. The work's own result stands: a throw is
 * recorded as `error` and rethrown, and a telemetry failure never reaches the caller.
 */
export async function timeJob(
  queue: string,
  lease: JobLease,
  length: number | null,
  run: () => Promise<void>,
  port: JobTelemetryPort = databasePort,
): Promise<void> {
  const startedAt = port.now();
  let failure: { error: unknown } | null = null;
  try {
    await run();
  } catch (error) {
    failure = { error };
  }
  const finishedAt = port.now();
  const outcome = failure ? "error" : await outcomeAfter(port, queue, lease.msgId);
  try {
    await port.record({
      queue,
      msgId: lease.msgId,
      readCt: lease.readCt,
      enqueuedAt: lease.enqueuedAt ?? null,
      startedAt,
      finishedAt,
      outcome,
      queueLength: length,
    });
  } catch (error) {
    warnOnce("record", queue, error);
  }
  if (failure) throw failure.error;
}

/** Test seam: forget which failures were already logged. */
export function resetJobTelemetryForTests(): void {
  warned = new Set();
}
