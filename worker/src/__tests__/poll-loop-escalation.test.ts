import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DB_CONNECTION_FINGERPRINT,
  ESCALATE_AFTER_MS,
  REPORT_INTERVAL_MS,
} from "../db-transient.ts";

// How runLoop reports a run of failed passes (GOO-756). Every pass reads the transcription
// queue first, so when the database is down that read is what throws, the pass ends there,
// and the deletion drain never gets a turn. A dropped connection under either one adds to
// the process's one dropped-connection streak (db-transient.ts); any other loop error adds to
// the loop's own.
//
// Handles come from vi.hoisted because each test re-imports worker.ts after
// vi.resetModules() (its `stopped` flag is module state, and so is the dropped-connection
// streak in db-transient.ts, which the re-import starts afresh). resetModules re-runs the
// mock factories, so a statically imported `vi.mocked(readJobs)` would be a different
// instance from the one the fresh worker.ts calls. Returning the same hoisted handles from
// every factory run keeps them one object.
const h = vi.hoisted(() => ({
  readJobs: vi.fn(),
  countBlockedDeletions: vi.fn(),
  captureError: vi.fn(),
  stop: { fn: () => {} },
}));

// The surface worker-concurrency.test.ts mocks, plus the two bindings runLoop reaches that
// the drains alone do not.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  retireMessage: vi.fn(async () => {}),
  entryOwners: vi.fn(async () => new Map<string, string>()),
  failEntryAndJob: vi.fn(async () => true),
  getEntryAudio: vi.fn(async () => null),
  getJobStatus: vi.fn(async () => "running"),
  readJobs: h.readJobs,
  readSeedJobs: vi.fn(async () => []),
  readResynthesisJobs: vi.fn(async () => []),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  parkWithdrawnMessage: vi.fn(async () => {}),
  countBlockedDeletions: h.countBlockedDeletions,
  markDeletionErased: vi.fn(async () => {}),
  admitVendorErasureKinds: vi.fn(async () => 0),
  analyticsIdsOwned: vi.fn(async () => false),
  markDeletionCovered: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  recordDeletionFailure: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  findStrandedCompletions: vi.fn(async () => []),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../pipeline.ts", () => ({
  processEntry: vi.fn(async () => ({ status: "done" })),
  processPostEnrichment: vi.fn(async () => ({ status: "done" })),
  processTranscription: vi.fn(async () => ({ status: "done" })),
}));
vi.mock("../stages/seed-prompts.ts", () => ({
  processSeed: vi.fn(async () => {}),
}));
// The deletion drain runs for real, adding to the same dropped-connection streak the loop
// does, so a test can watch one outage cross both. Only its providers are stubbed.
vi.mock("../storage.ts", () => ({
  isStorageConfigured: vi.fn(() => true),
  eraseStorageObject: vi.fn(async () => {}),
}));
vi.mock("../assemblyai.ts", () => ({
  eraseTranscript: vi.fn(async () => {}),
}));
vi.mock("../withdrawalGate.ts", () => ({
  collectionGate: vi.fn(),
  confirmEnforcedCollectionWithdrawals: vi.fn(async () => 0),
}));
vi.mock("../sentry.ts", () => ({ captureError: h.captureError }));
// GOO-1048: the owed-resynthesis sweep runs every pass; it never throws and is not under test here.
vi.mock("../resynthesisOwed.ts", () => ({ sweepOwedResynthesis: vi.fn(async () => 0) }));
// GOO-1170: clock-paced and never throws, like the two sweeps around it; its own tests cover it.
vi.mock("../dead-prefix-sweep.ts", () => ({ sweepDeadPrefixes: vi.fn(async () => 0) }));
// GOO-1031: the rename_propagation drain and its sweep, likewise not under test here.
vi.mock("../rename-propagation.ts", () => ({
  drainRenamePropagation: vi.fn(async () => 0),
  sweepStrandedNameEvents: vi.fn(async () => 0),
}));

/**
 * The idle sleep between passes, pinned into the environment before each import of
 * worker.ts. config.ts reads IDLE_POLL_MS at import and this file advances fake time by a
 * fixed step per pass, so a shell or runner with IDLE_POLL_MS set would otherwise leave the
 * loop asleep past the advance, and every test would hang to its timeout.
 */
const IDLE_POLL_MS = 2000;

/**
 * Failed passes, one idle sleep apart, until the streak is ESCALATE_AFTER_MS old: the first
 * fails at 0 and this one at ESCALATE_AFTER_MS. Every pass here reads nothing, so each one
 * sleeps, and pass i starts at i * IDLE_POLL_MS.
 */
const PASSES_TO_ESCALATE = Math.ceil(ESCALATE_AFTER_MS / IDLE_POLL_MS) + 1;

/** Clean passes after a streak's last failure until the pass that ends it. */
const PASSES_TO_END_STREAK = ESCALATE_AFTER_MS / IDLE_POLL_MS;

/** The fingerprint for a loop that is stuck on anything but a dropped connection. */
const POLL_LOOP_FINGERPRINT = ["worker-poll-loop-failing"];

/** The two recovery lines, one per streak, each followed by the count and "failed passes". */
const CONNECTION_RECOVERED = "worker: database connection recovered after a streak of";
const LOOP_RECOVERED = "worker: poll loop recovered after a streak of";

function reset(): Error & { code: string } {
  return Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
    errno: -104,
    syscall: "read",
  });
}

/** The other half of a refused outage on the real pool: a write to a socket already closed. */
function brokenPipe(): Error & { code: string } {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
}

/** Supavisor's FATAL for a checkout it could not serve, as a new connection reports it. */
function poolerFatal(): Error & { code: string } {
  return Object.assign(new Error("(ECHECKOUTTIMEOUT) unable to check out connection from the pool"), {
    code: "XX000",
    severity_local: "FATAL",
  });
}

/** The same outage on a connection that was already open: postgres.js's own code. */
function closed(): Error & { code: string } {
  return Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:6543"), { code: "CONNECTION_CLOSED" });
}

/** A failure that is the query's fault, not the connection's: a missing grant. */
function denied(): Error & { code: string } {
  return Object.assign(new Error("permission denied for function read"), { code: "42501" });
}

/**
 * One pass of the loop:
 * - `ok` reads the three queues and runs the deletion drain, all cleanly.
 * - `reset` and `denied` fail the pass's first queue read, with a dropped connection or a
 *   refused query, so the pass reads nothing more and the drain does not run.
 * - `drainReset` reads the queues cleanly, then the drain's first query drops its connection.
 */
type Pass = "ok" | "reset" | "brokenPipe" | "poolerFatal" | "closed" | "denied" | "drainReset";

const READ_FAILURES: Partial<Record<Pass, () => Error>> = { reset, brokenPipe, poolerFatal, closed, denied };

function repeat(times: number, passes: readonly Pass[]): Pass[] {
  return Array.from({ length: times }, () => passes).flat();
}

/**
 * Script whole passes, one idle sleep apart, and stop the loop from inside the last one.
 * A failed read ends its pass after one readJobs call; any other pass makes three (the
 * transcription, entry-pipeline and post-enrichment queues) and then runs the drain, which
 * calls countBlockedDeletions once.
 */
function scriptPasses(passes: readonly Pass[]): void {
  const readErrors = new Map<number, () => Error>();
  const drainResets = new Set<number>();
  let reads = 0;
  let drains = 0;
  let lastPassFirstRead = 1;
  for (const pass of passes) {
    lastPassFirstRead = reads + 1;
    const failure = READ_FAILURES[pass];
    if (failure) {
      reads += 1;
      readErrors.set(reads, failure);
      continue;
    }
    reads += 3;
    drains += 1;
    if (pass === "drainReset") drainResets.add(drains);
  }
  let readCalls = 0;
  h.readJobs.mockImplementation(async () => {
    readCalls += 1;
    if (readCalls === lastPassFirstRead) h.stop.fn();
    const error = readErrors.get(readCalls);
    if (error) throw error();
    return [];
  });
  let drainCalls = 0;
  h.countBlockedDeletions.mockImplementation(async () => {
    drainCalls += 1;
    if (drainResets.has(drainCalls)) throw reset();
    return 0;
  });
}

/** When each captureError call happened, in ms from the loop's first pass. */
let sentAt: number[] = [];

/** Run the loop to its stop, letting each idle sleep elapse on fake time. */
async function runPasses(passes: readonly Pass[]): Promise<void> {
  scriptPasses(passes);
  vi.resetModules();
  const w = await import("../worker.ts");
  h.stop.fn = w.stop;
  const start = Date.now();
  sentAt = [];
  h.captureError.mockImplementation(() => {
    sentAt.push(Date.now() - start);
  });
  const loop = w.runLoop();
  await vi.advanceTimersByTimeAsync((passes.length + 1) * IDLE_POLL_MS);
  await loop;
}

/** Every recovery line the loop logged, in order, with all its arguments. */
function recoveries(): unknown[][] {
  return vi
    .mocked(console.log)
    .mock.calls.filter((args) => typeof args[0] === "string" && args[0].includes("recovered"));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.readJobs.mockReset();
  h.countBlockedDeletions.mockReset();
  h.captureError.mockReset();
  vi.stubEnv("IDLE_POLL_MS", String(IDLE_POLL_MS));
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runLoop — failed passes", () => {
  it("drains rename_propagation and sweeps stranded name events on every clean pass (GOO-1031)", async () => {
    const renames = await import("../rename-propagation.ts");
    vi.mocked(renames.drainRenamePropagation).mockClear();
    vi.mocked(renames.sweepStrandedNameEvents).mockClear();
    await runPasses(repeat(3, ["ok"]));
    expect(renames.drainRenamePropagation).toHaveBeenCalledTimes(3);
    expect(renames.sweepStrandedNameEvents).toHaveBeenCalledTimes(3);
  });

  it("reports once when passes have kept failing for ESCALATE_AFTER_MS", async () => {
    await runPasses(repeat(PASSES_TO_ESCALATE, ["reset"]));

    expect(h.readJobs).toHaveBeenCalledTimes(PASSES_TO_ESCALATE);
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ECONNRESET" }),
      { flow: "pollLoop", db_transient: "true", streak: String(PASSES_TO_ESCALATE) },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
    expect(sentAt).toEqual([ESCALATE_AFTER_MS]);
  });

  it("keeps a refused outage one streak when its passes fail with ECONNRESET and EPIPE in turn", async () => {
    await runPasses(repeat(PASSES_TO_ESCALATE / 2, ["reset", "brokenPipe"]));

    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError.mock.calls[0]?.[3]).toEqual(DB_CONNECTION_FINGERPRINT);
  });

  it("keeps an outage behind the pooler one streak when it answers with its own FATAL", async () => {
    // Open sockets report CONNECTION_CLOSED; new ones report Supavisor's FATAL XX000.
    await runPasses(repeat(PASSES_TO_ESCALATE / 2, ["closed", "poolerFatal"]));

    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError.mock.calls[0]?.[3]).toEqual(DB_CONNECTION_FINGERPRINT);
  });

  it("reports a loop stuck on a query error under its own fingerprint", async () => {
    // Not a dropped connection: every pass is refused the same way, so the loop is stuck
    // just as surely, but the event says so and does not join the connection issue.
    await runPasses(repeat(PASSES_TO_ESCALATE, ["denied"]));

    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "42501" }),
      { flow: "pollLoop", db_transient: "false", streak: String(PASSES_TO_ESCALATE) },
      "error",
      POLL_LOOP_FINGERPRINT,
    );
  });

  it("stays console-only while the failing streak is younger than ESCALATE_AFTER_MS", async () => {
    // Well past three failed passes, one sleep short of the window.
    await runPasses(repeat(PASSES_TO_ESCALATE - 1, ["reset"]));

    expect(h.readJobs).toHaveBeenCalledTimes(PASSES_TO_ESCALATE - 1);
    expect(h.captureError).not.toHaveBeenCalled();
  });

  it("sends nothing for a pool's worth of dead sockets that then heals", async () => {
    // postgres.js spreads queries across its pool and keeps every socket open, so one
    // network event that killed four pooled sockets fails the first read of four passes in
    // a row, one dead socket each, and then the pool has replaced them all.
    await runPasses([...repeat(4, ["reset"]), "ok"]);

    expect(h.readJobs).toHaveBeenCalledTimes(7);
    expect(h.captureError).not.toHaveBeenCalled();
  });

  it("stays console-only for a single failed pass", async () => {
    await runPasses(["reset", "ok"]);

    expect(h.readJobs).toHaveBeenCalledTimes(4);
    expect(h.captureError).not.toHaveBeenCalled();
  });

  it("does not report again inside REPORT_INTERVAL_MS while the same outage continues", async () => {
    await runPasses(repeat(PASSES_TO_ESCALATE + 5, ["reset"]));

    expect(h.readJobs).toHaveBeenCalledTimes(PASSES_TO_ESCALATE + 5);
    expect(h.captureError).toHaveBeenCalledTimes(1);
  });

  it("reports a flapping outage, although a clean pass follows every run of failures", async () => {
    // A crash-looping pooler: down for 20 s (ten passes), up for two. No run of failures
    // reaches ESCALATE_AFTER_MS on its own, and each is followed by a clean pass, so a
    // streak that ended on any clean pass would never report this. It lasts two minutes,
    // well inside REPORT_INTERVAL_MS, so it reports once.
    await runPasses(repeat(5, [...repeat(10, ["reset"]), "ok", "ok"]));

    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ECONNRESET" }),
      expect.objectContaining({ flow: "pollLoop", db_transient: "true" }),
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
  });

  it("does not re-arm on one clean pass in the middle of an outage", async () => {
    const outage = repeat(PASSES_TO_ESCALATE, ["reset"]);

    await runPasses([...outage, "ok", ...outage]);

    expect(h.captureError).toHaveBeenCalledTimes(1);
  });

  it("reports a second outage after ESCALATE_AFTER_MS of clean passes", async () => {
    const outage = repeat(PASSES_TO_ESCALATE, ["reset"]);

    await runPasses([...outage, ...repeat(PASSES_TO_END_STREAK, ["ok"]), ...outage]);

    expect(h.captureError).toHaveBeenCalledTimes(2);
    expect(recoveries()).toEqual([[CONNECTION_RECOVERED, PASSES_TO_ESCALATE, "failed passes"]]);
  });
});

describe("runLoop — an outage that stays open is reported again", () => {
  it("sends the first escalation and then one per REPORT_INTERVAL_MS through a 20-minute flap", async () => {
    // One pass in ten drops its connection, for 20 minutes: a failure every 20 s, never 30
    // quiet seconds, so it is one streak throughout. The third failure, at 40 s, is the
    // first with both the count and the age. After that the streak reports again on the
    // first failure REPORT_INTERVAL_MS after its last report: at 640 s, a failure, since
    // 600 s is a whole number of 20 s steps. The next would be at 1240 s, after the flap's
    // last failure at 1180 s. Then clean passes end the streak.
    const FAILURE_EVERY_MS = 10 * IDLE_POLL_MS;
    const FLAP_FAILURES = 60;
    const flap = repeat(FLAP_FAILURES, ["reset", ...repeat(9, ["ok"])]);
    const firstReport = 2 * FAILURE_EVERY_MS;
    const lastFailure = (FLAP_FAILURES - 1) * FAILURE_EVERY_MS;

    await runPasses([...flap, ...repeat(PASSES_TO_END_STREAK, ["ok"])]);

    expect(sentAt).toEqual([firstReport, firstReport + REPORT_INTERVAL_MS]);
    expect(sentAt).toHaveLength(1 + Math.floor((lastFailure - firstReport) / REPORT_INTERVAL_MS));
    const streakAt = (ms: number) => String(ms / FAILURE_EVERY_MS + 1);
    expect(h.captureError.mock.calls).toEqual(
      sentAt.map((ms) => [
        expect.objectContaining({ code: "ECONNRESET" }),
        { flow: "pollLoop", db_transient: "true", streak: streakAt(ms) },
        "error",
        DB_CONNECTION_FINGERPRINT,
      ]),
    );
    expect(recoveries()).toEqual([[CONNECTION_RECOVERED, FLAP_FAILURES, "failed passes"]]);
  });
});

describe("runLoop — a dropped connection and a query error are separate streaks", () => {
  it("reports a switch to a query error after its own window, though the connection streak already reported", async () => {
    // The pooler comes back, but the queue read is refused: a new problem. It gets its own
    // streak, its own 30 s and its own issue, instead of hiding inside the outage that the
    // first event already reported.
    await runPasses([
      ...repeat(PASSES_TO_ESCALATE, ["reset"]),
      ...repeat(PASSES_TO_ESCALATE, ["denied"]),
    ]);

    expect(h.captureError).toHaveBeenCalledTimes(2);
    expect(h.captureError).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ code: "ECONNRESET" }),
      { flow: "pollLoop", db_transient: "true", streak: String(PASSES_TO_ESCALATE) },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
    expect(h.captureError).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ code: "42501" }),
      { flow: "pollLoop", db_transient: "false", streak: String(PASSES_TO_ESCALATE) },
      "error",
      POLL_LOOP_FINGERPRINT,
    );
    const denialsStart = PASSES_TO_ESCALATE * IDLE_POLL_MS;
    expect(sentAt).toEqual([ESCALATE_AFTER_MS, denialsStart + ESCALATE_AFTER_MS]);
  });
});

describe("runLoop and the deletion drain — one dropped-connection streak", () => {
  it("counts an outage that crosses both sites as one streak, with one event", async () => {
    // The drain drops its connection on the first two passes while the queue reads succeed.
    // Then the reads drop too, which skips the drain, and the loop reports once the streak
    // is ESCALATE_AFTER_MS old: 2 drain failures and 14 loop failures by then. When the
    // reads come back the drain fails a third time; that is the same streak, reported six
    // seconds ago, so it adds a log line and no event.
    await runPasses([
      "drainReset",
      "drainReset",
      ...repeat(PASSES_TO_ESCALATE, ["reset"]),
      "drainReset",
    ]);

    expect(h.countBlockedDeletions).toHaveBeenCalledTimes(3);
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ECONNRESET" }),
      { flow: "pollLoop", db_transient: "true", streak: String(PASSES_TO_ESCALATE) },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
    expect(sentAt).toEqual([ESCALATE_AFTER_MS]);
  });

  it("reports failures that alternate between the loop and the drain", async () => {
    // The loop drops a connection every 40 s and the drain every 40 s, 20 s later. Each
    // site alone goes 40 s between failures, long enough to end a streak of its own and
    // never reach three. Together it is one failure every 20 s, one streak, reported at 40 s.
    const cycle: Pass[] = ["reset", ...repeat(9, ["ok"]), "drainReset", ...repeat(9, ["ok"])];

    await runPasses(repeat(4, cycle));

    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ECONNRESET" }),
      { flow: "pollLoop", db_transient: "true", streak: "3" },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
    expect(sentAt).toEqual([2 * 10 * IDLE_POLL_MS]);
  });

  it("does not end the streak on a pass whose drain dropped its connection", async () => {
    // Three failed reads, then clean passes up to the one that would end the streak,
    // ESCALATE_AFTER_MS after the last failure. Its queue reads succeed, but its drain drops
    // the connection, so the pass's clean end comes after a failure at the same moment and
    // cannot end anything. The streak goes on to four failures over 34 s, which the drain
    // reports, and ends ESCALATE_AFTER_MS after that.
    const firstBlip = repeat(3, ["reset"]);
    const quiet = repeat(PASSES_TO_END_STREAK - 1, ["ok"]);
    const drainFailsAt = (firstBlip.length + quiet.length) * IDLE_POLL_MS;

    await runPasses([
      ...firstBlip,
      ...quiet,
      "drainReset",
      ...repeat(PASSES_TO_END_STREAK, ["ok"]),
    ]);

    expect(drainFailsAt - 2 * IDLE_POLL_MS).toBe(ESCALATE_AFTER_MS);
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ECONNRESET" }),
      { flow: "drainDeletionRegister", db_transient: "true", streak: "4" },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
    expect(sentAt).toEqual([drainFailsAt]);
    expect(recoveries()).toEqual([[CONNECTION_RECOVERED, 4, "failed passes"]]);
  });
});

describe("runLoop — the recovery line", () => {
  it("logs one line per streak that ends, with its count, for two blips", async () => {
    // Together the blips would be old and long enough; the clean passes between them end
    // the first streak, so each is judged alone and neither reports. The first ends 30 s
    // after its last failure; the second is still open when the loop stops.
    const blip = repeat(4, ["reset"]);

    await runPasses([...blip, ...repeat(PASSES_TO_END_STREAK + 1, ["ok"]), ...blip, "ok"]);

    expect(h.captureError).not.toHaveBeenCalled();
    expect(recoveries()).toEqual([[CONNECTION_RECOVERED, 4, "failed passes"]]);
  });

  it("logs a streak of one failed pass once, when it ends", async () => {
    await runPasses(["reset", ...repeat(PASSES_TO_END_STREAK, ["ok"])]);

    expect(recoveries()).toEqual([[CONNECTION_RECOVERED, 1, "failed passes"]]);
  });

  it("logs the end of a query-error streak as the loop's own recovery", async () => {
    await runPasses([...repeat(2, ["denied"]), ...repeat(PASSES_TO_END_STREAK, ["ok"])]);

    expect(h.captureError).not.toHaveBeenCalled();
    expect(recoveries()).toEqual([[LOOP_RECOVERED, 2, "failed passes"]]);
  });

  it("logs nothing while no streak is open", async () => {
    await runPasses(repeat(PASSES_TO_END_STREAK + 5, ["ok"]));

    expect(recoveries()).toEqual([]);
  });
});
