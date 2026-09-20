import { describe, expect, it, vi, beforeEach } from "vitest";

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

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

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
  vi.mocked(countBlockedDeletions).mockResolvedValue(0);
  vi.mocked(readOutstandingDeletions).mockResolvedValue([]);
  vi.mocked(eraseStorageObject).mockResolvedValue(undefined);
  vi.mocked(eraseTranscript).mockResolvedValue(undefined);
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
    vi.mocked(readOutstandingDeletions).mockRejectedValue(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(drainDeletionRegister()).resolves.toBe(0);

    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("does not propagate a failure of the bookkeeping write either", async () => {
    vi.mocked(readOutstandingDeletions).mockResolvedValue([row({ id: 15 })]);
    vi.mocked(markDeletionErased).mockRejectedValue(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(drainDeletionRegister()).resolves.toBe(0);
    errSpy.mockRestore();
  });
});
