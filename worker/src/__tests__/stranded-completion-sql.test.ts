import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The SQL half of the stranded-completion recovery (GOO-685).
 *
 * THE STATE UNDER TEST is (entries.status = 'enriched', pipeline_jobs.status = 'running').
 * processEntry writes the first and then calls completeJob, so any instance death between
 * those two statements leaves it — and every existing recovery passes it over:
 * reconcile_abandoned_pipeline_jobs excludes 'enriched' deliberately, both transcription
 * sweeps require 'transcribing', and reinstate_account_processing replays only 'received'.
 *
 * Same doubling strategy as db-account-lock.test.ts: postgres.js itself is the double, which
 * is the only level at which "which predicate did it actually emit, and inside which
 * transaction" is a question a unit test can ask.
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

import { config } from "../config.ts";
import {
  findStrandedCompletions,
  finishStrandedCompletion,
  STRANDED_COMPLETION_GRACE_SECONDS,
} from "../db.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

function find(needle: string): { text: string; args: unknown[] } | undefined {
  return h.recorded.find((q) => q.text.includes(needle));
}

beforeEach(() => h.reset());

describe("the staleness bound is independent of the pgmq lease", () => {
  /**
   * THE ARITHMETIC THAT MADE A MESSAGE-DRIVEN RESCUE UNREACHABLE.
   *
   * parkWithdrawnMessage once finished this pair itself, guarded on the same 15-minute
   * heartbeat reconcile_abandoned_pipeline_jobs uses — the same number as PGMQ_VT_SECONDS.
   * A dead run wrote its last heartbeat X seconds into its own 900-second lease, so the
   * first redelivery arrives at lease-start + 900 + δ and `updated_at < now() - 15 minutes`
   * reduces to X < δ, δ being the poll gap. A run that reached 'enriched' has X in the
   * minutes, so the guard matched nothing on the one delivery that could have acted on it —
   * while the archive beside it had already destroyed the last driver. That branch is gone
   * (park-leaves-enriched-pair.test.ts has why); this sweep needs no delivery at all.
   *
   * A bound EQUAL TO OR LONGER THAN the lease can never fire on the delivery that carries
   * it. This pins the property, not the number: raise the grace past the lease and this
   * fails, which is the regression that produced the stranded pair in the first place.
   */
  it("is shorter than one visibility timeout", () => {
    expect(STRANDED_COMPLETION_GRACE_SECONDS).toBeLessThan(config.visibilityTimeoutSec);
  });

  /**
   * And the other direction: the window it must outlast is ONE statement (processEntry
   * writes 'enriched' and the next thing it does is completeJob), not one stage. A grace
   * under a few seconds would start racing a live run's own round trip.
   */
  it("still leaves a live run far more than its one remaining statement", () => {
    expect(STRANDED_COMPLETION_GRACE_SECONDS).toBeGreaterThanOrEqual(60);
  });
});

describe("findStrandedCompletions", () => {
  it("selects only the enriched/running pair, on both clocks, bounded by the limit", async () => {
    h.setResponder(() => [{ entry_id: ENTRY, user_id: USER, attempt: 3 }]);

    const rows = await findStrandedCompletions(20);

    expect(rows).toEqual([{ entryId: ENTRY, userId: USER, attempt: 3 }]);
    const q = find("from public.pipeline_jobs j")!;
    expect(q).toBeDefined();
    expect(q.text).toContain("j.status = 'running'");
    expect(q.text).toContain("e.status = 'enriched'");
    // BOTH clocks. entries.updated_at alone would misread a legacy no-generation message
    // re-claiming an already-enriched entry: the pair is real but the run is alive, and
    // claimJob/setJobStage are what prove it by bumping the job row.
    expect(q.text).toContain("e.updated_at < now() -");
    expect(q.text).toContain("j.updated_at < now() -");
    expect(q.text).toContain("limit");
    expect(q.args).toContain(20);
    expect(q.args).toContain(STRANDED_COMPLETION_GRACE_SECONDS);
  });

  it("reads each entry's source, so the sweep can withhold an import's push (GOO-620)", async () => {
    h.setResponder(() => [{ entry_id: ENTRY, user_id: USER, attempt: 2, source: "import" }]);

    const rows = await findStrandedCompletions(20);

    expect(find("from public.pipeline_jobs j")!.text).toContain("e.source");
    expect(rows).toEqual([{ entryId: ENTRY, userId: USER, attempt: 2, source: "import" }]);
  });
});

describe("finishStrandedCompletion", () => {
  /** Let only the pipeline_jobs UPDATE match, as a real stranded pair would. */
  function transitionApplies(): void {
    h.setResponder((text) =>
      text.includes("update public.pipeline_jobs") ? [{ entry_id: ENTRY }] : [],
    );
  }

  it("makes completeJob's own once-only transition, guarded on every part of the pair", async () => {
    transitionApplies();

    expect(await finishStrandedCompletion(ENTRY, USER, 3)).toBe(true);

    const q = find("update public.pipeline_jobs")!;
    expect(q.text).toContain("status = 'done'");
    expect(q.text).toContain("stage = 'enriched'");
    // 'running' is what makes this the SAME transition completeJob makes, so a live run and
    // this sweep cannot both own the completion — whichever lands first is the only winner.
    expect(q.text).toContain("j.status = 'running'");
    // The generation, re-checked here rather than trusted from the scan: a reanalysis
    // committing in between advances it (and puts the entry back to 'received').
    expect(q.text).toContain("j.attempt =");
    expect(q.text).toContain("e.status = 'enriched'");
    expect(q.text).toContain("e.updated_at < now() -");
    expect(q.text).toContain("j.updated_at < now() -");
    expect(q.args).toContain(ENTRY);
    expect(q.args).toContain(USER);
    expect(q.args).toContain(3);
  });

  it("enqueues post_enrichment inside the same transaction as the transition", async () => {
    transitionApplies();

    await finishStrandedCompletion(ENTRY, USER, 3);

    const order = texts();
    const begin = order.indexOf("BEGIN");
    const update = order.findIndex((t) => t.includes("update public.pipeline_jobs"));
    const send = order.findIndex((t) => t.includes("pgmq.send"));
    const commit = order.indexOf("COMMIT");
    expect(begin).toBeGreaterThanOrEqual(0);
    // This is the LAST chance to queue post-enrichment for this entry. A transition that
    // committed without it would leave the entry permanently with no embedding, no
    // summaries and no suggested prompts, and nothing would ever notice.
    expect(update).toBeGreaterThan(begin);
    expect(send).toBeGreaterThan(update);
    expect(send).toBeLessThan(commit);
    const payload = JSON.parse(find("pgmq.send")!.args[0] as string);
    expect(payload).toEqual({ entry_id: ENTRY, user_id: USER, generation: 3 });
  });

  it("finishes without enqueuing when the withdrawal it reads under the lock is active", async () => {
    h.setResponder((text) => {
      if (text.includes("update public.pipeline_jobs")) return [{ entry_id: ENTRY }];
      if (text.includes("processing_withdrawals")) return [{ active: true }];
      return [];
    });

    expect(await finishStrandedCompletion(ENTRY, USER, 3)).toBe(true);

    expect(find("update public.pipeline_jobs")).toBeDefined();
    expect(find("pgmq.send")).toBeUndefined();
  });

  it("sends nothing and reports false when another owner already completed the job", async () => {
    h.setResponder(() => []); // the transition matched no row

    expect(await finishStrandedCompletion(ENTRY, USER, 3)).toBe(false);

    expect(find("pgmq.send")).toBeUndefined();
  });
});
