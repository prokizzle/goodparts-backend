import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reservation telling a SUPERSESSION apart from a RE-OWN.
 *
 * `reserveTranscriptionSubmission` guards its stamp on entry, owner, status and generation
 * at once, so every non-match came back as one answer: `stale`. The caller archives on that,
 * which is right for a supersession — a reanalysis, a park or the recovery sweep enqueues a
 * replacement for the new generation — and wrong for a claim.
 *
 * `claim_anonymous_data` re-owns `pipeline_jobs` and then DELETES AND RE-SENDS the queue rows
 * that still name the anonymous uid (20260920000010). A row `pgmq.read` has already leased is
 * the one thing that rewrite cannot reach; the migration says so itself. So on a claim the
 * archived message is not redundant, it is the only driver the take has, and dropping it
 * strands an entry at 'transcribing' with its audio still in Storage.
 *
 * Generation is tested FIRST and wins: a reset always enqueues its own replacement, and a
 * claim landing afterwards finds that replacement pending and re-sends it, so a superseded
 * message is redundant whether or not the account also changed.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let respond: (text: string) => unknown[] = () => [];

  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    const text = strings.join(" ? ");
    recorded.push({ text, args });
    return Promise.resolve(respond(text));
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => {
    recorded.push({ text: "BEGIN", args: [] });
    try {
      return await cb(tag);
    } finally {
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
      respond = () => [];
    },
  };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));

import { reserveTranscriptionSubmission } from "../withdrawalGate.ts";

const ANON = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const DEST = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ENTRY = "11111111-1111-1111-1111-111111111111";

const READ_BACK = "select j.user_id, j.attempt, j.status";

/** Not withdrawn, and the guarded reservation stamp matches nothing. */
function refuseReservation(job: { user_id: string; attempt: number; status: string } | null) {
  h.setResponder((text) => {
    if (text.includes("as withdrawn")) return [{ withdrawn: false }];
    if (text.includes("update public.pipeline_jobs")) return [];
    if (text.includes(READ_BACK)) return job === null ? [] : [job];
    return [];
  });
}

beforeEach(() => h.reset());

describe("reserveTranscriptionSubmission names the reason the stamp was refused", () => {
  it("reports a re-owned job at this run's generation as moved, not stale", async () => {
    refuseReservation({ user_id: DEST, attempt: 3, status: "running" });

    // Answered `stale` before, which made the drain archive the leased message — the only
    // copy, since the claim's re-send could not reach a row already handed out.
    expect(await reserveTranscriptionSubmission(ENTRY, ANON, 3)).toBe("moved");

    // The read-back is inside the same transaction, under the same account lock, so the
    // answer is of the same instant the reservation attempt was.
    const back = h.recorded.findIndex((q) => q.text.includes(READ_BACK));
    expect(back).toBeGreaterThan(0);
    expect(h.recorded.map((q) => q.text).indexOf("COMMIT")).toBeGreaterThan(back);
  });

  it("still reports a newer generation as stale even when the owner also changed", async () => {
    refuseReservation({ user_id: DEST, attempt: 9, status: "running" });

    // A reset enqueued a replacement for generation 9; the claim found that replacement
    // PENDING and re-sent it under the destination. This message is genuinely redundant.
    expect(await reserveTranscriptionSubmission(ENTRY, ANON, 3)).toBe("stale");
  });

  it("reports a job the park released as stale, not moved", async () => {
    refuseReservation({ user_id: ANON, attempt: 3, status: "pending" });

    expect(await reserveTranscriptionSubmission(ENTRY, ANON, 3)).toBe("stale");
  });

  it("reports a job row that is gone as stale", async () => {
    refuseReservation(null);

    expect(await reserveTranscriptionSubmission(ENTRY, ANON, 3)).toBe("stale");
  });

  it("does not read back at all when the stamp applied", async () => {
    h.setResponder((text) => {
      if (text.includes("as withdrawn")) return [{ withdrawn: false }];
      if (text.includes("update public.pipeline_jobs")) return [{ entry_id: ENTRY }];
      return [];
    });

    expect(await reserveTranscriptionSubmission(ENTRY, ANON, 3)).toBe("reserved");
    expect(h.recorded.some((q) => q.text.includes(READ_BACK))).toBe(false);
  });
});
