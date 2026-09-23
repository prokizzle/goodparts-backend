import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The withdrawal park writes NOTHING for an already-enriched entry (supersedes the
 * "defers to sweep" predicate this replaces).
 *
 * THE STATE. processEntry writes entries.status = 'enriched' and only then calls completeJob,
 * so a visibility-timeout redelivery can land between the two with the job still 'running'.
 * The park retires that delivery, and the question is whether it may also FINISH the job.
 *
 * It may not. drainStrandedCompletions (worker.ts) does not merely flip 'running' -> 'done':
 * on winning it replays everything processEntry owed after completeJob -- chargeTrialOnce,
 * sendEntryPush, endLiveActivities. db.ts is imported by push-sender.ts and apns-sender.ts,
 * so nothing here can reach any of them. Both halves of the sweep require j.status =
 * 'running', so a job finished here is permanently out of their reach and those three effects
 * are lost: the trial charge silently under-counting the user against submit_entry's
 * free-entry gate, a completion push never sent, and a Live Activity left running on the
 * device with nothing left to end it.
 *
 * The narrowed predicate that stood here before ("refuse any pair the sweep can see RIGHT
 * NOW") did not close that, because consumption is permanent and visibility is not: nothing
 * writes entries.updated_at while a pair sits stranded, so every pair inside the freshness
 * window was one the sweep WOULD have reached a grace later. claim_anonymous_data's bulk
 * re-own touches the entries row and re-sends the queue message in the same transaction,
 * which puts a delivery into exactly that window on the next poll.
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

import { parkWithdrawnMessage } from "../db.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

/**
 * An enriched entry whose delivery is being parked. Every OTHER read answers as generously as
 * it can -- an active withdrawal, a job row that would match a release -- so that a statement
 * appearing at all is the branch's own doing and not a responder starving it.
 */
function enrichedEntry() {
  h.setResponder((text) => {
    if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
    if (text.includes("pgmq.archive")) return [{ archived: true }];
    if (text.includes("select status from public.entries")) return [{ status: "enriched" }];
    if (text.includes("as active")) return [{ active: true }];
    if (text.includes("update public.pipeline_jobs")) return [{ attempt: 3 }];
    return [];
  });
}

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

beforeEach(() => h.reset());

describe("parkWithdrawnMessage leaves an enriched pair entirely alone", () => {
  it("retires the delivery and makes no pipeline_jobs write of any kind", async () => {
    enrichedEntry();

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 0);

    // The archive is the whole point of the park: the lease is retired so it stops
    // redelivering into the read ceiling.
    expect(texts().some((t) => t.includes("pgmq.archive"))).toBe(true);
    // And nothing else. Not the once-only completion (which would consume the transition the
    // sweep needs), not the release (which would strand the job 'pending' behind a finished
    // entry that reinstate_account_processing never selects), not a replacement message.
    expect(texts().some((t) => t.includes("update public.pipeline_jobs"))).toBe(false);
    expect(texts().some((t) => t.includes("set status = 'done'"))).toBe(false);
    expect(texts().some((t) => t.includes("update public.entries"))).toBe(false);
    expect(texts().some((t) => t.includes("pgmq.send"))).toBe(false);
  });

  it("leaves the pair even when this delivery could name the generation and the job is old", async () => {
    // The shape the removed fast path was written for, and the one it got wrong: an abandoned
    // run, a delivery that can name its generation, a job row quiet for a long time. Nothing
    // about that combination entitles this code path to the transition, because it cannot
    // replay what the transition owes.
    enrichedEntry();

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 2);

    expect(texts().some((t) => t.includes("update public.pipeline_jobs"))).toBe(false);
    // No clock is consulted either: neither the abandoned-job heartbeat that used to gate the
    // transition nor the sweep's grace. There is no decision left here to make.
    expect(texts().some((t) => t.includes("15 minutes"))).toBe(false);
    expect(h.recorded.some((q) => q.args.includes(120))).toBe(false);
  });

  it("reads the entry status before anything could have written, and returns on 'enriched'", async () => {
    enrichedEntry();

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 0);

    const order = texts();
    const archive = order.findIndex((t) => t.includes("pgmq.archive"));
    const status = order.findIndex((t) => t.includes("select status from public.entries"));
    // The status read is what decides, and the early return below it is load-bearing: falling
    // through would set the job 'pending' at stage 'received' while the entries update's own
    // whitelist excludes 'enriched' and leaves the entry finished.
    expect(status).toBeGreaterThan(archive);
    expect(order.indexOf("COMMIT")).toBe(order.length - 1);
    expect(order.slice(status + 1, order.length - 1)).toEqual([]);
  });

  it("still releases a job that has not reached 'enriched'", async () => {
    // The branch is scoped to the finished entry; everything earlier in the pipeline is still
    // parked the ordinary way -- released, reset to 'received', and left for reinstatement.
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("pgmq.archive")) return [{ archived: true }];
      if (text.includes("select status from public.entries")) return [{ status: "analyzing" }];
      if (text.includes("as active")) return [{ active: true }];
      if (text.includes("update public.pipeline_jobs")) return [{ attempt: 3 }];
      return [];
    });

    await parkWithdrawnMessage("entry_pipeline", 4, ENTRY, USER, 0);

    expect(texts().some((t) => t.includes("set status = 'pending'"))).toBe(true);
    expect(texts().some((t) => t.includes("set status = 'received'"))).toBe(true);
  });
});
