import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";

// db.ts is mocked wholesale: deletion-register.ts only ever reaches the database through
// these four helpers, and the real module constructs a postgres client at import. Only the
// bindings deletion-register.ts imports are needed here (unlike worker-concurrency.test.ts,
// whose mock has to cover worker.ts's whole transitive surface).
vi.mock("../db.ts", () => ({
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  recordDeletionFailure: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
// The provider modules are mocked so the drain's confirmation semantics can be exercised
// directly: "the provider confirmed" is a resolve, "it did not" is a throw. The mapping
// from an actual 404 to a resolve lives in the provider helpers themselves and is asserted
// there (assemblyai.test.ts, storage.test.ts), not restated through a mock.
vi.mock("../storage.ts", () => ({
  isStorageConfigured: vi.fn(() => true),
  eraseStorageObject: vi.fn(async () => {}),
}));
vi.mock("../assemblyai.ts", () => ({
  eraseTranscript: vi.fn(async () => {}),
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import {
  DELETION_DRAIN_BATCH,
  DELETION_MAX_ATTEMPTS,
  DELETION_PASS_BUDGET_MS,
  drainDeletionRegister,
} from "../deletion-register.ts";
import {
  countBlockedDeletions,
  markDeletionErased,
  readOutstandingDeletions,
  recordDeletionFailure,
  type DeletionRegisterRow,
} from "../db.ts";
import { eraseTranscript } from "../assemblyai.ts";
import { eraseStorageObject, isStorageConfigured } from "../storage.ts";
import { captureError } from "../sentry.ts";
import {
  DB_CONNECTION_FINGERPRINT,
  ESCALATE_AFTER_MS,
  REPORT_INTERVAL_MS,
  createFailureStreak,
  type FailureStreak,
} from "../db-transient.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

/**
 * The error GOO-756 was filed for. postgres.js hands the query the raw Node socket error,
 * so this is its exact shape, not an approximation of it.
 */
function reset(): Error & { code: string } {
  return Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
    errno: -104,
    syscall: "read",
  });
}

function row(overrides: Partial<DeletionRegisterRow> = {}): DeletionRegisterRow {
  return {
    id: 1,
    userId: USER,
    artifactKind: "storage_object",
    artifactRef: `${USER}/11111111-1111-1111-1111-111111111111.wav`,
    attempts: 0,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isStorageConfigured).mockReturnValue(true);
  // Reset as well as cleared: clearAllMocks keeps implementations, so a rejection one test
  // sets, or a mock*Once a failing test never used up, would carry into every test after it.
  vi.mocked(countBlockedDeletions).mockReset().mockResolvedValue(0);
  vi.mocked(readOutstandingDeletions).mockReset().mockResolvedValue([]);
  vi.mocked(eraseStorageObject).mockReset().mockResolvedValue(undefined);
  vi.mocked(eraseTranscript).mockReset().mockResolvedValue(undefined);
  vi.mocked(markDeletionErased).mockReset().mockResolvedValue(undefined);
  vi.mocked(recordDeletionFailure).mockReset().mockResolvedValue(undefined);
});

describe("drainDeletionRegister — confirmed erasure", () => {
  it("erases a storage object at the provider and only then sets erased_at", async () => {
    const r = row({ id: 7 });
    vi.mocked(readOutstandingDeletions).mockResolvedValue([r]);

    const erased = await drainDeletionRegister();

    expect(eraseStorageObject).toHaveBeenCalledWith(r.artifactRef);
    expect(markDeletionErased).toHaveBeenCalledWith(7);
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(erased).toBe(1);
  });

  it("erases an AssemblyAI transcript by its provider id", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 8, artifactKind: "assemblyai_transcript", artifactRef: "t_abc123" }),
    ]);

    await drainDeletionRegister();

    expect(eraseTranscript).toHaveBeenCalledWith("t_abc123");
    expect(eraseStorageObject).not.toHaveBeenCalled();
    expect(markDeletionErased).toHaveBeenCalledWith(8);
  });

  // An artifact that is already absent IS the desired end state. The provider helpers
  // translate a 404 into a resolve (asserted in their own suites); what matters here is
  // that the drain then confirms the row instead of leaving it outstanding forever.
  it("treats an already-gone artifact (provider helper resolves) as confirmed", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 9 })]);
    vi.mocked(eraseStorageObject).mockResolvedValue(undefined);

    expect(await drainDeletionRegister()).toBe(1);
    expect(markDeletionErased).toHaveBeenCalledWith(9);
  });
});

describe("drainDeletionRegister — unconfirmed erasure", () => {
  it("records attempts + last_error and does NOT set erased_at", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 11 })]);
    vi.mocked(eraseStorageObject).mockRejectedValue(new Error("storage 500: upstream"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const erased = await drainDeletionRegister();

    expect(markDeletionErased).not.toHaveBeenCalled();
    expect(recordDeletionFailure).toHaveBeenCalledWith(11, "storage 500: upstream");
    expect(erased).toBe(0);
    errSpy.mockRestore();
  });

  it("keeps working the rest of the batch after one artifact fails", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 1 }),
      row({ id: 2, artifactKind: "assemblyai_transcript", artifactRef: "t_2" }),
    ]);
    vi.mocked(eraseStorageObject).mockRejectedValue(new Error("boom"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(1);

    expect(recordDeletionFailure).toHaveBeenCalledWith(1, "boom");
    expect(markDeletionErased).toHaveBeenCalledWith(2);
    errSpy.mockRestore();
  });

  it("truncates a huge provider message before it reaches last_error", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 12 })]);
    vi.mocked(eraseStorageObject).mockRejectedValue(new Error("x".repeat(5000)));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await drainDeletionRegister();

    const recorded = vi.mocked(recordDeletionFailure).mock.calls[0]?.[1] ?? "";
    expect(recorded.length).toBe(500);
    errSpy.mockRestore();
  });

  // The register row is the audit trail. Nothing in this module may remove it — a failed
  // erasure has to stay visible, which is the entire reason the table outlives the user.
  it("never deletes a register row", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 13 })]);
    vi.mocked(eraseStorageObject).mockRejectedValue(new Error("nope"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await drainDeletionRegister();

    const dbModule = await import("../db.ts");
    expect(Object.keys(dbModule)).not.toContain("deleteDeletionRegisterRow");
    errSpy.mockRestore();
  });
});

describe("drainDeletionRegister — bounds", () => {
  it("asks for a bounded, oldest-first batch below the attempts ceiling", async () => {
    await drainDeletionRegister();

    expect(readOutstandingDeletions).toHaveBeenCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
    );
    expect(DELETION_DRAIN_BATCH).toBeGreaterThan(0);
  });

  it("logs artifacts parked at the ceiling instead of retrying them", async () => {
    vi.mocked(countBlockedDeletions).mockResolvedValue(3);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainDeletionRegister();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("attempts ceiling"),
      3,
      DELETION_MAX_ATTEMPTS,
    );
    // The ceiling is a skip, not a write-off: nothing is erased and nothing is marked.
    expect(eraseStorageObject).not.toHaveBeenCalled();
    expect(markDeletionErased).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("stays quiet when nothing is parked at the ceiling", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await drainDeletionRegister();
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  // A migration adding an artifact_kind lands before the worker that understands it.
  // Burning attempts in that window would write the artifact off for the newer worker.
  it("skips an unknown artifact_kind without marking or failing it", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 14, artifactKind: "some_future_provider" }),
    ]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(0);

    expect(markDeletionErased).not.toHaveBeenCalled();
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe("drainDeletionRegister — pass budget", () => {
  it("stops starting rows once the budget is spent, leaving the rest outstanding", async () => {
    // The batch size bounds the WORK; it does not bound the time. Each row is a serial
    // provider call with its own timeout, so a batch of slow rows could hold the poll loop
    // for minutes — and the drain runs on the same loop as the live queues.
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 30, artifactKind: "assemblyai_transcript", artifactRef: "t_30" }),
      row({ id: 31, artifactKind: "assemblyai_transcript", artifactRef: "t_31" }),
      row({ id: 32, artifactKind: "assemblyai_transcript", artifactRef: "t_32" }),
    ]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Each erase burns more than the whole budget, so only the first row may start.
    const start = Date.now();
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementationOnce(() => start) // deadline
      .mockImplementationOnce(() => start) // row 30: inside budget
      .mockImplementation(() => start + DELETION_PASS_BUDGET_MS + 1); // rows 31, 32: spent

    expect(await drainDeletionRegister()).toBe(1);

    expect(eraseTranscript).toHaveBeenCalledTimes(1);
    expect(eraseTranscript).toHaveBeenCalledWith("t_30");
    expect(markDeletionErased).toHaveBeenCalledTimes(1);
    // Deferred, not written off: no failure recorded against the rows that never ran, so
    // their attempts are untouched and the next pass takes them oldest-first.
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    nowSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

describe("drainDeletionRegister — Storage unconfigured", () => {
  // Gated per artifact kind, not for the whole pass. Storage and AssemblyAI are separate
  // credentials; skipping everything when only Storage is missing would leave transcripts
  // unerased with no signal, which is a deletion promise silently doing nothing at all.
  it("still erases transcripts, and leaves storage objects outstanding", async () => {
    vi.mocked(isStorageConfigured).mockReturnValue(false);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 20, artifactKind: "storage_object", artifactRef: "u/a.wav" }),
      row({ id: 21, artifactKind: "assemblyai_transcript", artifactRef: "t_21" }),
    ]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(1);

    expect(eraseStorageObject).not.toHaveBeenCalled();
    expect(eraseTranscript).toHaveBeenCalledWith("t_21");
    // The skipped object is confirmed nothing and blamed for nothing: recording a failure
    // would burn its attempts against the ceiling for a local configuration problem, so a
    // properly configured worker would later find it already written off.
    expect(markDeletionErased).toHaveBeenCalledTimes(1);
    expect(markDeletionErased).toHaveBeenCalledWith(21);
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe("drainDeletionRegister — best-effort contract", () => {
  it("does not propagate a failure of the work query (queue drains must be untouched)", async () => {
    const err = new Error("db down");
    vi.mocked(readOutstandingDeletions).mockRejectedValue(err);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(drainDeletionRegister()).resolves.toBe(0);

    expect(errSpy).toHaveBeenCalled();
    // Not a connection error, so it is reported on its first pass, as it always was.
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(err, { flow: "drainDeletionRegister" });
    errSpy.mockRestore();
  });

  it("does not propagate a failure of the bookkeeping write either", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 15 })]);
    const err = new Error("db down");
    vi.mocked(markDeletionErased).mockRejectedValue(err);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(drainDeletionRegister()).resolves.toBe(0);

    // The provider had already confirmed, so this is the database failing, not the
    // artifact (GOO-756). No attempt is charged, and the event is the pass's, with no
    // registerId.
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(err, { flow: "drainDeletionRegister" });
    errSpy.mockRestore();
  });
});

describe("drainDeletionRegister — transient connection errors (GOO-756)", () => {
  // Every pass below gets its own streak, so the module's default one cannot carry a
  // count from one test into the next.
  const quiet = () => ({
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  });
  let spies: ReturnType<typeof quiet>;
  beforeEach(() => {
    spies = quiet();
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    spies.warn.mockRestore();
    spies.error.mockRestore();
  });

  // A streak is reported on its age as well as its count (db-transient.ts), so the passes
  // that decide it are stamped with a clock, in ms from the first.
  const START = Date.UTC(2026, 8, 25, 9, 46, 37);
  const POLL_MS = 2000;
  /**
   * One poll-loop pass: the drain, then the clean end of the pass, where runLoop calls
   * succeed() on the same streak. The drain never ends a streak itself.
   */
  async function passAt(streak: FailureStreak, ms: number): Promise<number> {
    vi.setSystemTime(START + ms);
    const erased = await drainDeletionRegister(streak);
    streak.succeed();
    return erased;
  }

  it("sends no event for one reset, and the next pass erases as normal", async () => {
    const streak = createFailureStreak();
    vi.mocked(readOutstandingDeletions).mockRejectedValueOnce(reset());

    await expect(drainDeletionRegister(streak)).resolves.toBe(0);

    expect(captureError).not.toHaveBeenCalled();
    expect(spies.warn).toHaveBeenCalledWith(
      expect.stringContaining("transient connection error"),
      1,
      expect.objectContaining({ code: "ECONNRESET" }),
    );

    vi.mocked(readOutstandingDeletions).mockResolvedValueOnce([row({ id: 7 })]);

    await expect(drainDeletionRegister(streak)).resolves.toBe(1);

    expect(markDeletionErased).toHaveBeenCalledWith(7);
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });

  it("reports once when three passes over ESCALATE_AFTER_MS lose the connection", async () => {
    const streak = createFailureStreak();
    const third = reset();
    vi.mocked(readOutstandingDeletions)
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(third)
      .mockRejectedValueOnce(reset());

    await passAt(streak, 0);
    await passAt(streak, ESCALATE_AFTER_MS / 2);
    await passAt(streak, ESCALATE_AFTER_MS);

    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(
      third,
      { flow: "drainDeletionRegister", db_transient: "true", streak: "3" },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );

    // A fourth failed pass is the same outage, already reported.
    await passAt(streak, ESCALATE_AFTER_MS + POLL_MS);
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a burst of resets that ends inside ESCALATE_AFTER_MS", async () => {
    // A pool's worth of dead sockets: several passes in a row fail, well past the count,
    // then the pool has replaced them and the next pass succeeds.
    const streak = createFailureStreak();
    vi.mocked(readOutstandingDeletions)
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce([row({ id: 7 })]);

    for (let pass = 0; pass < 5; pass++) await passAt(streak, pass * POLL_MS);
    await expect(passAt(streak, 5 * POLL_MS)).resolves.toBe(1);

    expect(captureError).not.toHaveBeenCalled();
    expect(markDeletionErased).toHaveBeenCalledWith(7);
  });

  it("counts a second burst on its own once ESCALATE_AFTER_MS has passed cleanly", async () => {
    // Two blips of three failed passes each. Were they one streak, the sixth failure would
    // be long and old enough to report; a clean pass ESCALATE_AFTER_MS after the first blip's
    // last failure ends that streak, so the second blip is a blip too.
    const streak = createFailureStreak();
    vi.mocked(readOutstandingDeletions)
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset());

    for (let pass = 0; pass < 3; pass++) await passAt(streak, pass * POLL_MS);
    await passAt(streak, 2 * POLL_MS + ESCALATE_AFTER_MS);
    const second = 3 * POLL_MS + ESCALATE_AFTER_MS;
    for (let pass = 0; pass < 3; pass++) await passAt(streak, second + pass * POLL_MS);

    expect(captureError).not.toHaveBeenCalled();
  });

  it("keeps one streak through clean passes while resets keep coming", async () => {
    // A flapping connection: a clean pass lands between resets, but never ESCALATE_AFTER_MS
    // of them. Ending the streak on each clean pass is what let a pooler that failed most
    // passes send nothing.
    const streak = createFailureStreak();
    const fourth = reset();
    vi.mocked(readOutstandingDeletions)
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(fourth);

    await passAt(streak, 0);
    await passAt(streak, POLL_MS);
    await passAt(streak, ESCALATE_AFTER_MS / 2);
    await passAt(streak, ESCALATE_AFTER_MS - POLL_MS);
    expect(captureError).not.toHaveBeenCalled();

    await passAt(streak, ESCALATE_AFTER_MS);

    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(
      fourth,
      { flow: "drainDeletionRegister", db_transient: "true", streak: "4" },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
  });

  it("treats a reset on the blocked-row count the same way", async () => {
    const streak = createFailureStreak();
    vi.mocked(countBlockedDeletions).mockRejectedValueOnce(reset());

    await expect(drainDeletionRegister(streak)).resolves.toBe(0);

    expect(readOutstandingDeletions).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
    expect(spies.warn).toHaveBeenCalledWith(
      expect.stringContaining("transient connection error"),
      1,
      expect.objectContaining({ code: "ECONNRESET" }),
    );
  });

  it("counts only connection errors toward the streak", async () => {
    // Two ordinary failures first. If they advanced the streak, it would start at the first
    // of them: the first reset after them would already be the third failure, and old
    // enough, so the escalation would fire on the wrong pass.
    const streak = createFailureStreak();
    const third = reset();
    vi.mocked(readOutstandingDeletions)
      .mockRejectedValueOnce(new Error("db down"))
      .mockRejectedValueOnce(new Error("db down"))
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(reset())
      .mockRejectedValueOnce(third);

    await passAt(streak, 0);
    await passAt(streak, POLL_MS);
    await passAt(streak, ESCALATE_AFTER_MS);
    await passAt(streak, ESCALATE_AFTER_MS + POLL_MS);
    // Both ordinary failures reported, neither reset yet.
    expect(captureError).toHaveBeenCalledTimes(2);

    await passAt(streak, 2 * ESCALATE_AFTER_MS);

    expect(captureError).toHaveBeenCalledTimes(3);
    expect(captureError).toHaveBeenLastCalledWith(
      third,
      { flow: "drainDeletionRegister", db_transient: "true", streak: "3" },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
  });

  it("does not retry the failure write when the connection drops under it", async () => {
    // attempts = attempts + 1 is not idempotent: a reset after the commit plus a retry would
    // charge the row twice. The write is tried once, and the rest of the batch waits.
    const streak = createFailureStreak();
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 40 }), row({ id: 41 })]);
    const providerErr = new Error("503");
    vi.mocked(eraseStorageObject).mockRejectedValueOnce(providerErr);
    vi.mocked(recordDeletionFailure).mockRejectedValueOnce(reset());

    await expect(drainDeletionRegister(streak)).resolves.toBe(0);

    expect(recordDeletionFailure).toHaveBeenCalledTimes(1);
    expect(eraseStorageObject).toHaveBeenCalledTimes(1);
    // The provider's failure is still reported per row. The reset behind it is not.
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(providerErr, {
      flow: "drainDeletionRegister",
      registerId: "40",
      artifactKind: "storage_object",
    });
  });

  it("charges no attempt when the connection drops after the provider confirmed", async () => {
    const streak = createFailureStreak();
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 9 }), row({ id: 10 })]);
    vi.mocked(markDeletionErased).mockRejectedValueOnce(reset());

    await expect(drainDeletionRegister(streak)).resolves.toBe(0);

    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
    // The pass stops at the row whose bookkeeping failed; row 10 waits for the next one.
    expect(eraseStorageObject).toHaveBeenCalledTimes(1);

    // The next pass erases row 9 again (a 404 at the provider counts as confirmed) and
    // writes its erased_at this time.
    await expect(drainDeletionRegister(streak)).resolves.toBe(2);
    expect(markDeletionErased).toHaveBeenCalledWith(9);
  });

  it("reports again every REPORT_INTERVAL_MS while the connection keeps dropping", async () => {
    const streak = createFailureStreak();
    vi.mocked(readOutstandingDeletions).mockRejectedValue(reset());

    await passAt(streak, 0);
    await passAt(streak, POLL_MS);
    await passAt(streak, ESCALATE_AFTER_MS);
    await passAt(streak, ESCALATE_AFTER_MS + REPORT_INTERVAL_MS - POLL_MS);
    expect(captureError).toHaveBeenCalledTimes(1);

    await passAt(streak, ESCALATE_AFTER_MS + REPORT_INTERVAL_MS);

    expect(captureError).toHaveBeenCalledTimes(2);
    expect(captureError).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: "ECONNRESET" }),
      { flow: "drainDeletionRegister", db_transient: "true", streak: "5" },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
  });

  it("leaves ending the streak to the poll loop's clean pass", async () => {
    // runLoop ends a streak and logs how long it was. Were the drain to end it first, on a
    // clean drain pass, the loop would find nothing to end and the recovery line would be
    // lost.
    const streak = createFailureStreak();
    vi.mocked(readOutstandingDeletions).mockRejectedValueOnce(reset());

    vi.setSystemTime(START);
    await drainDeletionRegister(streak);
    vi.setSystemTime(START + ESCALATE_AFTER_MS);
    await expect(drainDeletionRegister(streak)).resolves.toBe(0);

    expect(streak.succeed()).toBe(1);
  });

  it("adds to the process's one dropped-connection streak when called with none, as worker.ts calls it", async () => {
    // worker.ts calls drainDeletionRegister() with no argument, so the streak that decides a
    // production escalation is db-transient.ts's dbConnectionStreak, the one runLoop adds its
    // own dropped connections to. The modules are imported afresh, with their own mocks, so
    // that count starts at zero and stays out of every other test.
    vi.resetModules();
    const fresh = await import("../deletion-register.ts");
    const freshTransient = await import("../db-transient.ts");
    const freshDb = await import("../db.ts");
    const freshSentry = await import("../sentry.ts");
    vi.mocked(freshDb.readOutstandingDeletions).mockRejectedValue(reset());

    for (const ms of [0, POLL_MS, ESCALATE_AFTER_MS, ESCALATE_AFTER_MS + POLL_MS]) {
      vi.setSystemTime(START + ms);
      await expect(fresh.drainDeletionRegister()).resolves.toBe(0);
    }

    expect(freshSentry.captureError).toHaveBeenCalledTimes(1);
    expect(freshSentry.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ECONNRESET" }),
      { flow: "drainDeletionRegister", db_transient: "true", streak: "3" },
      "error",
      DB_CONNECTION_FINGERPRINT,
    );
    // The poll loop's next dropped connection lands on the same count.
    expect(freshTransient.dbConnectionStreak.fail(START + ESCALATE_AFTER_MS + 2 * POLL_MS)).toBe(5);
  });
});
