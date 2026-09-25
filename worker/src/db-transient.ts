import { codeOf } from "./stage-health.ts";

/**
 * Telling a dropped database connection apart from a failing query (GOO-756).
 *
 * On 2026-09-25 the network path between the worker and Supavisor reset one pooled socket
 * while the deletion drain's read was in flight on it. postgres.js rejected that query with
 * the raw Node error, reconnected on the next one, and the pass after it succeeded about two
 * seconds later. Nothing was lost and no row was touched, but the drain reported the reset
 * like any other failure, and the Sentry rules turned that first event into two Urgent
 * Linear tickets.
 *
 * Retrying the query is not the answer. pgmq.read leases messages and bumps read_ct, and
 * recordDeletionFailure runs `attempts = attempts + 1`; a reset that lands after the commit
 * would apply either one twice. The poll loop already retries: every pass re-reads from the
 * database, and postgres.js opens a fresh connection for it.
 *
 * So a one-off drop is logged, not reported, and only a run of them is. That needs two
 * things: a way to recognise a drop from the error, and a streak that knows how many passes
 * have failed with no quiet spell between them, and for how long. There is one such streak
 * for the process (dbConnectionStreak below): the poll loop and the deletion drain both add
 * to it, because a connection that drops under one of them is dropping under both.
 */

/**
 * Error codes that mean the connection went away under the query, not that the query was
 * wrong. Keyed on `code`, like SCHEMA_ERROR_CODES in stage-health.ts, because postgres.js
 * sets it on every error it passes on and the message is not stable.
 */
export const TRANSIENT_CONNECTION_CODES = new Set([
  // Node socket errors. postgres.js passes these through unchanged, so `code` is Node's.
  "ECONNRESET", // the peer or something on the path reset the socket (GOO-756 exactly)
  "EPIPE", // a write to a socket the other side had already closed
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EAI_AGAIN", // a DNS lookup that failed for now
  // Raised by postgres.js itself (src/errors.js).
  "CONNECTION_CLOSED", // closed cleanly with this query still in flight
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
  "CONNECTION_ENDED", // queried after sql.end(), e.g. during shutdown
  // SQLSTATEs for a server session that ended.
  "57P01", // admin_shutdown: the backend was terminated
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now: the server is starting up or shutting down
  "08000", // connection_exception
  "08003", // connection_does_not_exist
  "08006", // connection_failure
]);

/**
 * Whether this failure is the connection dropping rather than the query failing.
 *
 * Anything without a recognised code is not transient. That is the safe direction: being
 * wrong here only means an error is reported as it was before this existed. A statement
 * timeout (57014) is deliberately left out, since the session is alive and the query was too
 * slow, which is worth a report every time.
 */
export function isTransientConnectionError(err: unknown): boolean {
  const code = codeOf(err);
  if (code === null) return false;
  return TRANSIENT_CONNECTION_CODES.has(code) || isPoolerFatal(err, code);
}

/**
 * Supavisor's own FATAL for a checkout it could not serve: ECHECKOUTTIMEOUT, EDBHANDLEREXITED and
 * the like, sent for a hung or overloaded Postgres or an exhausted pool, with SQLSTATE XX000 and
 * the socket closed after it. postgres.js reports that as CONNECTION_CLOSED on a connection that
 * was already open, but with the FATAL's own code on a new one, so without this one outage behind
 * the pooler would count as two kinds of failure. postgres.js puts the S field in severity_local.
 * An XX000 at any other severity left the session open, and stays a query failure.
 */
function isPoolerFatal(err: unknown, code: string): boolean {
  return code === "XX000" && (err as { severity_local?: unknown }).severity_local === "FATAL";
}

/**
 * The fewest failures a streak must hold before its first event is sent. Not enough on its
 * own: see ESCALATE_AFTER_MS.
 *
 * Counting works here where stage-health.ts rejected it for stage failures. That rejection
 * was about sparse traffic: four entries in five days never reach a count before Cloud Run
 * recycles the instance. The poll loop runs every two seconds whatever the traffic.
 */
export const FAILURES_TO_ESCALATE = 3;

/**
 * How long a streak must have lasted, from its first failure, before its first event is sent,
 * and how long it must then go without a failure before it is over.
 *
 * It must outlast a full pool's worth of failed passes. postgres.js hands queries to its
 * pooled sockets in turn (db.ts: max 5) and keeps each one open between passes, so one
 * network event can kill all of them at once. Each pass's first query then lands on a dead
 * socket and fails, and only that socket is replaced, so the one event fails up to five
 * passes in a row: 5 x the 2 s idle poll, plus a connect backoff each, about ten seconds with
 * the database fine throughout. A count of three alone is reached in four. Thirty seconds
 * clears a whole pool with room for a slow reconnect, and a real outage still reports within
 * a minute. The count still matters when passes are slow: two that each wait out a 30 s
 * connect timeout are already older than this.
 *
 * A clean pass does not end a streak by itself. A pooler that is down for 20 s and up for 3,
 * or that resets one query in ten, lets a pass through between failures; a streak that ended
 * on every clean pass never grew old enough to report, and a database that failed nine
 * passes in ten sent nothing. So a streak is over only when a clean pass comes this long
 * after its last failure, and the blip that heals is still quiet: its failures all fall
 * within ten seconds, and thirty clean seconds later the streak has ended unreported.
 */
export const ESCALATE_AFTER_MS = 30_000;

/**
 * How often a streak that has escalated escalates again while it stays open.
 *
 * A streak can stay open for hours: a pooler that resets one query in ten never gives it the
 * 30 quiet seconds that end it. One event at its start and then silence would leave an issue
 * whose last event says nothing about whether it is still going on. Each repeat carries the
 * same fingerprint, so it adds to the one issue (or re-opens it, if someone resolved it while
 * the outage went on) rather than starting another. Ten minutes keeps that to six events an
 * hour for a streak, however fast the loop fails.
 */
export const REPORT_INTERVAL_MS = 10 * 60_000;

/**
 * The Sentry fingerprint for every escalation of a dropped connection, from the poll loop
 * and the deletion drain alike. Both add to the one streak, and the event groups under this
 * whichever query was in flight, so an outage is one issue: the first event of a new issue
 * is what fires the Linear rules. The `flow` tag says which site reported.
 */
export const DB_CONNECTION_FINGERPRINT: readonly string[] = ["worker-db-connection-failing"];

/**
 * A run of failures and when the first and last of them happened, held in a closure. Every
 * method that reads the clock takes the time as an optional argument, for tests; callers
 * leave it out and get Date.now().
 */
export interface FailureStreak {
  /**
   * Record a failure and return the streak's count. The first failure after a streak has
   * ended starts a new one, with its own clock and its own escalation.
   */
  fail(nowMs?: number): number;
  /**
   * Whether to report the streak now. True on the first call where it holds at least
   * FAILURES_TO_ESCALATE failures and is ESCALATE_AFTER_MS old, and after that on the first
   * call REPORT_INTERVAL_MS after the last time it was true, for as long as the streak stays
   * open.
   */
  shouldEscalate(nowMs?: number): boolean;
  /**
   * Record a clean pass. If the streak's last failure is ESCALATE_AFTER_MS old, the streak is
   * over: this returns its count, once, and the next failure starts afresh. Otherwise it
   * returns 0 and the streak stays open, however many clean passes it has seen.
   */
  succeed(nowMs?: number): number;
}

export function createFailureStreak(): FailureStreak {
  let count = 0;
  // Null between streaks, so the first failure of the next one starts a fresh clock.
  let firstFailedAt: number | null = null;
  let lastFailedAt: number | null = null;
  // Null until the streak first escalates, and again once it has ended.
  let reportedAt: number | null = null;
  return {
    fail(nowMs = Date.now()) {
      firstFailedAt ??= nowMs;
      lastFailedAt = nowMs;
      count += 1;
      return count;
    },
    shouldEscalate(nowMs = Date.now()) {
      if (firstFailedAt === null || count < FAILURES_TO_ESCALATE) return false;
      if (nowMs - firstFailedAt < ESCALATE_AFTER_MS) return false;
      if (reportedAt !== null && nowMs - reportedAt < REPORT_INTERVAL_MS) return false;
      reportedAt = nowMs;
      return true;
    },
    succeed(nowMs = Date.now()) {
      // Only a clean pass ends a streak, never the clock alone. A pass that waited out a
      // connect timeout, or a drain the loop skipped, can leave a longer gap than this with
      // no sign that the database came back.
      if (lastFailedAt === null || nowMs - lastFailedAt < ESCALATE_AFTER_MS) return 0;
      const ended = count;
      count = 0;
      firstFailedAt = null;
      lastFailedAt = null;
      reportedAt = null;
      return ended;
    },
  };
}

/**
 * The process's one dropped-connection streak, for as long as it runs.
 *
 * Two sites add to it. The poll loop calls fail() when a queue read drops its connection,
 * which also skips the drain for that pass, and the deletion drain calls fail() when one of
 * its own queries does, on a pass whose reads went through. A separate streak for each would
 * split one outage in two: a pooler that resets a query every 20 s, sometimes under the loop
 * and sometimes under the drain, leaves each site 40 s between failures, long enough to end
 * a streak of its own every time, and so nothing would ever be reported.
 *
 * Only the poll loop ends it, with succeed() at the end of every pass that got there. A drain
 * failure earlier in that pass has just set the last failure to now, so that pass cannot end
 * the streak. Anything but a dropped connection stays out of it (worker.ts keeps the loop's
 * other failures in a streak of their own, and the drain reports them at once).
 *
 * A test that needs it to start at zero re-imports this module after vi.resetModules().
 */
export const dbConnectionStreak: FailureStreak = createFailureStreak();
