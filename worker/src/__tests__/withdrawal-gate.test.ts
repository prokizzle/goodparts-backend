import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The confirming pass and the submit reservation, against a recording `sql` double.
 *
 * What these pin is ORDERING and PREDICATE SHAPE, which is the whole substance of both:
 * every defect here was a statement that ran outside the account lock, or a readiness
 * clause that could never become true. The integration suite exercises the same queries
 * against a real database; a fake cannot tell you what Postgres does with them, but it can
 * tell you which lock was held when they ran, and that is the part that was wrong.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let depth = 0;
  let respond: (text: string) => unknown[] = () => [];

  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    const text = strings.join(" ? ");
    recorded.push({ text: (depth > 0 ? "tx: " : "") + text, args });
    return Promise.resolve(respond(text));
  }
  (tag as unknown as { begin: unknown }).begin = async (
    cb: (tx: typeof tag) => Promise<unknown>,
  ) => {
    recorded.push({ text: "BEGIN", args: [] });
    depth += 1;
    try {
      return await cb(tag);
    } finally {
      depth -= 1;
      recorded.push({ text: "COMMIT", args: [] });
    }
  };
  return {
    recorded,
    sql: tag,
    setResponder(fn: (text: string) => unknown[]) {
      respond = fn;
    },
    reset() {
      recorded.length = 0;
      depth = 0;
      respond = () => [];
    },
  };
});

// deletion-register.ts is imported below only for its ceiling constant, and it pulls these
// four bindings out of db.ts; ESM validates the named imports even though nothing calls them.
vi.mock("../db.ts", () => ({
  sql: h.sql,
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  admitVendorErasureKinds: vi.fn(async () => 0),
  analyticsIdsOwned: vi.fn(async () => false),
  markDeletionCovered: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  recordDeletionFailure: vi.fn(async () => {}),
}));

import { DELETION_MAX_ATTEMPTS } from "../deletion-register.ts";
import {
  WITHDRAWAL_DELETION_CEILING,
  confirmEnforcedCollectionWithdrawals,
  reserveTranscriptionSubmission,
} from "../withdrawalGate.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

function indexOfMatch(needle: string): number {
  return texts().findIndex((t) => t.includes(needle));
}

/** The default script: one active, unenforced episode that is ready and has no residue. */
function happyPath(over: { blocked?: number; ready?: boolean; live?: boolean } = {}) {
  h.setResponder((text) => {
    if (text.includes("order by w.requested_at")) return [{ id: "7", user_id: USER }];
    if (text.includes("lock_account_for_write")) return [{ lock_account_for_write: null }];
    if (text.includes("select w.effective_at")) {
      return (over.live ?? true) ? [{ effective_at: null }] : [];
    }
    if (text.includes("insert into public.deletion_register")) return [];
    if (text.includes("pgmq.q_transcription")) return (over.ready ?? true) ? [{ id: "7" }] : [];
    if (text.includes("count(*)::int as n")) return [{ n: over.blocked ?? 0 }];
    if (text.includes("record_withdrawal_effective")) return [{ ok: true }];
    return [];
  });
}

beforeEach(() => {
  h.reset();
  vi.restoreAllMocks();
});

describe("confirmEnforcedCollectionWithdrawals", () => {
  it("holds the account lock across the backfill, the readiness snapshot and the stamp", async () => {
    happyPath();

    expect(await confirmEnforcedCollectionWithdrawals()).toBe(1);

    const seq = texts();
    const begin = seq.indexOf("BEGIN");
    const commit = seq.indexOf("COMMIT");
    const lock = indexOfMatch("lock_account_for_write");
    const backfill = indexOfMatch("insert into public.deletion_register");
    const ready = indexOfMatch("pgmq.q_transcription");
    const stamp = indexOfMatch("record_withdrawal_effective");

    expect(begin).toBeGreaterThanOrEqual(0);
    // The lock is the transaction's FIRST statement, and nothing that decides the outcome
    // runs outside it: a backfill, a snapshot or a stamp that commits on its own can be
    // straddled by failTranscription or reconcile_stuck_transcriptions.
    expect(lock).toBe(begin + 1);
    expect(backfill).toBeGreaterThan(lock);
    expect(ready).toBeGreaterThan(backfill);
    expect(stamp).toBeGreaterThan(ready);
    expect(stamp).toBeLessThan(commit);
  });

  it("does not register an erasure task for an episode reinstated while it waited for the lock", async () => {
    happyPath({ live: false });

    expect(await confirmEnforcedCollectionWithdrawals()).toBe(0);

    // The pre-lock list said the withdrawal was active. The re-read under the lock is the
    // only thing that can see reinstate_account_processing's commit, and without it the
    // backfill leaves the deletion drain a task that erases a restored account's transcript.
    expect(indexOfMatch("insert into public.deletion_register")).toBe(-1);
    expect(indexOfMatch("record_withdrawal_effective")).toBe(-1);
  });

  it("scopes the backfill to the locked account rather than joining every withdrawal", async () => {
    happyPath();

    await confirmEnforcedCollectionWithdrawals();

    const backfill = h.recorded[indexOfMatch("insert into public.deletion_register")]!;
    expect(backfill.text).toContain("e.user_id = ");
    expect(backfill.args).toContain(USER);
    expect(backfill.text).not.toContain("processing_withdrawals");
  });

  it("anchors an unanchored row on conflict instead of recomputing it every pass", async () => {
    happyPath();

    await confirmEnforcedCollectionWithdrawals();

    const backfill = h.recorded[indexOfMatch("insert into public.deletion_register")]!;
    // This select already computes the identification -- one entry, still failed, still
    // naming the ref -- on every sweep, and `do nothing` threw that answer away each time.
    // 20260923000015's backfill was then the only heal an unanchored row would ever get, and
    // it runs once; the worker and the migrations deploy independently, so a row filed by the
    // previous revision during that gap would never be anchored. Once the provider id is
    // cleared the row is invisible to all three of the count's anchors and the pass stamps
    // unerased_vendor_copies = 0 over a live vendor copy.
    expect(backfill.text).toContain("do update set entry_id = coalesce(excluded.entry_id, deletion_register.entry_id)");
    expect(backfill.text).toContain("deletion_register.erased_at is null");
    expect(backfill.text).not.toContain("do nothing");
  });

  it("treats a deletion row past the attempts ceiling as terminal for readiness", async () => {
    happyPath();

    await confirmEnforcedCollectionWithdrawals();

    const ready = h.recorded[indexOfMatch("pgmq.q_transcription")]!;
    // Both halves of the vendor-erasure test have to exempt a dead-lettered row, or one
    // artifact the drain has given up on blocks the episode for good.
    expect(ready.text).toContain("d.erased_at is not null or d.attempts >= ");
    expect(ready.text).toContain("d.attempts < ");
    expect(ready.args).toContain(WITHDRAWAL_DELETION_CEILING);
  });

  it("confirms an episode with blocked residue and says so", async () => {
    happyPath({ blocked: 2 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await confirmEnforcedCollectionWithdrawals()).toBe(1);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("past the deletion ceiling"),
      "7",
      2,
      WITHDRAWAL_DELETION_CEILING,
    );
  });

  it("writes the residue onto the withdrawal row, not only into the log", async () => {
    happyPath({ blocked: 2 });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await confirmEnforcedCollectionWithdrawals()).toBe(1);

    const stamp = h.recorded[indexOfMatch("record_withdrawal_effective")]!;
    // The log line lives in a Cloud Run stream with a retention window; effective_at lives
    // forever and, on its own, says "vendor copies are gone". The count has to travel with
    // the stamp or the record overstates what the drain achieved.
    expect(stamp.args).toEqual(["7", 2]);
    expect(stamp.text).toContain("::integer");
  });

  it("asserts a measured ZERO on a clean confirmation rather than leaving it unsaid", async () => {
    happyPath();

    expect(await confirmEnforcedCollectionWithdrawals()).toBe(1);

    // Null is reserved for a worker that could not measure (the deprecated one-argument
    // form). A pass that looked and found nothing has to say so, or a clean confirmation is
    // indistinguishable from an unmeasured one.
    const stamp = h.recorded[indexOfMatch("record_withdrawal_effective")]!;
    expect(stamp.args).toEqual(["7", 0]);
  });

  it("measures the residue under the same lock and before the stamp", async () => {
    happyPath({ blocked: 1 });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await confirmEnforcedCollectionWithdrawals();

    const seq = texts();
    const count = indexOfMatch("count(*)::int as n");
    const stamp = indexOfMatch("record_withdrawal_effective");
    // A count taken outside the account lock, or after the stamp, is a number about a
    // different instant than the one the row claims to describe.
    expect(count).toBeGreaterThan(indexOfMatch("lock_account_for_write"));
    expect(count).toBeLessThan(stamp);
    expect(stamp).toBeLessThan(seq.indexOf("COMMIT"));
  });

  it("refuses to stamp over a transcription submit that may still be in flight", async () => {
    happyPath();

    await confirmEnforcedCollectionWithdrawals();

    const ready = h.recorded[indexOfMatch("pgmq.q_transcription")]!;
    expect(ready.text).toContain("public.pipeline_jobs j");
    // Not `= 'running'`. The withdrawal drain's own park is what takes the job out of
    // 'running' while the upload is still on the wire — see the clause's comment and
    // withdrawal-inflight-submit.test.ts, which pins the consequence.
    expect(ready.text).toContain("j.status in ('running', 'pending')");
    expect(ready.text).toContain("e.transcript_provider_id is null");
  });

  it("keeps its ceiling in step with the deletion drain's", () => {
    expect(WITHDRAWAL_DELETION_CEILING).toBe(DELETION_MAX_ATTEMPTS);
  });
});

describe("reserveTranscriptionSubmission", () => {
  it("re-checks the withdrawal under the account lock and refuses the submit", async () => {
    h.setResponder((text) => {
      if (text.includes("lock_account_for_write")) return [];
      if (text.includes("as withdrawn")) return [{ withdrawn: true }];
      return [];
    });

    expect(await reserveTranscriptionSubmission(ENTRY, USER, 3)).toBe("stop");

    const seq = texts();
    expect(seq[0]).toBe("BEGIN");
    expect(seq[1]).toContain("lock_account_for_write");
    // Nothing is reserved on a stop, and nothing is uploaded either.
    expect(indexOfMatch("update public.pipeline_jobs")).toBe(-1);
  });

  it("stamps the claimed job so the confirming pass can see the submit coming", async () => {
    h.setResponder((text) => {
      if (text.includes("as withdrawn")) return [{ withdrawn: false }];
      if (text.includes("update public.pipeline_jobs")) return [{ entry_id: ENTRY }];
      return [];
    });

    expect(await reserveTranscriptionSubmission(ENTRY, USER, 3)).toBe("reserved");

    const reservation = h.recorded[indexOfMatch("update public.pipeline_jobs")]!;
    expect(reservation.text).toContain("status = 'running'");
    expect(reservation.args).toEqual([ENTRY, USER, 3]);
    // Same transaction as the withdrawal check: the reservation is what a withdrawal
    // committing after this point is guaranteed to find.
    expect(indexOfMatch("update public.pipeline_jobs")).toBeLessThan(texts().indexOf("COMMIT"));
  });

  it("reports a job that moved under the run as stale rather than submitting", async () => {
    h.setResponder((text) => {
      if (text.includes("as withdrawn")) return [{ withdrawn: false }];
      return [];
    });

    expect(await reserveTranscriptionSubmission(ENTRY, USER, 3)).toBe("stale");
  });

  it("answers unknown when the reservation itself fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.setResponder((text) => {
      if (text.includes("lock_account_for_write")) throw new Error("db down");
      return [];
    });

    expect(await reserveTranscriptionSubmission(ENTRY, USER, 3)).toBe("unknown");
  });

  it("leaves a non-uuid owner to the caller, exactly as the gate does", async () => {
    expect(await reserveTranscriptionSubmission(ENTRY, "u1", 3)).toBe("reserved");
    expect(h.recorded).toHaveLength(0);
  });
});
