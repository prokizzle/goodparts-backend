import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DB_CONNECTION_FINGERPRINT,
  ESCALATE_AFTER_MS,
  FAILURES_TO_ESCALATE,
  REPORT_INTERVAL_MS,
  createFailureStreak,
  isTransientConnectionError,
  type FailureStreak,
} from "../db-transient.ts";

/**
 * What production saw (GOO-756). postgres.js passes the raw Node socket error through to
 * the query that was in flight, so the only stable field is `code`.
 */
function reset(): Error & { code: string } {
  return Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
    errno: -104,
    syscall: "read",
  });
}

function pgError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe("isTransientConnectionError", () => {
  it("recognises the socket reset that filed GOO-756", () => {
    expect(isTransientConnectionError(reset())).toBe(true);
  });

  it("recognises postgres.js's own connection-loss codes", () => {
    // Raised by postgres.js itself (src/errors.js), with the message "write <CODE> host:port".
    for (const code of ["CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT", "CONNECTION_ENDED"]) {
      expect(isTransientConnectionError(pgError(code, `write ${code} localhost:5432`))).toBe(true);
    }
  });

  it("recognises a server session that ended under the query", () => {
    expect(isTransientConnectionError(pgError("57P01", "terminating connection due to administrator command"))).toBe(true);
    expect(isTransientConnectionError(pgError("08006", "connection failure"))).toBe(true);
  });

  it("recognises every socket and session code a real outage produces, each by name", () => {
    // Listed as literals rather than read from the set, so dropping one fails here. A refused
    // outage on the real pool fails with ECONNRESET and "write EPIPE" in turn, and a restarting
    // server answers 57P03; missing either split one outage into two Sentry issues.
    for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN"]) {
      expect(isTransientConnectionError(pgError(code, `${code} 127.0.0.1:6543`))).toBe(true);
    }
    for (const code of ["57P01", "57P02", "57P03", "08000", "08003", "08006"]) {
      expect(isTransientConnectionError(pgError(code, "the session ended"))).toBe(true);
    }
  });

  it("recognises the pooler's own FATAL as a dropped connection", () => {
    // Supavisor answers a checkout it cannot serve (a hung or overloaded Postgres, an exhausted
    // pool) with FATAL XX000 and closes the socket. postgres.js reports that as
    // CONNECTION_CLOSED on an open socket, but with the FATAL's own code on a new one.
    const fatal = Object.assign(pgError("XX000", "(ECHECKOUTTIMEOUT) unable to check out connection from the pool"), {
      severity_local: "FATAL",
    });
    expect(isTransientConnectionError(fatal)).toBe(true);
  });

  it("does not treat an internal error that left the session open as a dropped connection", () => {
    const internal = Object.assign(pgError("XX000", "could not open relation"), { severity_local: "ERROR" });
    expect(isTransientConnectionError(internal)).toBe(false);
    expect(isTransientConnectionError(pgError("XX000", "no severity at all"))).toBe(false);
  });

  it("does not treat a query or data error as transient", () => {
    expect(isTransientConnectionError(pgError("42703", 'column "embedding" does not exist'))).toBe(false);
    expect(isTransientConnectionError(pgError("23503", "violates foreign key constraint"))).toBe(false);
    expect(isTransientConnectionError(pgError("22P02", "invalid input syntax for type uuid"))).toBe(false);
  });

  it("does not treat a statement timeout as transient", () => {
    // 57014 shares class 57 with the terminations above, but the session is alive and the
    // query was too slow. That is worth a report every time, so it stays out of the set.
    expect(isTransientConnectionError(pgError("57014", "canceling statement due to statement timeout"))).toBe(false);
  });

  it("reports anything it cannot read a code from, the safe direction", () => {
    expect(isTransientConnectionError(new Error("db down"))).toBe(false);
    expect(isTransientConnectionError("read ECONNRESET")).toBe(false);
    expect(isTransientConnectionError(null)).toBe(false);
    expect(isTransientConnectionError(undefined)).toBe(false);
  });
});

describe("DB_CONNECTION_FINGERPRINT", () => {
  it("is one fingerprint, so every escalation of a dropped connection is one Sentry issue", () => {
    expect(DB_CONNECTION_FINGERPRINT).toEqual(["worker-db-connection-failing"]);
  });
});

describe("createFailureStreak", () => {
  const POLL_MS = 2000;

  it("counts the failures in a streak", () => {
    const streak = createFailureStreak();

    expect(streak.fail(0)).toBe(1);
    expect(streak.fail(POLL_MS)).toBe(2);
    expect(streak.fail(2 * POLL_MS)).toBe(FAILURES_TO_ESCALATE);
  });

  it("keeps each streak's count to itself", () => {
    const a = createFailureStreak();
    const b = createFailureStreak();

    a.fail(0);
    a.fail(0);

    expect(b.fail(0)).toBe(1);
    expect(a.fail(0)).toBe(3);
  });

  it("does not end a streak on a clean pass that follows a failure too closely", () => {
    // A flapping connection: the pooler is up for a pass or two between failures. Ending the
    // streak there is what let a pooler that fails 90% of passes send nothing at all.
    const streak = createFailureStreak();
    streak.fail(0);
    streak.fail(POLL_MS);

    expect(streak.succeed(2 * POLL_MS)).toBe(0);
    expect(streak.succeed(POLL_MS + ESCALATE_AFTER_MS - 1)).toBe(0);
    expect(streak.fail(POLL_MS + ESCALATE_AFTER_MS - 1)).toBe(3);
  });

  it("ends a streak on the first clean pass ESCALATE_AFTER_MS after its last failure", () => {
    const streak = createFailureStreak();
    streak.fail(0);
    streak.fail(POLL_MS);
    streak.fail(2 * POLL_MS);

    // It hands back the count it ended, so the caller can say how long the streak was, and
    // only once: after that there is no streak to end.
    expect(streak.succeed(2 * POLL_MS + ESCALATE_AFTER_MS)).toBe(3);
    expect(streak.succeed(3 * POLL_MS + ESCALATE_AFTER_MS)).toBe(0);
    expect(streak.fail(4 * POLL_MS + ESCALATE_AFTER_MS)).toBe(1);
  });

  it("keeps a streak open across a long gap with no clean pass in it", () => {
    // Nothing but a clean pass ends a streak. A pass that waits out a 30 s connect timeout,
    // or a deletion drain skipped while the poll loop fails before reaching it, leaves a gap
    // longer than ESCALATE_AFTER_MS with no evidence that the database came back.
    const streak = createFailureStreak();
    streak.fail(0);

    expect(streak.fail(10 * ESCALATE_AFTER_MS)).toBe(2);
  });
});

describe("createFailureStreak — when to escalate", () => {
  // A streak is reported once it is both long and old. Count alone mistakes a pool's worth
  // of dead sockets for an outage: postgres.js spreads queries across its pool and keeps
  // every socket open, so one network event that kills four of them fails four passes in a
  // row, about eight seconds, and then heals on its own.
  const POLL_MS = 2000;

  /** Escalations sent across a sequence of passes, each `true` for failed, one POLL_MS apart. */
  function escalationsOver(streak: FailureStreak, passes: readonly boolean[]): number {
    let sent = 0;
    passes.forEach((failed, i) => {
      const now = i * POLL_MS;
      if (!failed) {
        streak.succeed(now);
        return;
      }
      streak.fail(now);
      if (streak.shouldEscalate(now)) sent += 1;
    });
    return sent;
  }

  function repeat<T>(times: number, items: readonly T[]): T[] {
    return Array.from({ length: times }, () => items).flat();
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not escalate on count alone, however many passes fail inside the window", () => {
    const streak = createFailureStreak();
    let now = 0;
    for (let pass = 0; pass < 5; pass++) {
      now = pass * POLL_MS;
      streak.fail(now);
      expect(streak.shouldEscalate(now)).toBe(false);
    }
  });

  it("does not escalate on duration alone", () => {
    const streak = createFailureStreak();
    streak.fail(0);
    streak.fail(ESCALATE_AFTER_MS);

    expect(streak.shouldEscalate(ESCALATE_AFTER_MS)).toBe(false);
    expect(streak.shouldEscalate(10 * ESCALATE_AFTER_MS)).toBe(false);
  });

  it("escalates on the first check where the streak has both the count and the age", () => {
    const streak = createFailureStreak();
    streak.fail(0);
    streak.fail(POLL_MS);
    streak.fail(ESCALATE_AFTER_MS - 1);
    // Three failures, but one millisecond short of the window, measured from the first.
    expect(streak.shouldEscalate(ESCALATE_AFTER_MS - 1)).toBe(false);

    streak.fail(ESCALATE_AFTER_MS);
    expect(streak.shouldEscalate(ESCALATE_AFTER_MS)).toBe(true);
  });

  it("escalates on the third failure when each pass waits out a connect timeout", () => {
    // postgres.js waits connect_timeout (30 s) for a host that drops the connect, and the
    // loop sleeps its idle poll after the failure, so the failures land more than
    // ESCALATE_AFTER_MS apart. They are still one outage: no pass in between succeeded.
    const slowPassMs = ESCALATE_AFTER_MS + POLL_MS;
    const streak = createFailureStreak();
    streak.fail(0);
    expect(streak.shouldEscalate(0)).toBe(false);
    streak.fail(slowPassMs);
    expect(streak.shouldEscalate(slowPassMs)).toBe(false);
    streak.fail(2 * slowPassMs);

    expect(streak.shouldEscalate(2 * slowPassMs)).toBe(true);
  });

  it("does not escalate again on the failures that follow the first escalation", () => {
    const streak = createFailureStreak();
    for (let pass = 0; pass < FAILURES_TO_ESCALATE; pass++) {
      streak.fail(pass * ESCALATE_AFTER_MS);
    }
    const escalatedAt = (FAILURES_TO_ESCALATE - 1) * ESCALATE_AFTER_MS;

    expect(streak.shouldEscalate(escalatedAt)).toBe(true);
    expect(streak.shouldEscalate(escalatedAt)).toBe(false);
    streak.fail(escalatedAt + POLL_MS);
    expect(streak.shouldEscalate(escalatedAt + POLL_MS)).toBe(false);
  });

  it("escalates a flapping outage once, although clean passes land between its failures", () => {
    // A crash-looping pooler: down for 20 s, up for 3 s, again and again. Every run of
    // failures is shorter than ESCALATE_AFTER_MS, and a clean pass follows each one.
    const downUp = [...repeat(10, [true]), false, false];

    expect(escalationsOver(createFailureStreak(), repeat(8, downUp))).toBe(1);
  });

  it("escalates a connection that fails a share of passes all the time, once", () => {
    // Roughly one pass in three reset: never three failures in a row, never a quiet window.
    const flaky = [true, false, false, true, false, true, false, false];

    expect(escalationsOver(createFailureStreak(), repeat(20, flaky))).toBe(1);
  });

  it("sends nothing for a blip that heals, and starts afresh for the next one", () => {
    // A pool's worth of dead sockets fails five passes and heals. After ESCALATE_AFTER_MS of
    // clean passes the streak is over, so a second blip is counted on its own and is a blip
    // too. Were the first streak still open, the two together would be old and long enough.
    const blip = repeat(5, [true]);
    const quiet = repeat(ESCALATE_AFTER_MS / POLL_MS + 1, [false]);
    const streak = createFailureStreak();

    expect(escalationsOver(streak, [...blip, ...quiet, ...blip, ...quiet])).toBe(0);
  });

  it("re-arms once a streak has ended, with the clock starting at the new streak's first failure", () => {
    const streak = createFailureStreak();
    streak.fail(0);
    streak.fail(ESCALATE_AFTER_MS);
    streak.fail(2 * ESCALATE_AFTER_MS);
    expect(streak.shouldEscalate(2 * ESCALATE_AFTER_MS)).toBe(true);

    expect(streak.succeed(3 * ESCALATE_AFTER_MS)).toBe(3);

    // A new burst long after the first streak began. Its age counts from its own first
    // failure, so three quick failures are not an outage yet.
    const start = 10 * ESCALATE_AFTER_MS;
    streak.fail(start);
    streak.fail(start + POLL_MS);
    streak.fail(start + 2 * POLL_MS);
    expect(streak.shouldEscalate(start + 2 * POLL_MS)).toBe(false);

    streak.fail(start + ESCALATE_AFTER_MS);
    expect(streak.shouldEscalate(start + ESCALATE_AFTER_MS)).toBe(true);
  });

  it("reads the clock itself when the caller passes no time", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const streak = createFailureStreak();
    streak.fail();
    streak.fail();
    streak.fail();
    expect(streak.shouldEscalate()).toBe(false);

    vi.setSystemTime(ESCALATE_AFTER_MS);
    streak.fail();
    expect(streak.shouldEscalate()).toBe(true);
    expect(streak.succeed()).toBe(0);

    vi.setSystemTime(2 * ESCALATE_AFTER_MS);
    expect(streak.succeed()).toBe(4);
  });
});

describe("createFailureStreak — reporting again while a streak stays open", () => {
  // A streak that never ends is an outage that never ends. One event at its start and then
  // silence would leave an issue that looks like a single blip from hours ago, so a streak
  // that has escalated escalates again every REPORT_INTERVAL_MS for as long as it is open.
  const POLL_MS = 2000;

  /** A streak that escalated at the returned time: three failures, 0 to ESCALATE_AFTER_MS. */
  function escalated(streak: FailureStreak): number {
    streak.fail(0);
    streak.fail(POLL_MS);
    streak.fail(ESCALATE_AFTER_MS);
    expect(streak.shouldEscalate(ESCALATE_AFTER_MS)).toBe(true);
    return ESCALATE_AFTER_MS;
  }

  it("is ten minutes", () => {
    expect(REPORT_INTERVAL_MS).toBe(10 * 60_000);
  });

  it("escalates again once REPORT_INTERVAL_MS has passed since the last report, and not before", () => {
    const streak = createFailureStreak();
    const first = escalated(streak);

    streak.fail(first + REPORT_INTERVAL_MS - 1);
    expect(streak.shouldEscalate(first + REPORT_INTERVAL_MS - 1)).toBe(false);

    streak.fail(first + REPORT_INTERVAL_MS);
    expect(streak.shouldEscalate(first + REPORT_INTERVAL_MS)).toBe(true);
    expect(streak.shouldEscalate(first + REPORT_INTERVAL_MS)).toBe(false);

    streak.fail(first + 2 * REPORT_INTERVAL_MS);
    expect(streak.shouldEscalate(first + 2 * REPORT_INTERVAL_MS)).toBe(true);
  });

  it("measures the interval from the last report, not on a fixed schedule", () => {
    // No failure lands when the next report falls due, so it goes on the first one after.
    // The one after that is due REPORT_INTERVAL_MS from then, not from when it fell due.
    const streak = createFailureStreak();
    const first = escalated(streak);
    const late = first + REPORT_INTERVAL_MS + 70_000;

    streak.fail(late);
    expect(streak.shouldEscalate(late)).toBe(true);

    streak.fail(first + 2 * REPORT_INTERVAL_MS);
    expect(streak.shouldEscalate(first + 2 * REPORT_INTERVAL_MS)).toBe(false);
    streak.fail(late + REPORT_INTERVAL_MS);
    expect(streak.shouldEscalate(late + REPORT_INTERVAL_MS)).toBe(true);
  });

  it("does not carry a report into the next streak", () => {
    // The next streak is a new outage. It reports on its own count and age, however soon
    // after the last report it starts.
    const streak = createFailureStreak();
    const first = escalated(streak);
    expect(streak.succeed(first + ESCALATE_AFTER_MS)).toBe(3);

    const start = first + ESCALATE_AFTER_MS + POLL_MS;
    streak.fail(start);
    streak.fail(start + POLL_MS);
    streak.fail(start + ESCALATE_AFTER_MS);

    expect(start + ESCALATE_AFTER_MS - first).toBeLessThan(REPORT_INTERVAL_MS);
    expect(streak.shouldEscalate(start + ESCALATE_AFTER_MS)).toBe(true);
  });
});

describe("dbConnectionStreak — one dropped-connection streak for the process", () => {
  // The poll loop and the deletion drain both add to this one streak, so a connection that
  // drops under either is one run of failures, reported once under one fingerprint. Each
  // test imports the module afresh, so the process-wide count starts at zero and none of it
  // leaks into another test.
  const POLL_MS = 2000;

  async function freshModule(): Promise<typeof import("../db-transient.ts")> {
    vi.resetModules();
    return import("../db-transient.ts");
  }

  it("is the same streak for every importer", async () => {
    const mod = await freshModule();
    const again = await import("../db-transient.ts");

    expect(again.dbConnectionStreak).toBe(mod.dbConnectionStreak);
    mod.dbConnectionStreak.fail(0);
    expect(again.dbConnectionStreak.fail(POLL_MS)).toBe(2);
  });

  it("counts failures from different sites as one streak", async () => {
    // The loop drops a connection at 0 and 40 s, the drain at 20 s. Neither site alone has
    // three failures, but together they do, over 40 s, with no quiet 30 s between them.
    const { dbConnectionStreak: streak } = await freshModule();
    streak.fail(0); // poll loop
    streak.succeed(2 * POLL_MS);
    streak.fail(20_000); // deletion drain, on a pass whose queue reads succeeded
    streak.succeed(20_000); // the loop's clean end of that same pass
    streak.fail(40_000); // poll loop

    expect(streak.shouldEscalate(40_000)).toBe(true);
  });

  it("stays open on a pass whose drain dropped the connection, although the queue reads were clean", async () => {
    // The loop ends every pass that reached its end with succeed(). A drain failure earlier
    // in that pass has just set the last failure to now, so that pass cannot end the streak,
    // even when it comes ESCALATE_AFTER_MS after the failure before it.
    const { dbConnectionStreak: streak } = await freshModule();
    streak.fail(0);
    streak.fail(POLL_MS);
    streak.fail(2 * POLL_MS);
    const pass = 2 * POLL_MS + ESCALATE_AFTER_MS;

    streak.fail(pass);
    expect(streak.succeed(pass)).toBe(0);
    expect(streak.succeed(pass + ESCALATE_AFTER_MS)).toBe(4);
  });
});
