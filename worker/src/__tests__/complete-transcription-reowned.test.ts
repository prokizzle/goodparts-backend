import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * completeTranscription may not trust the owner it read before the account lock.
 *
 * WHY THE LOCK IS THERE (its own comment says so): this transaction ends in a
 * `pgmq.send` to q_entry_pipeline, an empty q_entry_pipeline for the account is one of the
 * things confirmEnforcedCollectionWithdrawals reads before stamping effective_at, and the
 * send is invisible until commit. The two therefore have to serialise on the OWNING account's
 * lock. That argument holds only if the account locked is the owner.
 *
 * It was read unlocked. `claim_anonymous_data` (20260920000019) re-owns entries and
 * pipeline_jobs in one transaction, so it can commit between the SELECT and the lock, leaving
 * this transaction holding the ANONYMOUS account's lock while it writes -- and enqueues for --
 * the destination's entry. The destination's confirming pass holds a different lock, so
 * nothing stops it snapshotting an empty q_entry_pipeline and stamping effective_at over work
 * this transaction is about to commit.
 *
 * The guarded UPDATE is not an answer: it tests id, transcript, provider id and status, never
 * user_id. failTranscription had the identical sentence excusing the missing re-read and lost
 * it in 3a74d67d; this path kept it.
 *
 * WHY IT REFUSES RATHER THAN RE-TARGETS. failTranscription's write is owner-agnostic --
 * failing the entry and registering the vendor copy is right for either account -- so it can
 * silently re-lock and write. A completion carries a withdrawal decision taken OUTSIDE this
 * transaction against the OLD owner (index.ts gates on the entry's owner as it read it), so
 * re-targeting would enqueue entry_pipeline for an account nobody gated, and the destination
 * of a claim is precisely the account most likely to have withdrawn. Throwing rolls back,
 * writes nothing, and reaches the webhook handler's catch -- which answers 500 without running
 * the `deleteTranscript` below the call, so the words survive at the vendor and the
 * redelivery re-reads the owner and re-gates it.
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
  (tag as unknown as { end: unknown }).end = async () => {};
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

vi.mock("postgres", () => ({ default: () => h.sql }));

import { completeTranscription, EntryReownedError } from "../db.ts";

const ANON = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const DEST = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const QUEUE = "entry_pipeline";

/** The pre-lock read is unaliased; the read under the lock is `from public.entries e`. */
/**
 * The two owner reads are the same statement; what distinguishes them is that one runs
 * after `lock_account_for_write`. Counting is deliberate: keying on a text difference
 * would make production SQL carry a shape whose only purpose is to be matched here, and a
 * later cleanup of it would leave these cases passing vacuously.
 */
let ownerReads = 0;

const OWNER_READ = "select user_id from public.entries where id";

/** Index of the nth (0-based) owner read in the recorded sequence, or -1. */
function ownerReadIndex(n: number): number {
  const hits: number[] = [];
  texts().forEach((t, i) => {
    if (t.includes(OWNER_READ)) hits.push(i);
  });
  return hits[n] ?? -1;
}

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

function find(needle: string): { text: string; args: unknown[] } | undefined {
  return h.recorded.find((q) => q.text.includes(needle));
}

/** A claim commits while the lock above is being waited on: the second read disagrees. */
function reownedUnderTheLock(): void {
  h.setResponder((text) => {
    if (text.includes("select user_id from public.entries")) {
      ownerReads += 1;
      return [{ user_id: ownerReads > 1 ? DEST : ANON }];
    }
    if (text.includes("update public.entries")) return [{ id: ENTRY }];
    if (text.includes("select attempt from public.pipeline_jobs")) return [{ attempt: 2 }];
    return [];
  });
}

beforeEach(() => {
  ownerReads = 0;
  h.reset();
});

describe("completeTranscription and an owner that moved under the lock", () => {
  it("throws instead of writing for an account it did not lock", async () => {
    reownedUnderTheLock();

    await expect(
      completeTranscription(ENTRY, "t_9", "the words", QUEUE, { entry_id: ENTRY, user_id: ANON }),
    ).rejects.toBeInstanceOf(EntryReownedError);

    // Nothing applied and nothing queued: the transaction rolls back, which also releases the
    // transaction-scoped lock. A false would have been worse than the throw -- index.ts acks a
    // false and deletes the transcript, and the words are the user's only copy.
    expect(find("update public.entries")).toBeUndefined();
    expect(find("pgmq.send")).toBeUndefined();
  });

  it("re-reads the owner AFTER the lock, not before it", async () => {
    reownedUnderTheLock();

    await completeTranscription(ENTRY, "t_9", "the words", QUEUE, {
      entry_id: ENTRY,
      user_id: ANON,
    }).catch(() => {});

    const order = texts();
    const lock = order.findIndex((t) => t.includes("lock_account_for_write"));
    const reread = ownerReadIndex(1);
    // Read committed gives each statement its own snapshot, so a read taken after the lock is
    // the one that sees a claim which committed while the lock was being waited on. Taken
    // before it, it is the same guess as the first read.
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(reread).toBeGreaterThan(lock);
    // And the lock names the account the FIRST read found -- the destination's lock is not
    // taken here at all, which is exactly why this refuses rather than carrying on.
    expect(h.recorded[lock]!.args).toContain(ANON);
  });

  it("applies normally when the two reads agree", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: ANON }];
      if (text.includes("update public.entries")) return [{ id: ENTRY }];
      if (text.includes("select attempt from public.pipeline_jobs")) return [{ attempt: 2 }];
      return [];
    });

    expect(
      await completeTranscription(ENTRY, "t_9", "the words", QUEUE, {
        entry_id: ENTRY,
        user_id: ANON,
      }),
    ).toBe(true);

    expect(find("pgmq.send")).toBeDefined();
  });

  it("stamps the message with the uid read under the lock, not the caller's", async () => {
    // index.ts builds that payload from a getEntry that ran before this transaction opened. A
    // claim committing early enough that BOTH reads here see the destination is invisible to
    // the check above, and the message would still name the source. The readiness query joins
    // q_entry_pipeline by entry_id too, so a stale uid is survivable -- it should not be sent.
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: DEST }];
      if (text.includes("update public.entries")) return [{ id: ENTRY }];
      if (text.includes("select attempt from public.pipeline_jobs")) return [{ attempt: 7 }];
      return [];
    });

    await completeTranscription(ENTRY, "t_9", "the words", QUEUE, {
      entry_id: ENTRY,
      user_id: ANON,
    });

    // pgmq.send(queue, payload): args[0] is the queue name, args[1] the document.
    const payload = JSON.parse(find("pgmq.send")!.args[1] as string);
    expect(payload).toEqual({ entry_id: ENTRY, user_id: DEST, generation: 7 });
  });

  it("writes nothing when the entry disappears under the lock", async () => {
    let seen = 0;
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) {
        seen += 1;
        return seen === 1 ? [{ user_id: ANON }] : [];
      }
      return [];
    });

    // A hard delete between the two reads is not a re-own, and there is nothing to retry
    // against: the same false the guarded UPDATE would have returned.
    expect(
      await completeTranscription(ENTRY, "t_9", "the words", QUEUE, {
        entry_id: ENTRY,
        user_id: ANON,
      }),
    ).toBe(false);
    expect(find("update public.entries")).toBeUndefined();
  });
});
