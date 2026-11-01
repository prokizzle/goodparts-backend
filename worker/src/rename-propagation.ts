import { deferWhileDeleteBegun } from "./account-delete-gate.ts";
import { config } from "./config.ts";
// A namespace import, for the reason worker.ts gives at its own: test files that replace db.ts
// with a factory need not list these bindings unless they reach this drain.
import * as db from "./db.ts";
import type { RenamePropagationMessage } from "./db.ts";
import { queueLength, timeJob } from "./job-telemetry.ts";
import { withLeases } from "./lease-keeper.ts";
import { recordPass } from "./loop-health.ts";
import type { Keyring } from "./crypto/keyring.ts";
import {
  type AsyncApplied,
  applyAsyncNameEvents,
  NAME_PROPAGATION_ASYNC_FAILED,
  NAME_PROPAGATION_DRIFT,
} from "./name-events-async.ts";
import { eventsMoved, planPersonRenames, readPersonRenameEvents, reportRefused, writePersonRenames } from "./person-rename-sealed.ts";
import { failureCode } from "./sealing/failure-code.ts";
import { type SealAfterWorkDeps, sealAfterWork } from "./sealing/hook.ts";
import { sharedKeyring } from "./sealing/shared-keyring.ts";
import { captureError } from "./sentry.ts";
import { isUuid } from "./util.ts";

/**
 * The rename_propagation drain (GOO-1031, decision 031 step 10, PR1b).
 *
 * A part rename logs a row to private.name_events and sends `{user_id}` on this queue
 * (20261017000100_name_events.sql). Until the propagation switch (PR3) every event is
 * `applied_sync`: the SQL triggers already expired the insights in the renaming statement. So
 * this drain only deletes those events, under the account lock, and then seals the user, which
 * reseals the renamed row promptly instead of on the user's next job. It opens nothing and loads
 * no key.
 *
 * Person events (PR2's person branch, GOO-1031 2/4) drain the same way: an applied event is applied
 * whichever row it names, and the seal after the message reseals persons rows as it does parts.
 * rename_person logs one since GOO-1156 (…_person_rename_events.sql), after its SQL propagation
 * renamed the plaintext prose. Before deleting it, the drain renames the sealed-only prose SQL
 * could not open (person-rename-sealed.ts), in the same transaction, under the account lock. Applied
 * person events are counted, `name_events_person_applied`, by number.
 *
 * Visits and relationships send here too (GOO-1122, 20261018000000_seal_requests_visits_relationships.sql):
 * a message with no events deletes nothing, and the seal after it seals the new Visit or relationship.
 *
 * Events with `applied_sync = false` are the propagation switch's (GOO-1144 PR3): SQL logged them and
 * propagated nothing. Once the applied events of the message are gone, name-events-async.ts applies
 * them, oldest first: it expires insights for a departed part name and renames a person's prose,
 * as SQL did. Nothing logs one before the switch migration, so until then that branch is dark.
 * Where it applies an event other than exactly it reports `name_propagation_drift` with a reason,
 * and a failed pass `name_propagation_async_failed` with the failure's code, each once per process.
 *
 * Codes only, everywhere: no user id, event id or name is logged or reported.
 */

/** The most applied events one message deletes. Past it, the message is re-sent (see below). */
export const RENAME_EVENTS_PER_MESSAGE = 100;
/** An applied event older than this, with no message queued for its user, gets one re-sent. */
export const NAME_EVENT_RESEND_AFTER_SECONDS = 5 * 60;
/** The oldest applied event past this age is reported as a backlog. */
export const NAME_EVENT_BACKLOG_AFTER_SECONDS = 15 * 60;
/** The most users one sweep re-sends a message for. */
export const NAME_EVENT_RESEND_USERS = 50;
/** How often the stranded-event sweep runs, however fast the poll loop spins. */
export const NAME_EVENT_SWEEP_MS = 60_000;
/** How often a standing backlog is reported again: hourly, not on every one-minute sweep. */
export const NAME_EVENT_BACKLOG_REPORT_MS = 60 * 60_000;

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
type Db = any;

/** Codes already reported this process, so a stuck condition reports once, not once per message. */
const reported = new Set<string>();

function report(code: string, tags: Record<string, string> = {}): void {
  console.warn(JSON.stringify({ severity: "WARNING", message: "rename propagation", code, ...tags }));
  captureError(new Error(`rename propagation: ${code}`), { component: "renamePropagation", code, ...tags }, "warning", [
    "rename-propagation",
    code,
  ]);
}

function reportOnce(code: string, tags: Record<string, string> = {}): void {
  const key = [code, ...Object.values(tags)].join(":");
  if (reported.has(key)) return;
  reported.add(key);
  report(code, tags);
}

export interface RenameEventsApplied {
  /** Applied events this call deleted. */
  deleted: number;
  /** How many of them named a person. */
  persons: number;
  /** Applied events still there past the cap. */
  more: boolean;
  /** Events SQL left to the worker (applied_sync = false). */
  asyncPending: boolean;
}

/**
 * A rename rewrite raced: a write to its row, or another drain that applied a planned event first.
 * Nothing is committed, and the message is redelivered.
 */
export class PersonRenameRacedError extends Error {
  constructor() {
    super("person rename: a sealed-only rewrite raced a write to its row or another drain");
    this.name = "PersonRenameRacedError";
  }
}

export interface ApplyRenameEventsDeps {
  /** The keyring the sealed-only rewrite opens and seals with; the shared one by default. */
  readonly keyring?: Keyring;
}

/**
 * Deletes the user's oldest applied events, at most `cap`, in id order, in one transaction that
 * holds lock_account_for_write, so it serializes against a claim re-owning them. A person rename
 * among them first has its sealed-only prose renamed (GOO-1156), in that transaction; one logged
 * after the rewrite was planned is left for the next message. Throws on a database failure, on keys
 * that cannot be had, or on a raced rewrite, with nothing changed.
 */
export async function applyRenameEvents(
  userId: string,
  cap: number = RENAME_EVENTS_PER_MESSAGE,
  deps: ApplyRenameEventsDeps = {},
): Promise<RenameEventsApplied> {
  // Read and keys outside the lock; nothing here writes. The window is chosen once: the oldest
  // `cap` applied events of any kind. The person renames planned are the ones inside it, and the
  // delete below removes exactly it, so a capped backlog never plans an event it does not delete.
  const window: { id: string; xmin: string; entity_kind: string; change: string }[] = await db.sql`
    select id::text as id, xmin::text as xmin, entity_kind, change from private.name_events
     where user_id = ${userId}::uuid and applied_sync
     order by id limit ${cap}
  `;
  const windowIds = window.map((e) => e.id);
  const personEvents = await readPersonRenameEvents(
    db.sql,
    userId,
    window.filter((e) => e.entity_kind === "person" && e.change === "rename").map((e) => e.id),
  );
  const plan =
    personEvents.length === 0
      ? { rewrites: [], refused: [], read: [] }
      : await planPersonRenames(db.sql, deps.keyring ?? sharedKeyring(), userId, personEvents);
  const planned = personEvents.map((e) => e.id);
  const applied = await db.sql.begin(async (tx: Db) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    // A window event that changed since the read (its scope grew: the person was deleted or merged
    // away between the reads, #1213) is planned again on redelivery.
    if ((await eventsMoved(tx, userId, windowIds, window.map((e) => e.xmin))) > 0) throw new PersonRenameRacedError();
    const { raced } = await writePersonRenames(tx, userId, plan);
    if (raced > 0) throw new PersonRenameRacedError();
    const deleted: { id: string; entity_kind: string }[] = await tx`
      delete from private.name_events e
       where e.user_id = ${userId}::uuid and e.applied_sync and e.id = any(${windowIds}::bigint[])
      returning e.id::text as id, e.entity_kind
    `;
    // Every planned event must have been there to delete. One gone means another drain of this
    // user applied it between the read and the lock, and the scope was read after its commit: the
    // rewrites above would rename the renamed text again. Throwing rolls them back.
    const deletedIds = new Set(deleted.map((e) => e.id));
    if (planned.some((id) => !deletedIds.has(id))) throw new PersonRenameRacedError();
    const left: { more: boolean; async_pending: boolean }[] = await tx`
      select exists (select 1 from private.name_events where user_id = ${userId}::uuid and applied_sync) as more,
             exists (select 1 from private.name_events where user_id = ${userId}::uuid and not applied_sync)
               as async_pending
    `;
    return {
      deleted: deleted.length,
      persons: deleted.filter((e) => e.entity_kind === "person").length,
      more: left[0]?.more === true,
      asyncPending: left[0]?.async_pending === true,
    };
  });
  reportRefused(plan.refused);
  return applied;
}

export interface RenamePropagationDeps {
  /** sealAfterWork's own deps; integration tests inject a keyring. */
  readonly seal?: SealAfterWorkDeps;
  /** The keyring both branches open and seal with; the shared one by default. */
  readonly keyring?: Keyring;
}

/**
 * Drain the rename_propagation queue. User-level and serial, like resynthesis; held leased while
 * it runs. Each message is timed into worker_job_runs, and its user sealed after it.
 */
export async function drainRenamePropagation(deps: RenamePropagationDeps = {}): Promise<number> {
  const queue = config.queues.renamePropagation;
  const messages = await db.readRenamePropagationJobs(queue);
  const length = messages.length > 0 ? await queueLength(queue) : null;
  const leases = messages.map((m) => ({ msgId: m.msgId, readCt: m.readCt }));
  await withLeases(queue, leases, async () => {
    for (const m of messages) {
      recordPass();
      await timeJob(queue, m, length, () => propagateOne(m, deps));
      // After the commit, so the row the rename left unsealed is sealed now. A malformed id is skipped.
      await sealAfterWork(m.userId, deps.seal);
    }
  });
  return messages.length;
}

/** One message, start to retire. A `return` before the retire leaves it for redelivery. */
async function propagateOne(m: RenamePropagationMessage, deps: RenamePropagationDeps): Promise<void> {
  const queue = config.queues.renamePropagation;
  if (!isUuid(m.userId)) {
    // Poison by construction: no account to lock. Retired, never redelivered.
    reportOnce("rename_propagation_malformed");
    await db.retireMessage(queue, m.msgId).catch(() => {});
    return;
  }
  // The same gate as every account-level queue (account-delete-gate.ts), before the poison check:
  // a deferral is a fresh copy at read_ct 0, never a retire.
  const payload = m.payload ?? { user_id: m.userId };
  if ((await deferWhileDeleteBegun(queue, m.msgId, payload, m.userId, null)) !== "proceed") return;
  if (m.readCt > config.maxAttempts) {
    // Past the delivery ceiling. Retired: the events stay, and the stranded-event sweep sends a
    // fresh message once they are NAME_EVENT_RESEND_AFTER_SECONDS old.
    reportOnce("rename_propagation_poison");
    await db.retireMessage(queue, m.msgId).catch(() => {});
    return;
  }
  let applied: RenameEventsApplied;
  try {
    applied = await applyRenameEvents(m.userId, RENAME_EVENTS_PER_MESSAGE, deps.keyring ? { keyring: deps.keyring } : {});
  } catch (err) {
    // Left for redelivery at the visibility timeout; the read_ct ceiling above bounds it.
    console.warn(
      JSON.stringify({ severity: "WARNING", message: "rename propagation: left for redelivery", code: failureCode(err) }),
    );
    return;
  }
  let asyncMore = false;
  // After every applied event of the user is gone: the asynchronous ones were logged after them.
  if (applied.asyncPending && !applied.more) {
    let done: AsyncApplied;
    try {
      done = await applyAsyncNameEvents(db.sql, m.userId, { keyring: deps.keyring ?? sharedKeyring(), sealEnabled: deps.seal?.enabled });
    } catch (err) {
      reportOnce(NAME_PROPAGATION_ASYNC_FAILED, { reason: failureCode(err) });
      return;
    }
    for (const reason of done.drift) reportOnce(NAME_PROPAGATION_DRIFT, { reason });
    if (done.deferred > 0) {
      // A person's name did not open: its events were kept and counted. The message stays for
      // redelivery, so the next try comes after the queue's backoff, not at once.
      reportOnce(NAME_PROPAGATION_ASYNC_FAILED, { reason: "NameEventNameUnopenableError" });
      return;
    }
    asyncMore = done.more;
  }
  if (applied.persons > 0) {
    console.info(
      JSON.stringify({
        severity: "INFO",
        message: "rename propagation: person events applied",
        code: "name_events_person_applied",
        persons: applied.persons,
      }),
    );
  }
  if (applied.more || asyncMore) {
    // More than one message's worth. RE-SENT rather than left: a fresh {user_id} at read_ct 0,
    // retiring this one in the same transaction (handOffMessage), so the rest drains on the next
    // pass instead of after a visibility timeout, and a long backlog never reaches the poison ceiling.
    await db.handOffMessage(queue, m.msgId, { user_id: m.userId }).catch((err: unknown) => {
      console.warn(
        JSON.stringify({ severity: "WARNING", message: "rename propagation: re-send failed, left", code: failureCode(err) }),
      );
    });
    return;
  }
  await db.retireMessage(queue, m.msgId).catch(() => {});
}

/**
 * Re-sends one message for each user whose oldest pending event (applied, or an unapplied rename or
 * delete: 'verify' is no drain's) is older than
 * NAME_EVENT_RESEND_AFTER_SECONDS and who has no message queued (leased or delayed copies count),
 * oldest first, at most `limit`. A rename trigger's failed send, and a poison retire, end here.
 * Answers how many it sent.
 *
 * Each send takes the user's account lock and asks both conditions again in a statement after
 * it: an account or app-data deletion holds that lock while it deletes the events and purges the
 * queue, so one committing between the selection and the send leaves nothing to send, never a
 * message for a deleted user.
 */
export async function resendStrandedNameEvents(limit: number = NAME_EVENT_RESEND_USERS): Promise<number> {
  const due: { user_id: string }[] = await db.sql`
    with stranded as (
      select e.user_id, min(e.id) as first_id
        from private.name_events e
       where (e.applied_sync or e.change in ('rename', 'delete')) and e.created_at < now() - make_interval(secs => ${NAME_EVENT_RESEND_AFTER_SECONDS})
       group by e.user_id
    )
    select s.user_id
      from stranded s
     where not exists (select 1 from pgmq.q_rename_propagation q
                        where public.pgmq_payload(q.message)->>'user_id' = s.user_id::text)
     order by s.first_id
     limit ${limit}
  `;
  let sent = 0;
  for (const { user_id: userId } of due) {
    if (await resendUnderAccountLock(userId)) sent++;
  }
  return sent;
}

async function resendUnderAccountLock(userId: string): Promise<boolean> {
  return await db.sql.begin(async (tx: Db) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    // A new statement, so a new snapshot: it sees what a deletion that held the lock committed.
    const rows: { msg_id: number }[] = await tx`
      select pgmq.send(${config.queues.renamePropagation}, jsonb_build_object('user_id', ${userId}::uuid)) as msg_id
       where exists (select 1 from private.name_events e
                      where e.user_id = ${userId}::uuid and (e.applied_sync or e.change in ('rename', 'delete'))
                        and e.created_at < now() - make_interval(secs => ${NAME_EVENT_RESEND_AFTER_SECONDS}))
         and not exists (select 1 from pgmq.q_rename_propagation q
                          where public.pgmq_payload(q.message)->>'user_id' = ${userId})
    `;
    return rows.length > 0;
  });
}

/** The age of the oldest pending event, and how many are past the backlog bar. */
async function nameEventBacklog(): Promise<{ oldestSeconds: number | null; stale: number }> {
  const rows: { oldest_seconds: number | string | null; stale: number | string }[] = await db.sql`
    select extract(epoch from now() - min(created_at))::float8 as oldest_seconds,
           count(*) filter (where created_at < now() - make_interval(secs => ${NAME_EVENT_BACKLOG_AFTER_SECONDS}))::int
             as stale
      from private.name_events e
     where (e.applied_sync or e.change in ('rename', 'delete'))
  `;
  const oldest = rows[0]?.oldest_seconds;
  return { oldestSeconds: oldest === null || oldest === undefined ? null : Number(oldest), stale: Number(rows[0]?.stale ?? 0) };
}

let lastSweepAt = Number.NEGATIVE_INFINITY;
let lastBacklogReportAt = Number.NEGATIVE_INFINITY;

/**
 * The poll loop's call: at most once a NAME_EVENT_SWEEP_MS, re-sends stranded users' messages and
 * reports `name_events_backlog` (code and count only) while the oldest pending event is older than
 * NAME_EVENT_BACKLOG_AFTER_SECONDS. Never throws. Both queries read a table the drain keeps near
 * empty. Pending is applied, or an unapplied rename or delete (GOO-1144 PR3): a 'verify' event is no
 * drain's, so it would re-send and alarm forever.
 */
export async function sweepStrandedNameEvents(nowMs: number = Date.now()): Promise<number> {
  if (nowMs - lastSweepAt < NAME_EVENT_SWEEP_MS) return 0;
  lastSweepAt = nowMs;
  try {
    const resent = await resendStrandedNameEvents();
    if (resent > 0) console.info(JSON.stringify({ severity: "INFO", message: "rename propagation: re-sent stranded", resent }));
    const backlog = await nameEventBacklog();
    const behind = backlog.oldestSeconds !== null && backlog.oldestSeconds > NAME_EVENT_BACKLOG_AFTER_SECONDS;
    if (behind && nowMs - lastBacklogReportAt >= NAME_EVENT_BACKLOG_REPORT_MS) {
      lastBacklogReportAt = nowMs;
      report("name_events_backlog", { count: String(backlog.stale) });
    }
    return resent;
  } catch (err) {
    const code = failureCode(err);
    console.error(JSON.stringify({ severity: "ERROR", message: "rename propagation: sweep failed (next sweep retries)", code }));
    captureError(new Error(`rename propagation sweep: ${code}`), { component: "renamePropagation", code });
    return 0;
  }
}

/** Tests only: forget the sweep clocks and what was reported. */
export function resetRenamePropagationForTests(): void {
  lastSweepAt = Number.NEGATIVE_INFINITY;
  lastBacklogReportAt = Number.NEGATIVE_INFINITY;
  reported.clear();
}
