import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The post-enrichment enqueue, which is evidence and not just work.
 *
 * confirmOneCollectionWithdrawal proves "queued jobs stopped" for an account by finding
 * q_post_enrichment empty for it, then stamps effective_at. processEntry's completion sends
 * to that same queue — through the unlocked primitive, with no re-read of the gate since the
 * one it took before the stages, minutes earlier. So the stamp and the send were free to
 * interleave either way round, and one of the two orders writes effective_at and then puts a
 * message for that account on the queue the stamp just certified empty.
 *
 * What closes it is not a fresher read. It is taking the SAME lock the confirming pass holds
 * across its readiness snapshot, so there is no interleaving left to lose: either this
 * transaction commits first and the pass sees the message, or the pass commits first and the
 * check here sees the withdrawal.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let depth = 0;
  let withdrawn = false;
  let present = true;
  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    const text = strings.join(" ? ");
    recorded.push({ text: (depth > 0 ? "tx: " : "") + text, args });
    if (text.includes("processing_withdrawals")) return Promise.resolve([{ withdrawn }]);
    if (text.includes("as present")) return Promise.resolve([{ present }]);
    return Promise.resolve([]);
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => {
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
    setWithdrawn(v: boolean) {
      withdrawn = v;
    },
    setPresent(v: boolean) {
      present = v;
    },
    reset() {
      recorded.length = 0;
      depth = 0;
      withdrawn = false;
      present = true;
    },
  };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));

import { enqueueUnlessWithdrawn } from "../withdrawalGate.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const PAYLOAD = { entry_id: "e1", user_id: USER, generation: 3 };

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

beforeEach(() => h.reset());

describe("enqueueUnlessWithdrawn", () => {
  it("locks the account, re-reads the withdrawal and sends, all in one transaction", async () => {
    expect(await enqueueUnlessWithdrawn("post_enrichment", USER, PAYLOAD)).toBe("enqueued");

    const seq = texts();
    const begin = seq.indexOf("BEGIN");
    const commit = seq.indexOf("COMMIT");
    const lock = seq.findIndex((t) => t.includes("lock_account_for_write"));
    const check = seq.findIndex((t) => t.includes("processing_withdrawals"));
    const send = seq.findIndex((t) => t.includes("pgmq.send"));

    expect(begin).toBeGreaterThanOrEqual(0);
    // The lock FIRST, and the send inside the same transaction. A send that commits on its
    // own can be straddled by the confirming pass however fresh the read before it was.
    expect(lock).toBe(begin + 1);
    expect(check).toBeGreaterThan(lock);
    expect(send).toBeGreaterThan(check);
    expect(send).toBeLessThan(commit);
  });

  it("sends nothing when the withdrawal committed while the stages ran", async () => {
    h.setWithdrawn(true);

    expect(await enqueueUnlessWithdrawn("post_enrichment", USER, PAYLOAD)).toBe("stopped");

    expect(texts().some((t) => t.includes("pgmq.send"))).toBe(false);
  });

  it("sends the payload as a jsonb OBJECT", async () => {
    await enqueueUnlessWithdrawn("post_enrichment", USER, PAYLOAD);

    const send = h.recorded.find((q) => q.text.includes("pgmq.send"))!;
    // ::text::jsonb, not a bare ::jsonb — see db.ts's enqueue. A bare cast lands a quoted
    // document, and `message->>'user_id'` on a string is NULL, so every server-side
    // predicate over the queue silently matches nothing. The readiness clause this gate
    // exists to serve is one of those predicates.
    expect(send.text).toContain("::text::jsonb");
    expect(send.args).toEqual(["post_enrichment", JSON.stringify(PAYLOAD)]);
  });

  it("sends unlocked for an owner that cannot be locked", async () => {
    // Same exemption collectionGate makes: a non-uuid owner never reaches the withdrawal
    // table, and lock_account_for_write(uuid) would raise 22P02 on it.
    expect(await enqueueUnlessWithdrawn("post_enrichment", "u1", PAYLOAD)).toBe("enqueued");

    expect(texts()).not.toContain("BEGIN");
    expect(texts().some((t) => t.includes("pgmq.send"))).toBe(true);
  });

  // GOO-859: an account deletion purges the queues under this same lock. A send that ran after
  // that commit would name a deleted uid, so under the lock the entry (or the account) must
  // still exist.
  it("sends nothing and reports gone when the entry no longer exists under this owner", async () => {
    const ENTRY = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    h.setPresent(false);
    expect(await enqueueUnlessWithdrawn("post_enrichment", USER, { ...PAYLOAD, entry_id: ENTRY })).toBe("gone");

    const seq = texts();
    const lock = seq.findIndex((t) => t.includes("lock_account_for_write"));
    const exists = seq.findIndex((t) => t.includes("public.entries") && t.includes("as present"));
    expect(exists).toBeGreaterThan(lock);
    expect(h.recorded.find((q) => q.text.includes("public.entries"))?.args).toEqual([ENTRY, USER]);
    expect(seq.some((t) => t.includes("pgmq.send"))).toBe(false);
  });

  it("checks the account itself when the payload names no entry", async () => {
    h.setPresent(false);
    expect(await enqueueUnlessWithdrawn("seed_prompts", USER, { user_id: USER })).toBe("gone");
    expect(texts().some((t) => t.includes("auth.users") && t.includes("as present"))).toBe(true);
    expect(texts().some((t) => t.includes("pgmq.send"))).toBe(false);
  });

  it("still sends when the entry exists under this owner", async () => {
    const ENTRY = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    expect(await enqueueUnlessWithdrawn("post_enrichment", USER, { ...PAYLOAD, entry_id: ENTRY })).toBe("enqueued");
    expect(texts().some((t) => t.includes("pgmq.send"))).toBe(true);
  });
});
