import { beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1031 (decision 031 step 10, PR1b): the rename_propagation drain and its stranded-event sweep,
// against a mocked database. rename-propagation.integration.test.ts covers the SQL itself.
const h = vi.hoisted(() => ({
  begin: vi.fn(),
  tx: vi.fn(),
  sql: vi.fn(),
  read: vi.fn(),
  retire: vi.fn(),
  handOff: vi.fn(),
  gate: vi.fn(),
  seal: vi.fn(),
  captureError: vi.fn(),
  readPersonEvents: vi.fn(),
  plan: vi.fn(),
  write: vi.fn(),
  reportRefused: vi.fn(),
  applyAsync: vi.fn(),
  timed: [] as { queue: string; msgId: number; length: number | null }[],
}));

vi.mock("../db.ts", () => ({
  sql: Object.assign(h.sql, { begin: h.begin }),
  readRenamePropagationJobs: h.read,
  retireMessage: h.retire,
  handOffMessage: h.handOff,
}));
vi.mock("../account-delete-gate.ts", () => ({ deferWhileDeleteBegun: h.gate }));
vi.mock("../sealing/hook.ts", () => ({ sealAfterWork: h.seal }));
vi.mock("../sentry.ts", () => ({ captureError: h.captureError }));
// GOO-1156: the sealed-only rewrite, against the real database in person-rename-sealed.integration.test.ts.
vi.mock("../person-rename-sealed.ts", () => ({
  readPersonRenameEvents: h.readPersonEvents,
  // #1213: no event moved between the read and the lock (the real check is in the integration tests).
  eventsMoved: async () => 0,
  planPersonRenames: h.plan,
  writePersonRenames: h.write,
  reportRefused: h.reportRefused,
}));
vi.mock("../sealing/shared-keyring.ts", () => ({ sharedKeyring: () => ({}) }));
// GOO-1144 PR3: the asynchronous branch, against the real database in name-events-async.integration.test.ts.
vi.mock("../name-events-async.ts", () => ({
  applyAsyncNameEvents: h.applyAsync,
  NAME_PROPAGATION_DRIFT: "name_propagation_drift",
  NAME_PROPAGATION_ASYNC_FAILED: "name_propagation_async_failed",
}));
vi.mock("../job-telemetry.ts", () => ({
  queueLength: vi.fn(async () => 3),
  timeJob: vi.fn(async (queue: string, lease: { msgId: number }, length: number | null, run: () => Promise<void>) => {
    h.timed.push({ queue, msgId: lease.msgId, length });
    await run();
  }),
}));

import { config } from "../config.ts";
import type { RenamePropagationMessage } from "../db.ts";
import {
  drainRenamePropagation,
  NAME_EVENT_BACKLOG_AFTER_SECONDS,
  NAME_EVENT_BACKLOG_REPORT_MS,
  NAME_EVENT_SWEEP_MS,
  PersonRenameRacedError,
  RENAME_EVENTS_PER_MESSAGE,
  resetRenamePropagationForTests,
  sweepStrandedNameEvents,
} from "../rename-propagation.ts";

const QUEUE = config.queues.renamePropagation;
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function message(over: Partial<RenamePropagationMessage> = {}): RenamePropagationMessage {
  return { msgId: 7, readCt: 1, enqueuedAt: null, userId: USER, payload: { user_id: USER }, ...over };
}

/**
 * The transaction's three statements: the lock, the delete (deleted ids, the last `persons` of them
 * person events), the leftovers.
 */
/** The applied window the drain reads (`deleted` events, the last `persons` of them person renames), then its transaction. */
function txAnswers(deleted: number, more = false, asyncPending = false, persons = 0): void {
  h.sql.mockResolvedValueOnce(
    Array.from({ length: deleted }, (_, i) => ({
      id: String(i + 1),
      entity_kind: i >= deleted - persons ? "person" : "part",
      change: "rename",
    })),
  );
  h.tx
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(
      Array.from({ length: deleted }, (_, i) => ({ id: String(i + 1), entity_kind: i >= deleted - persons ? "person" : "part" })),
    )
    .mockResolvedValueOnce([{ more, async_pending: asyncPending }]);
}

/** Every argument a captured report or a console line carried, flattened to one string. */
function everythingLogged(): string {
  const calls = [
    ...h.captureError.mock.calls,
    ...vi.mocked(console.warn).mock.calls,
    ...vi.mocked(console.error).mock.calls,
    ...vi.mocked(console.info).mock.calls,
  ];
  return JSON.stringify(calls, (_k, v) => (v instanceof Error ? v.message : v));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.tx.mockReset();
  h.sql.mockReset();
  h.sql.mockResolvedValue([]);
  h.applyAsync.mockReset();
  h.timed.length = 0;
  resetRenamePropagationForTests();
  h.begin.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => await fn(h.tx));
  h.read.mockResolvedValue([]);
  h.retire.mockResolvedValue(undefined);
  h.handOff.mockResolvedValue(true);
  h.gate.mockResolvedValue("proceed");
  h.seal.mockResolvedValue(undefined);
  h.readPersonEvents.mockResolvedValue([]);
  h.plan.mockResolvedValue({ rewrites: [], refused: [] });
  h.write.mockResolvedValue({ written: 0, raced: 0 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("drainRenamePropagation", () => {
  it("reads nothing more and touches no account on an empty queue", async () => {
    expect(await drainRenamePropagation()).toBe(0);
    expect(h.read).toHaveBeenCalledWith(QUEUE);
    expect(h.begin).not.toHaveBeenCalled();
    expect(h.seal).not.toHaveBeenCalled();
  });

  it("deletes the applied events under the account lock, retires the message, then seals the user", async () => {
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(2);
    expect(await drainRenamePropagation()).toBe(1);
    const statements = h.tx.mock.calls.map((c) => (c[0] as readonly string[]).join("?"));
    expect(statements[0]).toContain("lock_account_for_write");
    expect(statements[1]).toMatch(/delete from private\.name_events/);
    expect(statements[1]).toContain("applied_sync");
    expect(h.tx.mock.calls[0]?.slice(1)).toEqual([USER]);
    // The window the drain read, deleted by id: exactly the events it chose.
    expect(h.tx.mock.calls[1]?.slice(1)).toEqual([USER, ["1", "2"]]);
    // No person rename among them: nothing to plan.
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.retire).toHaveBeenCalledWith(QUEUE, 7);
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.seal).toHaveBeenCalledWith(USER, undefined);
    expect(h.retire.mock.invocationCallOrder[0]).toBeLessThan(h.seal.mock.invocationCallOrder[0] ?? 0);
    // Timed like every other drain, with the depth read once for the batch.
    expect(h.timed).toEqual([{ queue: QUEUE, msgId: 7, length: 3 }]);
  });

  it("drains person events like part events, and reports how many by count only (PR2's person branch)", async () => {
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(3, false, false, 2);
    await drainRenamePropagation();
    const statements = h.tx.mock.calls.map((c) => (c[0] as readonly string[]).join("?"));
    // One delete for both kinds: an applied event is applied, whichever row it names.
    expect(statements[1]).not.toContain("entity_kind =");
    expect(statements[1]).toContain("returning e.id::text as id, e.entity_kind");
    expect(h.retire).toHaveBeenCalledWith(QUEUE, 7);
    expect(h.seal).toHaveBeenCalledWith(USER, undefined);
    const info = vi.mocked(console.info).mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(info).toContainEqual(expect.objectContaining({ code: "name_events_person_applied", persons: 2 }));
    expect(everythingLogged()).not.toContain(USER);
  });

  it("renames sealed-only prose for the person events it read, in the transaction, before the delete (GOO-1156)", async () => {
    const events = [{ id: "41", personId: OTHER, oldName: null, oldNameEnc: null }];
    const plan = { rewrites: [{ table: "persons" }], refused: [{ table: "parts", column: "description" }] };
    h.read.mockResolvedValueOnce([message()]);
    h.sql.mockResolvedValueOnce([{ id: "41", entity_kind: "person", change: "rename" }]);
    h.readPersonEvents.mockResolvedValueOnce(events);
    h.plan.mockResolvedValueOnce(plan);
    h.write.mockResolvedValueOnce({ written: 1, raced: 0 });
    h.tx.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "41", entity_kind: "person" }]).mockResolvedValueOnce([{ more: false, async_pending: false }]);
    await drainRenamePropagation();
    expect(h.readPersonEvents).toHaveBeenCalledWith(expect.anything(), USER, ["41"]);
    expect(h.plan).toHaveBeenCalledWith(expect.anything(), expect.anything(), USER, events);
    // Inside the transaction, after the lock and before the delete.
    expect(h.write).toHaveBeenCalledWith(h.tx, USER, plan);
    expect(h.write.mock.invocationCallOrder[0]).toBeGreaterThan(h.tx.mock.invocationCallOrder[0] ?? 0);
    expect(h.write.mock.invocationCallOrder[0]).toBeLessThan(h.tx.mock.invocationCallOrder[1] ?? 0);
    // Only the window the plan was read from is deleted: one logged since waits for the next message.
    expect(h.tx.mock.calls[1]?.slice(1)).toEqual([USER, ["41"]]);
    expect(h.reportRefused).toHaveBeenCalledWith(plan.refused);
    expect(h.retire).toHaveBeenCalledWith(QUEUE, 7);
  });

  it("rolls the rewrites back and leaves the message when a planned event was already deleted by another drain (GOO-1156)", async () => {
    // Events read before another drain of this user committed; the scope read after it saw the
    // renamed rows, so the rewrites would rename them twice. The delete finds no event 41.
    h.read.mockResolvedValueOnce([message()]);
    h.sql.mockResolvedValueOnce([
      { id: "40", entity_kind: "part", change: "rename" },
      { id: "41", entity_kind: "person", change: "rename" },
    ]);
    h.readPersonEvents.mockResolvedValueOnce([{ id: "41", personId: OTHER, oldName: null, oldNameEnc: null }]);
    h.plan.mockResolvedValueOnce({ rewrites: [{ table: "persons" }], refused: [] });
    h.write.mockResolvedValueOnce({ written: 1, raced: 0 });
    h.tx.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "40", entity_kind: "part" }]);
    let thrown: unknown;
    h.begin.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => {
      try {
        return await fn(h.tx);
      } catch (err) {
        thrown = err;
        throw err;
      }
    });
    await drainRenamePropagation();
    expect(thrown).toBeInstanceOf(PersonRenameRacedError);
    expect(h.retire).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain(USER);
  });

  it("leaves the message for redelivery, deleting nothing, when a rewrite raced or the keys failed (GOO-1156)", async () => {
    h.read.mockResolvedValueOnce([message()]);
    h.readPersonEvents.mockResolvedValueOnce([{ id: "41", personId: OTHER, oldName: null, oldNameEnc: null }]);
    h.write.mockResolvedValueOnce({ written: 0, raced: 1 });
    h.tx.mockResolvedValueOnce([]);
    await drainRenamePropagation();
    expect(h.tx).toHaveBeenCalledTimes(1);
    expect(h.retire).not.toHaveBeenCalled();

    h.read.mockResolvedValueOnce([message({ msgId: 8 })]);
    h.readPersonEvents.mockResolvedValueOnce([{ id: "42", personId: OTHER, oldName: null, oldNameEnc: null }]);
    h.plan.mockRejectedValueOnce(Object.assign(new Error("kms down"), { name: "TimeoutError" }));
    await drainRenamePropagation();
    expect(h.retire).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain(USER);
  });

  it("logs nothing about persons when only part events were applied", async () => {
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(2);
    await drainRenamePropagation();
    expect(everythingLogged()).not.toContain("name_events_person_applied");
  });

  it("passes the injected sealer through to sealAfterWork", async () => {
    const seal = { enabled: true, seal: vi.fn() };
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(1);
    await drainRenamePropagation({ seal });
    expect(h.seal).toHaveBeenCalledWith(USER, seal);
  });

  it("re-sends a fresh {user_id} instead of retiring when more applied events remain past the cap", async () => {
    h.read.mockResolvedValueOnce([message({ payload: { user_id: USER, deferred_since: "x" } })]);
    txAnswers(RENAME_EVENTS_PER_MESSAGE, true);
    await drainRenamePropagation();
    expect(h.handOff).toHaveBeenCalledWith(QUEUE, 7, { user_id: USER });
    expect(h.retire).not.toHaveBeenCalled();
    expect(h.seal).toHaveBeenCalledWith(USER, undefined);
  });

  it("leaves the message when the re-send fails, for the visibility timeout to redeliver", async () => {
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(RENAME_EVENTS_PER_MESSAGE, true);
    h.handOff.mockRejectedValueOnce(Object.assign(new Error("secret text"), { code: "08006" }));
    await drainRenamePropagation();
    expect(h.retire).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain("secret text");
  });

  it("applies the async events after the applied ones, and reports drift once per reason, by code only", async () => {
    h.read.mockResolvedValueOnce([message(), message({ msgId: 8 })]);
    txAnswers(0, false, true);
    txAnswers(0, false, true);
    h.applyAsync.mockResolvedValue({ applied: 2, deferred: 0, more: false, drift: ["old_name", "verify"] });
    await drainRenamePropagation();
    expect(h.applyAsync).toHaveBeenCalledTimes(2);
    expect(h.applyAsync.mock.calls[0]![1]).toBe(USER);
    const codes = h.captureError.mock.calls.map((c) => c[1]);
    expect(codes).toEqual([
      { component: "renamePropagation", code: "name_propagation_drift", reason: "old_name" },
      { component: "renamePropagation", code: "name_propagation_drift", reason: "verify" },
    ]);
    expect(everythingLogged()).not.toContain(USER);
    expect(h.retire).toHaveBeenCalledTimes(2);
  });

  it("leaves the async events while applied ones remain past the cap", async () => {
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(0, true, true);
    h.handOff.mockResolvedValueOnce(undefined);
    await drainRenamePropagation();
    expect(h.applyAsync).not.toHaveBeenCalled();
    expect(h.handOff).toHaveBeenCalledTimes(1);
  });

  it("re-sends the message when async events remain past their cap", async () => {
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(0, false, true);
    h.applyAsync.mockResolvedValueOnce({ applied: 20, deferred: 0, more: true, drift: [] });
    h.handOff.mockResolvedValueOnce(undefined);
    await drainRenamePropagation();
    expect(h.handOff).toHaveBeenCalledWith(QUEUE, 7, { user_id: USER });
    expect(h.retire).not.toHaveBeenCalled();
  });

  it("reports drift, then leaves the message for redelivery, when a person's name did not open", async () => {
    h.read.mockResolvedValueOnce([message()]);
    txAnswers(0, false, true);
    // The rest applied; one person's events were kept and counted. Retried after the queue's backoff,
    // not re-sent at once, so its unopenable budget is not spent in a burst.
    h.applyAsync.mockResolvedValueOnce({ applied: 1, deferred: 1, more: true, drift: ["insight_cap"] });
    await drainRenamePropagation();
    expect(h.retire).not.toHaveBeenCalled();
    expect(h.handOff).not.toHaveBeenCalled();
    expect(h.captureError.mock.calls.map((c) => c[1])).toEqual([
      { component: "renamePropagation", code: "name_propagation_drift", reason: "insight_cap" },
      { component: "renamePropagation", code: "name_propagation_async_failed", reason: "NameEventNameUnopenableError" },
    ]);
    expect(everythingLogged()).not.toContain(USER);
  });

  it("leaves the message for redelivery when the async branch fails, reported once by its code", async () => {
    h.read.mockResolvedValueOnce([message(), message({ msgId: 8 })]);
    txAnswers(0, false, true);
    txAnswers(0, false, true);
    h.applyAsync.mockRejectedValue(Object.assign(new Error(`keys for ${USER}`), { name: "NameEventKeysUnavailableError" }));
    await drainRenamePropagation();
    expect(h.retire).not.toHaveBeenCalled();
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError.mock.calls[0]?.[1]).toEqual({
      component: "renamePropagation",
      code: "name_propagation_async_failed",
      reason: "NameEventKeysUnavailableError",
    });
    expect(everythingLogged()).not.toContain(USER);
  });

  it("leaves the message for redelivery when the transaction fails, logging a code and no id", async () => {
    h.read.mockResolvedValueOnce([message()]);
    h.begin.mockRejectedValueOnce(Object.assign(new Error(`renamed to ${USER}`), { code: "40P01" }));
    await drainRenamePropagation();
    expect(h.retire).not.toHaveBeenCalled();
    expect(h.handOff).not.toHaveBeenCalled();
    expect(everythingLogged()).toContain("40P01");
    expect(everythingLogged()).not.toContain(USER);
    // The seal still runs: whatever committed before is pending either way.
    expect(h.seal).toHaveBeenCalledWith(USER, undefined);
  });

  it("retires a malformed message without a transaction, reported once by code", async () => {
    h.read.mockResolvedValueOnce([message({ userId: "", payload: {} }), message({ msgId: 8, userId: "", payload: {} })]);
    await drainRenamePropagation();
    expect(h.begin).not.toHaveBeenCalled();
    expect(h.gate).not.toHaveBeenCalled();
    expect(h.retire).toHaveBeenCalledWith(QUEUE, 7);
    expect(h.retire).toHaveBeenCalledWith(QUEUE, 8);
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError.mock.calls[0]?.[1]).toEqual({ component: "renamePropagation", code: "rename_propagation_malformed" });
  });

  it("retires a poison message past maxAttempts without a transaction, reported by code", async () => {
    h.read.mockResolvedValueOnce([message({ readCt: config.maxAttempts + 1 })]);
    await drainRenamePropagation();
    expect(h.begin).not.toHaveBeenCalled();
    expect(h.retire).toHaveBeenCalledWith(QUEUE, 7);
    expect(h.captureError.mock.calls[0]?.[1]).toEqual({ component: "renamePropagation", code: "rename_propagation_poison" });
    expect(everythingLogged()).not.toContain(USER);
  });

  it("runs a message at exactly maxAttempts", async () => {
    h.read.mockResolvedValueOnce([message({ readCt: config.maxAttempts })]);
    txAnswers(1);
    await drainRenamePropagation();
    expect(h.begin).toHaveBeenCalledTimes(1);
  });

  it.each(["deferred", "left"] as const)("does nothing more for a message the begun-delete gate %s", async (outcome) => {
    h.read.mockResolvedValueOnce([message({ payload: { user_id: USER } })]);
    h.gate.mockResolvedValueOnce(outcome);
    await drainRenamePropagation();
    expect(h.gate).toHaveBeenCalledWith(QUEUE, 7, { user_id: USER }, USER, null);
    expect(h.begin).not.toHaveBeenCalled();
    expect(h.retire).not.toHaveBeenCalled();
  });

  it("gates before the poison check, so a deferral is never retired as poison", async () => {
    h.read.mockResolvedValueOnce([message({ readCt: config.maxAttempts + 1 })]);
    h.gate.mockResolvedValueOnce("deferred");
    await drainRenamePropagation();
    expect(h.retire).not.toHaveBeenCalled();
  });

  it("keeps a failed retire from failing the batch", async () => {
    h.read.mockResolvedValueOnce([message(), message({ msgId: 8, userId: OTHER, payload: { user_id: OTHER } })]);
    txAnswers(1);
    txAnswers(1);
    h.retire.mockRejectedValueOnce(new Error("gone"));
    await expect(drainRenamePropagation()).resolves.toBe(2);
    expect(h.seal).toHaveBeenCalledWith(OTHER, undefined);
  });
});

describe("sweepStrandedNameEvents", () => {
  /** The sweep's two statements: the re-send (one row per message sent), then the backlog. */
  /** `resent` stranded users selected, each re-asked under its lock with `stillDue` answering. */
  function sweepAnswers(resent: number, oldestSeconds: number | null, stale = 0): void {
    h.sql
      .mockResolvedValueOnce(Array.from({ length: resent }, (_, i) => ({ user_id: `user-${i + 1}` })))
      .mockResolvedValueOnce([{ oldest_seconds: oldestSeconds, stale }]);
  }

  /** The locked re-check: sends while `stillDue` says so. */
  function lockedResend(stillDue: (userId: unknown) => boolean = () => true): void {
    h.tx.mockImplementation(async (strings: readonly string[], ...values: unknown[]) => {
      const query = strings.join("?");
      if (query.includes("pgmq.send")) return stillDue(values[1]) ? [{ msg_id: 1 }] : [];
      return [];
    });
  }

  const txQueries = () => h.tx.mock.calls.map((c) => (c[0] as readonly string[]).join("?"));

  it("re-sends at most once a NAME_EVENT_SWEEP_MS, however often it is called", async () => {
    lockedResend();
    sweepAnswers(2, 400);
    sweepAnswers(1, 400);
    expect(await sweepStrandedNameEvents(1_000)).toBe(2);
    expect(await sweepStrandedNameEvents(1_000 + NAME_EVENT_SWEEP_MS - 1)).toBe(0);
    expect(h.sql).toHaveBeenCalledTimes(2);
    expect(await sweepStrandedNameEvents(1_000 + NAME_EVENT_SWEEP_MS)).toBe(1);
    expect(h.sql).toHaveBeenCalledTimes(4);
  });

  it("re-sends only applied events past the grace, skips queued users, and is bounded", async () => {
    lockedResend();
    sweepAnswers(1, null);
    await sweepStrandedNameEvents(1_000);
    const select = (h.sql.mock.calls[0]![0] as readonly string[]).join("?");
    expect(select).toContain("applied_sync");
    expect(select).toContain("pgmq.q_rename_propagation");
    expect(select).toMatch(/limit \?/);
    expect(select).not.toContain("pgmq.send");
    expect(h.sql.mock.calls[0]?.slice(1)).toEqual([300, 50]);
    // The send, per user: the account lock first, then both conditions asked again.
    const [lock, send] = txQueries();
    expect(lock).toContain("lock_account_for_write");
    expect(h.tx.mock.calls[0]?.slice(1)).toEqual(["user-1"]);
    expect(send).toContain("pgmq.send");
    expect(send).toContain("private.name_events");
    expect(send).toContain("applied_sync");
    expect(send).toContain("not exists (select 1 from pgmq.q_rename_propagation");
    expect(h.tx.mock.calls[1]?.slice(1)).toEqual([QUEUE, "user-1", "user-1", 300, "user-1"]);
  });

  it("counts no send for a user the locked re-check finds gone (a deletion committed first)", async () => {
    lockedResend((userId) => userId !== "user-1");
    sweepAnswers(2, null);
    expect(await sweepStrandedNameEvents(1_000)).toBe(1);
    expect(h.begin).toHaveBeenCalledTimes(2);
  });

  it("stays quiet while the oldest event is inside the backlog bar", async () => {
    sweepAnswers(0, NAME_EVENT_BACKLOG_AFTER_SECONDS);
    await sweepStrandedNameEvents(1_000);
    expect(h.captureError).not.toHaveBeenCalled();
  });

  it("reports a backlog past the bar by code and count only, at most once an hour", async () => {
    sweepAnswers(0, NAME_EVENT_BACKLOG_AFTER_SECONDS + 1, 4);
    sweepAnswers(0, NAME_EVENT_BACKLOG_AFTER_SECONDS + 61, 4);
    sweepAnswers(0, NAME_EVENT_BACKLOG_AFTER_SECONDS + 9_000, 5);
    await sweepStrandedNameEvents(0);
    await sweepStrandedNameEvents(NAME_EVENT_SWEEP_MS);
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError.mock.calls[0]?.[1]).toEqual({ component: "renamePropagation", code: "name_events_backlog", count: "4" });
    expect(h.captureError.mock.calls[0]?.[2]).toBe("warning");
    await sweepStrandedNameEvents(NAME_EVENT_BACKLOG_REPORT_MS);
    expect(h.captureError).toHaveBeenCalledTimes(2);
  });

  it("never throws: a failed sweep is reported by code and answers 0", async () => {
    h.sql.mockRejectedValueOnce(Object.assign(new Error(`row for ${USER}`), { code: "57014" }));
    await expect(sweepStrandedNameEvents(1_000)).resolves.toBe(0);
    expect(h.captureError.mock.calls[0]?.[1]).toEqual({ component: "renamePropagation", code: "Error:57014" });
    expect(everythingLogged()).not.toContain(USER);
  });
});
