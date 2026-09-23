import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * finishStrandedCompletion serialises its post_enrichment send with withdrawal enforcement.
 *
 * THE RACE. The sweep's caller reads collectionGate outside any transaction. The writer then
 * commits `pgmq.send('post_enrichment', ...)` -- and an empty q_post_enrichment for the
 * account is one of the four things confirmOneCollectionWithdrawal reads before it stamps
 * effective_at. Its readiness has NO clause an ('enriched', 'running') pair matches (the only
 * pipeline_jobs clause requires the entry to be 'transcribing'), so nothing holds the stamp
 * back while this sweep is mid-flight:
 *
 *   t1  the sweep reads the gate -> "proceed"
 *   t2  the user withdraws
 *   t3  confirmEnforcedCollectionWithdrawals takes the account lock, finds all four queues
 *       empty because the sweep has not committed, and stamps effective_at with
 *       unerased_vendor_copies = 0
 *   t4  the sweep commits, putting LLM work on q_post_enrichment for that account
 *
 * record_withdrawal_effective refuses a second stamp, so the record is permanently false.
 * 20260923000011 describes the identical timeline for reconcile_abandoned_pipeline_jobs, and
 * gave that sweep the lock and the gate -- which is also what retired the "no account lock"
 * justification this function used to carry.
 *
 * enqueueUnlessWithdrawn is the function written for this race and it cannot be used here: it
 * puts the send in a SECOND transaction, and once the transition commits the pair is
 * unreachable (both halves require j.status = 'running'), so a crash in between loses the
 * embedding, summaries and prompts for good. The lock and the gate therefore come inside.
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

import { finishStrandedCompletion } from "../db.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

function find(needle: string): { text: string; args: unknown[] } | undefined {
  return h.recorded.find((q) => q.text.includes(needle));
}

/** The transition matches, and the account has or has not withdrawn under the lock. */
function pair(withdrawn: boolean): void {
  h.setResponder((text) => {
    if (text.includes("update public.pipeline_jobs")) return [{ entry_id: ENTRY }];
    if (text.includes("processing_withdrawals")) return [{ active: withdrawn }];
    return [];
  });
}

beforeEach(() => h.reset());

describe("finishStrandedCompletion takes the account lock", () => {
  it("locks before it writes the job or reads the withdrawal, inside the transaction", async () => {
    pair(false);

    expect(await finishStrandedCompletion(ENTRY, USER, 3)).toBe(true);

    const order = texts();
    const begin = order.indexOf("BEGIN");
    const lock = order.findIndex((t) => t.includes("lock_account_for_write"));
    const update = order.findIndex((t) => t.includes("update public.pipeline_jobs"));
    const gate = order.findIndex((t) => t.includes("processing_withdrawals"));
    const send = order.findIndex((t) => t.includes("pgmq.send"));
    const commit = order.indexOf("COMMIT");

    expect(lock).toBeGreaterThan(begin);
    // FIRST, before the row lock the UPDATE takes. 20260923000011 locks accounts and then
    // updates pipeline_jobs; acquiring the two in the opposite order is a deadlock.
    expect(lock).toBeLessThan(update);
    // And a gate read taken without the lock already held is not a gate.
    expect(lock).toBeLessThan(gate);
    expect(send).toBeLessThan(commit);
    expect(h.recorded[lock]!.args).toContain(USER);
  });

  it("re-reads the withdrawal under the lock and drops post_enrichment on it", async () => {
    pair(true);

    // Still true: the completion itself is not collection. The work finished BEFORE the
    // withdrawal, and leaving the job 'running' would only make it disagree with an entry the
    // user can already read.
    expect(await finishStrandedCompletion(ENTRY, USER, 3)).toBe(true);

    expect(find("update public.pipeline_jobs")).toBeDefined();
    const gate = find("processing_withdrawals")!;
    expect(gate.text).toContain("scope = 'collection'");
    expect(gate.text).toContain("reinstated_at is null");
    expect(gate.args).toContain(USER);
    // queueWithdrawalAction('post_enrichment') is 'drop', applied to a fact read under the
    // lock rather than to a boolean the caller decided somewhere else.
    expect(find("pgmq.send")).toBeUndefined();
  });

  it("sends when the account has not withdrawn under the lock", async () => {
    pair(false);

    await finishStrandedCompletion(ENTRY, USER, 3);

    const payload = JSON.parse(find("pgmq.send")!.args[0] as string);
    expect(payload).toEqual({ entry_id: ENTRY, user_id: USER, generation: 3 });
  });

  it("does not read the withdrawal at all when the transition matched nothing", async () => {
    h.setResponder(() => []); // the once-only 'running' -> 'done' went to someone else

    expect(await finishStrandedCompletion(ENTRY, USER, 3)).toBe(false);

    expect(find("processing_withdrawals")).toBeUndefined();
    expect(find("pgmq.send")).toBeUndefined();
  });

  it("does not drive lock_account_for_write with something that is not a uuid", async () => {
    // findStrandedCompletions reads user_id from entries, a uuid column, so production cannot
    // get here. The guard is the shape collectionGate and enqueueUnlessWithdrawn both use, and
    // it keeps a literal id from raising 22P02 on a path production never takes.
    pair(false);

    await finishStrandedCompletion(ENTRY, "not-a-uuid", 3);

    expect(find("lock_account_for_write")).toBeUndefined();
    expect(find("processing_withdrawals")).toBeUndefined();
    expect(find("pgmq.send")).toBeDefined();
  });
});
