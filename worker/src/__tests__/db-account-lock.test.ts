import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The two db.ts writers that have to agree with the withdrawal confirming pass about which
 * account lock they are under, and about which account's job they are releasing.
 *
 * db.ts is mocked wholesale by the rest of the unit suite, so nothing there sees the SQL it
 * actually emits. Here the postgres.js client itself is the double, which is the only level
 * at which "was the lock taken before the write" is a question a unit test can ask.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let respond: (text: string) => unknown[] = () => [];

  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    const text = strings.join(" ? ");
    recorded.push({ text, args });
    return Promise.resolve(respond(text));
  }
  (tag as unknown as { begin: unknown }).begin = async (
    cb: (tx: typeof tag) => Promise<unknown>,
  ) => {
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

import { completeTranscription, failTranscription, parkWithdrawnMessage } from "../db.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

function indexOfMatch(needle: string): number {
  return texts().findIndex((t) => t.includes(needle));
}

beforeEach(() => h.reset());

describe("failTranscription", () => {
  it("takes the account lock before it fails the entry and registers the transcript", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("update public.entries")) return [{ id: ENTRY, user_id: USER }];
      return [];
    });

    expect(await failTranscription(ENTRY, "t_9", "entry gave up", "job gave up")).toBe(true);

    const lock = indexOfMatch("lock_account_for_write");
    const fail = indexOfMatch("update public.entries");
    const register = indexOfMatch("insert into public.deletion_register");

    // Unlocked, this transaction can commit a provider id and its deletion row between the
    // confirming pass's readiness snapshot and record_withdrawal_effective, and the episode
    // is stamped enforced with a vendor copy nobody asked AssemblyAI to erase.
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(fail);
    expect(lock).toBeLessThan(register);
    expect(h.recorded[lock]!.args).toContain(USER);
    expect(lock).toBeGreaterThan(texts().indexOf("BEGIN"));
    expect(lock).toBeLessThan(texts().indexOf("COMMIT"));
  });

  it("writes nothing for an entry that no longer exists", async () => {
    h.setResponder(() => []);

    expect(await failTranscription(ENTRY, "t_9", "entry gave up", "job gave up")).toBe(false);

    expect(indexOfMatch("update public.entries")).toBe(-1);
  });
});

describe("parkWithdrawnMessage", () => {
  it("releases the job for the owner it verified, not for the entry alone", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("pgmq.archive")) return [{ archived: true }];
      if (text.includes("as active")) return [{ active: true }];
      if (text.includes("update public.pipeline_jobs")) return [{ attempt: 3 }];
      return [];
    });

    await parkWithdrawnMessage("transcription", 4, ENTRY, USER, 2);

    const release = h.recorded[indexOfMatch("update public.pipeline_jobs")]!;
    // A claim that moved the entry makes the release the destination's job. Keyed on
    // entry_id alone this statement would reset it under the source uid and, when the
    // source is not withdrawn, re-send a message naming an account that no longer owns it.
    expect(release.text).toContain("user_id = ");
    expect(release.args).toContain(USER);
  });

  it("retires an already-enriched delivery without releasing its job", async () => {
    // processEntry writes 'enriched' before completeJob. A redelivery landing in that window
    // used to reset the running job to 'pending': the live run's completeJob then matched
    // nothing (no trial charge, no push, no post-enrichment), and the pending job sat behind
    // an entry reinstate_account_processing never selects -- it replays entry_pipeline only
    // for entries at 'received' -- so nothing drove it after reinstatement either.
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("pgmq.archive")) return [{ archived: true }];
      if (text.includes("select status from public.entries")) return [{ status: "enriched" }];
      if (text.includes("as active")) return [{ active: true }];
      if (text.includes("update public.pipeline_jobs")) return [{ attempt: 3 }];
      return [];
    });

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 0);

    expect(indexOfMatch("pgmq.archive")).toBeGreaterThanOrEqual(0);
    // Nothing is RELEASED: no reset to 'pending', no entry dragged back to 'received', no
    // replacement message. The completion belongs to the run that wrote 'enriched'.
    expect(indexOfMatch("set status = 'pending'")).toBe(-1);
    expect(indexOfMatch("set status = 'received'")).toBe(-1);
    expect(indexOfMatch("pgmq.send")).toBe(-1);
  });

  it("retires an already-enriched delivery even when the withdrawal was already lifted", async () => {
    // The same window, reached from the other side. Copilot's question was whether the
    // release/update branch is still reachable after the entry is 'enriched' -- and the
    // reinstated path is where it would be, because that branch does more than release: it
    // resets the entry to 'received' and SENDS A REPLACEMENT MESSAGE. Pre-fix, a redelivery
    // landing here after the user reinstated would re-run the whole stage list on a finished
    // entry at full LLM cost, and still break the live run's completeJob.
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("pgmq.archive")) return [{ archived: true }];
      if (text.includes("select status from public.entries")) return [{ status: "enriched" }];
      if (text.includes("as active")) return [{ active: false }];
      if (text.includes("update public.pipeline_jobs")) return [{ attempt: 3 }];
      return [];
    });

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 0);

    // The status read is what decides it, and it has to happen before anything writes.
    const status = indexOfMatch("select status from public.entries");
    expect(status).toBeGreaterThan(indexOfMatch("pgmq.archive"));
    expect(indexOfMatch("set status = 'pending'")).toBe(-1);
    expect(indexOfMatch("set status = 'received'")).toBe(-1);
    expect(indexOfMatch("pgmq.send")).toBe(-1);
    // And the delivery is still retired: leaving it leased only redelivers until the read
    // ceiling fails a finished entry.
    expect(indexOfMatch("pgmq.archive")).toBeGreaterThanOrEqual(0);
  });

  it("makes no pipeline_jobs write at all for an enriched entry", async () => {
    // This branch used to FINISH the job here -- 'running' -> 'done' at 'enriched' -- for a
    // pair whose run looked abandoned. Taking that transition consumed it: both halves of
    // drainStrandedCompletions require j.status = 'running', and the sweep is the only
    // finisher that can also replay chargeTrialOnce, sendEntryPush and endLiveActivities,
    // because db.ts cannot import push-sender.ts or apns-sender.ts. See
    // park-leaves-enriched-pair.test.ts for the full argument.
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("pgmq.archive")) return [{ archived: true }];
      if (text.includes("select status from public.entries")) return [{ status: "enriched" }];
      if (text.includes("as active")) return [{ active: true }];
      if (text.includes("update public.pipeline_jobs")) return [{ attempt: 3 }];
      return [];
    });

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 0);

    expect(indexOfMatch("update public.pipeline_jobs")).toBe(-1);
    expect(indexOfMatch("set status = 'done'")).toBe(-1);
    expect(indexOfMatch("pgmq.archive")).toBeGreaterThanOrEqual(0);
  });

  it("still releases an entry-pipeline job that has not reached 'enriched'", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("pgmq.archive")) return [{ archived: true }];
      if (text.includes("select status from public.entries")) return [{ status: "analyzing" }];
      if (text.includes("as active")) return [{ active: true }];
      if (text.includes("update public.pipeline_jobs")) return [{ attempt: 3 }];
      return [];
    });

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 0);

    // The reset back to 'received' is what reinstatement's replay predicate looks for.
    expect(indexOfMatch("update public.pipeline_jobs")).toBeGreaterThanOrEqual(0);
    expect(indexOfMatch("update public.entries")).toBeGreaterThanOrEqual(0);
  });

  it("leaves the message leased when the entry moved to another account", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) {
        return [{ user_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" }];
      }
      return [];
    });

    await parkWithdrawnMessage("transcription", 4, ENTRY, USER, 2);

    expect(indexOfMatch("pgmq.archive")).toBe(-1);
    expect(indexOfMatch("update public.pipeline_jobs")).toBe(-1);
  });
});

describe("completeTranscription", () => {
  function respondToTheHappyPath(): void {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("update public.entries")) return [{ id: ENTRY }];
      if (text.includes("select attempt from public.pipeline_jobs")) return [{ attempt: 2 }];
      return [];
    });
  }

  it("takes the account lock before it writes the entry and enqueues the pipeline", async () => {
    respondToTheHappyPath();

    expect(
      await completeTranscription(ENTRY, "t_9", "the words", "entry_pipeline", {
        entry_id: ENTRY,
        user_id: USER,
      }),
    ).toBe(true);

    const lock = indexOfMatch("lock_account_for_write");
    const write = indexOfMatch("update public.entries");
    const send = indexOfMatch("pgmq.send");

    // An empty q_entry_pipeline is one of the things the withdrawal confirming pass reads to
    // decide an episode is enforced, and this transaction's send is invisible to it until
    // commit. Unlocked, the confirming pass can snapshot the queues while this transaction is
    // still open, stamp effective_at, and commit -- and then this one commits work enqueued
    // for an account already reported as no longer being processed.
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(write);
    expect(lock).toBeLessThan(send);
    expect(h.recorded[lock]!.args).toContain(USER);
    expect(lock).toBeGreaterThan(texts().indexOf("BEGIN"));
    expect(lock).toBeLessThan(texts().indexOf("COMMIT"));
  });

  it("writes nothing for an entry that no longer exists", async () => {
    h.setResponder(() => []);

    expect(
      await completeTranscription(ENTRY, "t_9", "the words", "entry_pipeline", {
        entry_id: ENTRY,
        user_id: USER,
      }),
    ).toBe(false);

    // Same false the guarded UPDATE would have returned; the owner read is only there to
    // name the lock, so it may not turn a missing entry into a different outcome.
    expect(indexOfMatch("update public.entries")).toBe(-1);
    expect(indexOfMatch("pgmq.send")).toBe(-1);
  });
});
