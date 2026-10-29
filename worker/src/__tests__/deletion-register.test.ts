import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";

// db.ts is mocked wholesale: deletion-register.ts only ever reaches the database through
// these four helpers, and the real module constructs a postgres client at import. Only the
// bindings deletion-register.ts imports are needed here (unlike worker-concurrency.test.ts,
// whose mock has to cover worker.ts's whole transitive surface).
vi.mock("../db.ts", () => ({
  admitVendorErasureKinds: vi.fn(async () => 0),
  analyticsIdsOwned: vi.fn(async () => false),
  markDeletionCovered: vi.fn(async () => {}),
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  recordDeletionFailure: vi.fn(async () => {}),
  recordPermanentDeletionFailure: vi.fn(async () => {}),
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
vi.mock("../posthog-erasure.ts", () => ({
  isPostHogErasureConfigured: vi.fn(() => true),
  erasePostHogPerson: vi.fn(async () => {}),
}));
vi.mock("../posthog-orphan-erasure.ts", () => ({
  erasePostHogPersonIfOrphan: vi.fn(async () => "erased"),
}));
vi.mock("../revenuecat-erasure.ts", () => ({
  isRevenueCatErasureConfigured: vi.fn(() => true),
  eraseRevenueCatSubscriber: vi.fn(async () => {}),
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));
// Sealing is off unless a test turns it on, as in production until the operator step.
vi.mock("../sealing/enabled.ts", () => ({ isSealingEnabled: vi.fn(() => false) }));
// The key erasures are exercised in content-key-erasure.test.ts; here only their routing.
vi.mock("../content-key-erasure.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../content-key-erasure.ts")>();
  return {
    KEY_ARTIFACT_KINDS: real.KEY_ARTIFACT_KINDS,
    isKeyArtifactKind: real.isKeyArtifactKind,
    isTransientKeyError: real.isTransientKeyError,
    liveKeyErasureDeps: vi.fn(() => ({ live: true })),
    shredContentKey: vi.fn(async () => "erased"),
    rekeyClaim: vi.fn(async () => "erased"),
  };
});

// The user rekey is exercised in user-rekey.test.ts and its integration test; here only its routing.
vi.mock("../user-rekey.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../user-rekey.ts")>();
  return {
    parseUserRekey: real.parseUserRekey,
    liveUserRekeyDeps: vi.fn(() => ({ userLive: true })),
    rekeyUser: vi.fn(async () => "erased"),
  };
});

import {
  DELETION_DRAIN_BATCH,
  DELETION_MAX_ATTEMPTS,
  DELETION_PASS_BUDGET_MS,
  VENDOR_ADMIT_BATCH,
  VENDOR_ARTIFACT_KINDS,
  VENDOR_SETTLE_SECONDS,
  drainDeletionRegister,
  resetUnconfiguredVendorWarnings,
} from "../deletion-register.ts";
import { erasePostHogPerson, isPostHogErasureConfigured } from "../posthog-erasure.ts";
import { KEY_ARTIFACT_KINDS, rekeyClaim, shredContentKey } from "../content-key-erasure.ts";
import { isSealingEnabled } from "../sealing/enabled.ts";
import { rekeyUser } from "../user-rekey.ts";
import { AwsJsonError } from "../crypto/aws-json.ts";
import { erasePostHogPersonIfOrphan } from "../posthog-orphan-erasure.ts";
import { eraseRevenueCatSubscriber, isRevenueCatErasureConfigured } from "../revenuecat-erasure.ts";
import {
  admitVendorErasureKinds,
  analyticsIdsOwned,
  countBlockedDeletions,
  markDeletionCovered,
  markDeletionErased,
  readOutstandingDeletions,
  recordDeletionFailure,
  recordPermanentDeletionFailure,
  type DeletionRegisterRow,
} from "../db.ts";
import { VendorErasureError } from "../vendor-erasure-error.ts";
import { VENDOR_BACKOFF_MAX_MS } from "../vendor-backoff.ts";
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
  vi.mocked(admitVendorErasureKinds).mockReset().mockResolvedValue(0);
  vi.mocked(markDeletionCovered).mockReset().mockResolvedValue(undefined);
  vi.mocked(erasePostHogPersonIfOrphan).mockReset().mockResolvedValue("erased");
  vi.mocked(readOutstandingDeletions).mockReset().mockResolvedValue([]);
  vi.mocked(eraseStorageObject).mockReset().mockResolvedValue(undefined);
  vi.mocked(eraseTranscript).mockReset().mockResolvedValue(undefined);
  vi.mocked(markDeletionErased).mockReset().mockResolvedValue(undefined);
  vi.mocked(recordDeletionFailure).mockReset().mockResolvedValue(undefined);
  vi.mocked(recordPermanentDeletionFailure).mockReset().mockResolvedValue(undefined);
  vi.mocked(isPostHogErasureConfigured).mockReset().mockReturnValue(true);
  vi.mocked(isRevenueCatErasureConfigured).mockReset().mockReturnValue(true);
  vi.mocked(erasePostHogPerson).mockReset().mockResolvedValue(undefined);
  vi.mocked(eraseRevenueCatSubscriber).mockReset().mockResolvedValue(undefined);
  resetUnconfiguredVendorWarnings();
  vi.mocked(isSealingEnabled).mockReset().mockReturnValue(false);
  vi.mocked(shredContentKey).mockReset().mockResolvedValue("erased");
  vi.mocked(rekeyClaim).mockReset().mockResolvedValue("erased");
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
      expect.objectContaining({ skipKinds: [...KEY_ARTIFACT_KINDS] }),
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

// GOO-867: the vendor records an account deletion leaves at PostHog and RevenueCat.
describe("drainDeletionRegister — vendor records", () => {
  const ANALYTICS_ID = "0b6f1f5e-1d0c-4c55-9e43-6c7f0f1a2b3c";

  it("erases a PostHog person by its analytics id and marks it erased", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 21, artifactKind: "posthog_person", artifactRef: ANALYTICS_ID }),
    ]);

    expect(await drainDeletionRegister()).toBe(1);
    expect(erasePostHogPerson).toHaveBeenCalledWith(ANALYTICS_ID);
    expect(markDeletionErased).toHaveBeenCalledWith(21);
  });

  it("erases a RevenueCat customer by uid and marks it erased", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 22, artifactKind: "revenuecat_subscriber", artifactRef: USER }),
    ]);

    expect(await drainDeletionRegister()).toBe(1);
    expect(eraseRevenueCatSubscriber).toHaveBeenCalledWith(USER);
    expect(markDeletionErased).toHaveBeenCalledWith(22);
  });

  // GOO-881: a claimed anonymous source's customer is registered under the destination's uid.
  it("erases a claimed source's RevenueCat customer by its ref, not by the row's user", async () => {
    const SOURCE = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 25, userId: USER, artifactKind: "revenuecat_subscriber", artifactRef: SOURCE }),
    ]);

    expect(await drainDeletionRegister()).toBe(1);
    expect(eraseRevenueCatSubscriber).toHaveBeenCalledTimes(1);
    expect(eraseRevenueCatSubscriber).toHaveBeenCalledWith(SOURCE);
    expect(markDeletionErased).toHaveBeenCalledWith(25);
  });

  it("waits for a vendor row to settle before reading it", async () => {
    await drainDeletionRegister();

    expect(readOutstandingDeletions).toHaveBeenCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
      expect.objectContaining({
        settleKinds: VENDOR_ARTIFACT_KINDS,
        settleSeconds: VENDOR_SETTLE_SECONDS,
      }),
    );
    expect(VENDOR_SETTLE_SECONDS).toBeGreaterThanOrEqual(10 * 60);
  });

  it("leaves an unconfigured vendor's rows out of the batch, so they cannot starve the rest", async () => {
    vi.mocked(isPostHogErasureConfigured).mockReturnValue(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainDeletionRegister();

    expect(readOutstandingDeletions).toHaveBeenCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
      expect.objectContaining({ skipKinds: ["posthog_person", "posthog_person_if_orphan", ...KEY_ARTIFACT_KINDS] }),
    );
    warn.mockRestore();
  });

  it("warns about an unconfigured vendor once per process, without any ref", async () => {
    vi.mocked(isRevenueCatErasureConfigured).mockReturnValue(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainDeletionRegister();
    await drainDeletionRegister();
    await drainDeletionRegister();

    const lines = warn.mock.calls.filter((c) => String(c[0]).includes("vendor erasure unconfigured"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("revenuecat_subscriber");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(USER);
    warn.mockRestore();
  });

  it("skips a row whose key went missing after the read, charging no attempt", async () => {
    // Configured when the batch is chosen, gone by the time the row is reached.
    vi.mocked(isPostHogErasureConfigured).mockReturnValueOnce(true).mockReturnValue(false);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 23, artifactKind: "posthog_person", artifactRef: ANALYTICS_ID }),
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(0);
    expect(erasePostHogPerson).not.toHaveBeenCalled();
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(markDeletionErased).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(ANALYTICS_ID);
    warn.mockRestore();
  });

  it("records a refused vendor delete as a failed attempt, never as an erasure", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 24, artifactKind: "revenuecat_subscriber", artifactRef: USER }),
    ]);
    vi.mocked(eraseRevenueCatSubscriber).mockRejectedValue(
      new Error("revenuecat subscriber delete failed: 500"),
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(0);
    expect(recordDeletionFailure).toHaveBeenCalledWith(24, "revenuecat subscriber delete failed: 500");
    expect(markDeletionErased).not.toHaveBeenCalled();
    // The failure log names the register row and its kind, not the uid it erases.
    expect(JSON.stringify(err.mock.calls)).not.toContain(USER);
    err.mockRestore();
  });
});

// GOO-883: a vendor failure is answered by what it says about the vendor, not just the row.
describe("drainDeletionRegister — vendor failure dispositions", () => {
  const rc = (id: number) => row({ id, artifactKind: "revenuecat_subscriber", artifactRef: USER });
  const rcError = (status: number, disposition: "config" | "transient" | "permanent", retryAfterMs?: number) =>
    new VendorErasureError(`revenuecat customer delete failed: ${status}`, disposition, status, retryAfterMs);

  afterEach(() => vi.useRealTimers());

  it.each([401, 403])(
    "suspends RevenueCat on a %i, alerts once, and charges no row",
    async (status) => {
      vi.mocked(readOutstandingDeletions).mockResolvedValue([rc(31), rc(32), rc(33)]);
      vi.mocked(eraseRevenueCatSubscriber).mockRejectedValue(rcError(status, "config"));
      const err = vi.spyOn(console, "error").mockImplementation(() => {});

      expect(await drainDeletionRegister()).toBe(0);
      // One call: the rest of the batch is not sent once the key is known to be refused.
      expect(eraseRevenueCatSubscriber).toHaveBeenCalledTimes(1);
      expect(recordDeletionFailure).not.toHaveBeenCalled();
      expect(recordPermanentDeletionFailure).not.toHaveBeenCalled();
      expect(captureError).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledWith(
        expect.any(VendorErasureError),
        expect.objectContaining({ artifactKind: "revenuecat_subscriber", vendor_config: "true", status: String(status) }),
        "error",
      );

      // Later passes leave the kind out of the work query, and do not alert again.
      await drainDeletionRegister();
      expect(readOutstandingDeletions).toHaveBeenLastCalledWith(
        DELETION_DRAIN_BATCH,
        DELETION_MAX_ATTEMPTS,
        expect.objectContaining({ skipKinds: ["revenuecat_subscriber", ...KEY_ARTIFACT_KINDS] }),
      );
      expect(eraseRevenueCatSubscriber).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(err.mock.calls)).not.toContain(USER);
      err.mockRestore();
    },
  );

  it("pauses RevenueCat for the Retry-After of a 429, charging the row one attempt", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    vi.mocked(readOutstandingDeletions).mockResolvedValue([rc(41), rc(42)]);
    vi.mocked(eraseRevenueCatSubscriber).mockRejectedValueOnce(rcError(429, "transient", 5000));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(0);
    expect(eraseRevenueCatSubscriber).toHaveBeenCalledTimes(1);
    expect(recordDeletionFailure).toHaveBeenCalledTimes(1);
    expect(recordDeletionFailure).toHaveBeenCalledWith(41, "revenuecat customer delete failed: 429");
    expect(captureError).toHaveBeenCalledWith(
      expect.any(VendorErasureError),
      expect.objectContaining({ status: "429" }),
      "warning",
    );

    vi.setSystemTime(1_000_000 + 4999);
    await drainDeletionRegister();
    expect(readOutstandingDeletions).toHaveBeenLastCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
      expect.objectContaining({ skipKinds: ["revenuecat_subscriber", ...KEY_ARTIFACT_KINDS] }),
    );

    vi.setSystemTime(1_000_000 + 5000);
    expect(await drainDeletionRegister()).toBe(2);
    expect(readOutstandingDeletions).toHaveBeenLastCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
      expect.objectContaining({ skipKinds: [...KEY_ARTIFACT_KINDS] }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(USER);
    warn.mockRestore();
  });

  it("caps an oversized Retry-After on a 5xx", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    vi.mocked(readOutstandingDeletions).mockResolvedValue([rc(43)]);
    vi.mocked(eraseRevenueCatSubscriber).mockRejectedValueOnce(rcError(503, "transient", 24 * 3600 * 1000));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await drainDeletionRegister();
    vi.setSystemTime(1_000_000 + VENDOR_BACKOFF_MAX_MS);
    expect(await drainDeletionRegister()).toBe(1);
    warn.mockRestore();
  });

  it("blocks the row at once on another 4xx", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([rc(51), rc(52)]);
    vi.mocked(eraseRevenueCatSubscriber).mockRejectedValueOnce(rcError(400, "permanent"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    // The kind keeps going: one refused id says nothing about the next.
    expect(await drainDeletionRegister()).toBe(1);
    expect(recordPermanentDeletionFailure).toHaveBeenCalledWith(
      51,
      "revenuecat customer delete failed: 400",
      DELETION_MAX_ATTEMPTS,
    );
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(markDeletionErased).toHaveBeenCalledWith(52);
    expect(JSON.stringify(err.mock.calls)).not.toContain(USER);
    err.mockRestore();
  });

  it("keeps the other kinds draining while RevenueCat is suspended", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      rc(61),
      row({ id: 62, artifactKind: "posthog_person", artifactRef: "0b6f1f5e" }),
      row({ id: 63 }),
    ]);
    vi.mocked(eraseRevenueCatSubscriber).mockRejectedValue(rcError(401, "config"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(2);
    expect(markDeletionErased).toHaveBeenCalledWith(62);
    expect(markDeletionErased).toHaveBeenCalledWith(63);
    err.mockRestore();
  });
});

// GOO-867. The trigger writes vendor rows to an inbox the previous worker never reads; this
// worker admits them into the register at the start of each pass, so deploying it is what turns
// vendor erasure on, and an old worker's oldest-first batch is never filled with kinds it skips.
describe("drainDeletionRegister — admitting vendor rows", () => {
  it("admits the inbox before it reads the work queue", async () => {
    await drainDeletionRegister(createFailureStreak());

    expect(admitVendorErasureKinds).toHaveBeenCalledWith(VENDOR_ARTIFACT_KINDS, VENDOR_ADMIT_BATCH);
    expect(vi.mocked(admitVendorErasureKinds).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(readOutstandingDeletions).mock.invocationCallOrder[0]!,
    );
  });

  it("still erases what is in the register when admitting fails, and reports that once", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(admitVendorErasureKinds).mockRejectedValue(
      Object.assign(new Error("function public.admit_vendor_erasure_kinds(text[], integer) does not exist"), {
        code: "42883",
      }),
    );
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 31 })]);

    expect(await drainDeletionRegister(createFailureStreak())).toBe(1);
    expect(await drainDeletionRegister(createFailureStreak())).toBe(1);

    expect(markDeletionErased).toHaveBeenCalledWith(31);
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), { flow: "admitVendorErasures" });
    err.mockRestore();
  });

  it("treats a dropped connection while admitting as the pass's failure, without an event", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(admitVendorErasureKinds).mockRejectedValue(reset());

    await expect(drainDeletionRegister(createFailureStreak())).resolves.toBe(0);

    expect(readOutstandingDeletions).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

// GOO-882: the person of an anonymous account an operator swept, erased only when nothing live
// owns it.
describe("drainDeletionRegister — conditional orphan PostHog person", () => {
  const SWEPT = "0b6f1f5e-1d0c-4c55-9e43-6c7f0f1a2b3c";
  const orphan = (id: number) => row({ id, artifactKind: "posthog_person_if_orphan", artifactRef: SWEPT });

  it("is one of the kinds this worker admits from the inbox", async () => {
    expect(VENDOR_ARTIFACT_KINDS).toEqual(["posthog_person", "revenuecat_subscriber", "posthog_person_if_orphan"]);
    await drainDeletionRegister(createFailureStreak());
    expect(admitVendorErasureKinds).toHaveBeenCalledWith(
      expect.arrayContaining(["posthog_person", "revenuecat_subscriber", "posthog_person_if_orphan"]),
      VENDOR_ADMIT_BATCH,
    );
  });

  it("asks the orphan helper, with the ownership check, and marks a deleted person erased", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([orphan(71)]);

    expect(await drainDeletionRegister()).toBe(1);
    expect(erasePostHogPersonIfOrphan).toHaveBeenCalledWith(SWEPT, analyticsIdsOwned);
    expect(erasePostHogPerson).not.toHaveBeenCalled();
    expect(markDeletionErased).toHaveBeenCalledWith(71);
    expect(markDeletionCovered).not.toHaveBeenCalled();
  });

  it("marks an absent person erased: nothing is left to delete", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([orphan(72)]);
    vi.mocked(erasePostHogPersonIfOrphan).mockResolvedValue("absent");

    expect(await drainDeletionRegister()).toBe(1);
    expect(markDeletionErased).toHaveBeenCalledWith(72);
  });

  it("settles a person a live account owns as covered, not erased", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([orphan(73)]);
    vi.mocked(erasePostHogPersonIfOrphan).mockResolvedValue("covered");

    expect(await drainDeletionRegister()).toBe(0);
    expect(markDeletionCovered).toHaveBeenCalledWith(73);
    expect(markDeletionErased).not.toHaveBeenCalled();
    expect(recordDeletionFailure).not.toHaveBeenCalled();
  });

  it("lets a failed covered write escape the row, charging no attempt (GOO-756)", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([orphan(74), row({ id: 75 })]);
    vi.mocked(erasePostHogPersonIfOrphan).mockResolvedValue("covered");
    vi.mocked(markDeletionCovered).mockRejectedValue(new Error("update failed"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(0);
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(eraseStorageObject).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("charges an attempt when the lookup cannot be judged, deleting nothing", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([orphan(76)]);
    vi.mocked(erasePostHogPersonIfOrphan).mockRejectedValue(new Error("posthog person lookup matched 2 people"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(0);
    expect(recordDeletionFailure).toHaveBeenCalledWith(76, "posthog person lookup matched 2 people");
    expect(markDeletionErased).not.toHaveBeenCalled();
    expect(markDeletionCovered).not.toHaveBeenCalled();
    expect(JSON.stringify(err.mock.calls)).not.toContain(SWEPT);
    err.mockRestore();
  });

  it("suspends only the orphan kind when the key lacks person:read, and posthog_person keeps draining", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      orphan(81),
      orphan(82),
      row({ id: 83, artifactKind: "posthog_person", artifactRef: SWEPT }),
    ]);
    vi.mocked(erasePostHogPersonIfOrphan).mockRejectedValue(
      new VendorErasureError("posthog person lookup failed: 403", "config", 403),
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(1);
    expect(erasePostHogPersonIfOrphan).toHaveBeenCalledTimes(1);
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(markDeletionErased).toHaveBeenCalledWith(83);

    await drainDeletionRegister();
    expect(readOutstandingDeletions).toHaveBeenLastCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
      expect.objectContaining({ skipKinds: ["posthog_person_if_orphan", ...KEY_ARTIFACT_KINDS] }),
    );
    err.mockRestore();
  });

  it("waits out the settle window like the other vendor kinds", async () => {
    await drainDeletionRegister();
    const options = vi.mocked(readOutstandingDeletions).mock.calls[0]![2]!;
    expect(options.settleKinds).toContain("posthog_person_if_orphan");
    expect(options.settleSeconds).toBe(VENDOR_SETTLE_SECONDS);
  });

  it("skips the row without an attempt when the key went missing after the read", async () => {
    vi.mocked(isPostHogErasureConfigured).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([orphan(84)]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await drainDeletionRegister()).toBe(0);
    expect(erasePostHogPersonIfOrphan).not.toHaveBeenCalled();
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(markDeletionCovered).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("drainDeletionRegister — content keys (GOO-1035)", () => {
  const SOURCE = "a1035000-0000-4000-8000-000000000003";
  const DESTINATION = "d1035000-0000-4000-8000-000000000002";

  it("admits the key kinds and reads them only while sealing is on", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    await drainDeletionRegister();
    expect(admitVendorErasureKinds).toHaveBeenCalledWith(
      [...VENDOR_ARTIFACT_KINDS, ...KEY_ARTIFACT_KINDS],
      VENDOR_ADMIT_BATCH,
    );
    expect(readOutstandingDeletions).toHaveBeenCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
      expect.objectContaining({ skipKinds: [] }),
    );
  });

  it("shreds a deleted user's key by its ref, then sets erased_at", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 41, userId: SOURCE, artifactKind: "content_key", artifactRef: SOURCE }),
    ]);
    expect(await drainDeletionRegister()).toBe(1);
    expect(shredContentKey).toHaveBeenCalledWith(SOURCE, { live: true });
    expect(markDeletionErased).toHaveBeenCalledWith(41);
  });

  it("rekeys a claim for its destination (user_id), rehashing from its source (the ref)", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 42, userId: DESTINATION, artifactKind: "claim_rekey", artifactRef: SOURCE }),
    ]);
    await drainDeletionRegister();
    expect(rekeyClaim).toHaveBeenCalledWith({ sourceId: SOURCE, destinationId: DESTINATION }, { live: true }, expect.any(Number));
    expect(markDeletionErased).toHaveBeenCalledWith(42);
  });

  it("rekeys a rotated user off the version its ref names (GOO-1136)", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 47, userId: DESTINATION, artifactKind: "user_rekey", artifactRef: `${DESTINATION}:1` }),
    ]);
    await drainDeletionRegister();
    expect(rekeyUser).toHaveBeenCalledWith({ userId: DESTINATION, fromVersion: 1 }, { userLive: true }, expect.any(Number));
    expect(markDeletionErased).toHaveBeenCalledWith(47);
  });

  it("charges a user_rekey whose ref names another user, and rekeys nothing", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 50, userId: DESTINATION, artifactKind: "user_rekey", artifactRef: `${SOURCE}:1` }),
    ]);
    await drainDeletionRegister();
    expect(rekeyUser).not.toHaveBeenCalled();
    expect(markDeletionErased).not.toHaveBeenCalled();
    expect(recordDeletionFailure).toHaveBeenCalledWith(50, expect.any(String));
  });

  it("leaves a deferred shred outstanding and uncharged", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(shredContentKey).mockResolvedValue("skipped");
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 43, userId: SOURCE, artifactKind: "content_key", artifactRef: SOURCE }),
    ]);
    expect(await drainDeletionRegister()).toBe(0);
    expect(markDeletionErased).not.toHaveBeenCalled();
    expect(recordDeletionFailure).not.toHaveBeenCalled();
  });

  it("charges a failed tombstone write one attempt when the failure is not transient", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(shredContentKey).mockRejectedValue(new AwsJsonError("dynamodb", "UpdateItem", 400, "ValidationException"));
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 44, userId: SOURCE, artifactKind: "content_key", artifactRef: SOURCE }),
    ]);
    await drainDeletionRegister();
    expect(recordDeletionFailure).toHaveBeenCalledWith(44, expect.any(String));
    expect(markDeletionErased).not.toHaveBeenCalled();
  });

  it.each([
    ["AWS throttling", new AwsJsonError("kms", "Decrypt", 400, "ThrottlingException")],
    ["an AWS 5xx", new AwsJsonError("dynamodb", "GetItem", 503, null)],
    ["an AWS call timeout", Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })],
    ["a dropped network call", Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })],
  ])("pauses the key kinds after %s, uncharged, and leaves them out of the next pass", async (_label, err) => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(shredContentKey).mockRejectedValueOnce(err);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 47, userId: SOURCE, artifactKind: "content_key", artifactRef: SOURCE }),
      row({ id: 48, userId: DESTINATION, artifactKind: "claim_rekey", artifactRef: SOURCE }),
    ]);
    await drainDeletionRegister();
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    // The rest of this batch does not call AWS again.
    expect(rekeyClaim).not.toHaveBeenCalled();

    await drainDeletionRegister();
    expect(readOutstandingDeletions).toHaveBeenLastCalledWith(
      DELETION_DRAIN_BATCH,
      DELETION_MAX_ATTEMPTS,
      expect.objectContaining({ skipKinds: expect.arrayContaining(["content_key", "claim_rekey"]) }),
    );
  });

  it("hands a rekey the pass deadline, so it stops between chunks rather than hold the loop", async () => {
    vi.mocked(isSealingEnabled).mockReturnValue(true);
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 49, userId: DESTINATION, artifactKind: "claim_rekey", artifactRef: SOURCE }),
    ]);
    const before = Date.now();
    await drainDeletionRegister();
    const deadline = vi.mocked(rekeyClaim).mock.calls[0]?.[2];
    expect(deadline).toBeGreaterThanOrEqual(before + DELETION_PASS_BUDGET_MS);
    expect(deadline).toBeLessThanOrEqual(Date.now() + DELETION_PASS_BUDGET_MS);
  });

  it("with sealing off, leaves an already-admitted key row alone and uncharged", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([
      row({ id: 45, userId: SOURCE, artifactKind: "content_key", artifactRef: SOURCE }),
      row({ id: 46, userId: DESTINATION, artifactKind: "claim_rekey", artifactRef: SOURCE }),
    ]);
    expect(await drainDeletionRegister()).toBe(0);
    expect(shredContentKey).not.toHaveBeenCalled();
    expect(rekeyClaim).not.toHaveBeenCalled();
    expect(recordDeletionFailure).not.toHaveBeenCalled();
    expect(admitVendorErasureKinds).toHaveBeenCalledWith(VENDOR_ARTIFACT_KINDS, VENDOR_ADMIT_BATCH);
  });
});
