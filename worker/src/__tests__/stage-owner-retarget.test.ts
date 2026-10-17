import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
// The subject is WHICH ACCOUNT these stages write under, not how they build their prompts.
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { analyzeStage } from "../stages/analyze.ts";
import { detectPersonsStage } from "../stages/detect-persons.ts";
import { mapRelationshipsStage } from "../stages/map-relationships.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * The stale-owner hole in every ENTRY_STAGES stage that writes account-scoped rows.
 *
 * `ctx.userId` is resolved ONCE, in processEntry, before the stage list runs, and the stage
 * list takes minutes. `claim_anonymous_data` (20260920000019) re-owns `entries` and
 * `pipeline_jobs` in one transaction, leaves `pipeline_jobs.attempt` alone, and deletes the
 * anonymous source account. So it can commit mid-stage and the generation fence notices
 * nothing — the generation genuinely did not move — while every account-scoped statement
 * the stage goes on to issue names a uid that no longer owns the entry and no longer
 * exists.
 *
 * ANON is the account the run started under; DEST is the account the claim moved the entry
 * to. Every assertion here is about which of those two ends up in the values of the write.
 */
const ANON = "anon-owner";
const DEST = "dest-owner";

const sqlMock = sql as unknown as Mock;

interface Issued {
  text: string;
  values: unknown[];
}
const calls = (): Issued[] =>
  sqlMock.mock.calls.map((call) => ({ text: (call[0] as string[]).join("?"), values: call.slice(1) }));
const matching = (fragment: string): Issued[] => calls().filter((c) => c.text.includes(fragment));
const only = (fragment: string): Issued => {
  const found = matching(fragment);
  expect(found, `expected exactly one query containing ${fragment}`).toHaveLength(1);
  return found[0]!;
};

/**
 * Answer the stage's reads, with the entry's owner coming from `owners` one read at a time
 * (the last value repeats). Two owner reads happen per re-target round: the unlocked guess
 * and the one under the lock.
 */
const stub = (owners: string[], holdsJob = true) => {
  let read = 0;
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes("select user_id from public.entries")) {
      const owner = owners[Math.min(read, owners.length - 1)];
      read += 1;
      return Promise.resolve(owner === undefined ? [] : [{ user_id: owner }]) as never;
    }
    if (query.includes("public.pipeline_jobs")) return Promise.resolve(holdsJob ? [{ ok: 1 }] : []) as never;
    // The parts roster the relationship names resolve against, in memory (GOO-1129).
    if (query.includes("select id, name, name_enc from public.parts")) {
      return Promise.resolve([
        { id: "manager", name: "The Manager", name_enc: null },
        { id: "critic", name: "The Critic", name_enc: null },
      ]) as never;
    }
    return Promise.resolve([]) as never;
  });
};

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: ANON,
  attempt: 3,
  transcript: "the manager and the critic again",
  cleanedTranscript: null,
  ...over,
});

const ANALYSIS: StageContext["analysis"] = {
  title: "Two Parts Talking",
  mood: { primary: "tense", score: 4 },
  themes: [],
  summary: "s",
  parts: [
    { name: "The Manager", roleCategory: "MANAGER", stance: null },
    { name: "The Critic", roleCategory: "PROTECTOR", stance: null },
  ],
  crisisDetected: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
  stub([DEST]);
});

describe("analyze writes the parts under the account the entry moved to", () => {
  // Pins the destructive half. `delete from public.entry_parts ... and user_id = <old uid>`
  // matches NOTHING once the claim has re-owned those rows, so a crisis entry re-owned
  // mid-analysis keeps the previous run's NON-crisis parts on screen — the exact GOO-659
  // outcome the fence exists to make impossible, reached by a different door.
  it("clears a crisis entry's parts under the destination, not the anonymous account", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "s", parts: [] }));

    await analyzeStage.run(ctx({ transcript: "I want to die" }));

    const del = only("delete from public.entry_parts");
    expect(del.values).toContain(DEST);
    expect(del.values).not.toContain(ANON);
  });

  // Pins the constructive half. Under the anonymous uid — which the claim deleted as its
  // last step — reconcile_part fails on the auth.users FK, and an ENTRY_STAGES throw is a
  // TERMINAL failure on an entry whose analysis actually succeeded.
  it("reconciles parts under the destination, not the anonymous account", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ parts: [{ name: "The Critic", roleCategory: "MANAGER" }] }),
    );

    await analyzeStage.run(ctx());

    const reconcile = only("reconcile_part");
    expect(reconcile.values[0]).toBe(DEST);
  });

  // The lock was taken on the stale uid too, so it serialised this transaction against
  // NOBODY: the destination's withdrawal confirming pass holds the DESTINATION's lock.
  it("locks the account the entry actually belongs to", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "s", parts: [] }));

    await analyzeStage.run(ctx({ transcript: "I want to die" }));

    expect(only("lock_account_for_write").values).toContain(DEST);
  });

  // The pre-lock read can only ever be a guess: the claim can commit while this
  // transaction is WAITING on the lock. The re-read under the lock is the one that counts,
  // and a disagreement comes round again rather than writing where it locked.
  it("re-targets when the claim commits while the lock is being waited on", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ parts: [{ name: "The Critic", roleCategory: "MANAGER" }] }),
    );
    // Round 1 guesses ANON and finds DEST under the lock; round 2 agrees on DEST.
    stub([ANON, DEST]);

    await analyzeStage.run(ctx());

    expect(matching("lock_account_for_write").map((c) => c.values[0])).toEqual([ANON, DEST]);
    // The round that disagreed wrote nothing at all — it is the round that locked the
    // account it had no business writing under.
    expect(only("reconcile_part").values[0]).toBe(DEST);
  });

  // Unreachable while a claim can move an entry at most once, and deliberately not a
  // throw: these are ENTRY_STAGES, where a throw fails an entry whose analysis is correct
  // and already paid for. `settleVendorSubmission` makes the same trade for the same reason.
  it("writes under the re-read owner rather than throwing when the re-targets run out", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ parts: [{ name: "The Critic", roleCategory: "MANAGER" }] }),
    );
    stub([ANON, DEST, ANON, DEST, ANON, DEST]);

    await expect(analyzeStage.run(ctx())).resolves.toBeUndefined();

    expect(matching("lock_account_for_write")).toHaveLength(3);
    expect(only("reconcile_part").values[0]).toBe(DEST);
  });

  // The generation fence is unchanged and still comes after the lock. It is asked once the
  // owner has settled, because its answer only means anything while this transaction holds
  // the right account's lock.
  it("still refuses to write when a newer generation has taken the job", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ parts: [{ name: "The Critic", roleCategory: "MANAGER" }] }),
    );
    stub([DEST], false);

    await analyzeStage.run(ctx());

    expect(matching("reconcile_part")).toHaveLength(0);
    const order = calls().map((c) => c.text);
    expect(order.findIndex((q) => q.includes("public.pipeline_jobs"))).toBeGreaterThan(
      order.findIndex((q) => q.includes("lock_account_for_write")),
    );
  });
});

describe("map-relationships writes under the account the entry moved to", () => {
  beforeEach(() => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        relationships: [
          { sourceName: "The Manager", targetName: "The Critic", type: "protective", strength: 0.8 },
        ],
      }),
    );
  });

  // Under the stale uid the part lookups return nothing and every relationship is skipped,
  // so the stage silently writes NOTHING — a failure with no error attached to it.
  it("resolves the part ids under the destination", async () => {
    await mapRelationshipsStage.run(ctx({ analysis: ANALYSIS }));

    for (const lookup of matching("select id, name, name_enc from public.parts")) {
      expect(lookup.values).toContain(DEST);
      expect(lookup.values).not.toContain(ANON);
    }
    // One roster read, matched in memory for every relationship (GOO-1129).
    expect(matching("select id, name, name_enc from public.parts")).toHaveLength(1);
  });

  it("inserts the relationship under the destination", async () => {
    await mapRelationshipsStage.run(ctx({ analysis: ANALYSIS }));

    const insert = only("insert into public.part_relationships");
    expect(insert.values).toContain(DEST);
    expect(insert.values).not.toContain(ANON);
  });

  it("locks the account the entry actually belongs to", async () => {
    await mapRelationshipsStage.run(ctx({ analysis: ANALYSIS }));

    expect(only("lock_account_for_write").values).toContain(DEST);
  });

  it("re-targets when the claim commits while the lock is being waited on", async () => {
    stub([ANON, DEST]);

    await mapRelationshipsStage.run(ctx({ analysis: ANALYSIS }));

    expect(matching("lock_account_for_write").map((c) => c.values[0])).toEqual([ANON, DEST]);
    expect(only("insert into public.part_relationships").values).toContain(DEST);
  });

  it("still refuses to write when a newer generation has taken the job", async () => {
    stub([DEST], false);

    await mapRelationshipsStage.run(ctx({ analysis: ANALYSIS }));

    expect(matching("insert into public.part_relationships")).toHaveLength(0);
    expect(matching("select id, name, name_enc from public.parts")).toHaveLength(0);
  });
});

describe("detect-persons has the same hole and closes it the same way", () => {
  beforeEach(() => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ persons: [{ name: "Sarah", relationship: "boss", kind: "person" }] }),
    );
  });

  // The stage between analyze and map-relationships wrote `reconcile_person(ctx.userId, …)`
  // with NO account lock and NO fence at all — the same account-scoped write as its two
  // neighbours, with none of the serialisation either of them had.
  it("reconciles persons under the destination, not the anonymous account", async () => {
    await detectPersonsStage.run(ctx());

    expect(only("reconcile_person").values[0]).toBe(DEST);
  });

  it("takes the account lock it never took, on the entry's actual owner", async () => {
    await detectPersonsStage.run(ctx());

    expect(only("lock_account_for_write").values).toContain(DEST);
  });

  it("refuses to write when a newer generation has taken the job", async () => {
    stub([DEST], false);

    await detectPersonsStage.run(ctx());

    expect(matching("reconcile_person")).toHaveLength(0);
  });

  it("re-targets when the claim commits while the lock is being waited on", async () => {
    stub([ANON, DEST]);

    await detectPersonsStage.run(ctx());

    expect(matching("lock_account_for_write").map((c) => c.values[0])).toEqual([ANON, DEST]);
    expect(only("reconcile_person").values[0]).toBe(DEST);
  });

  it("skips the fence for a run with no generation, which has no claim to check", async () => {
    await detectPersonsStage.run(ctx({ attempt: undefined }));

    expect(matching("public.pipeline_jobs")).toHaveLength(0);
    expect(only("reconcile_person").values[0]).toBe(DEST);
  });

  // GOO-976 (a): the part-name guard reads the parts of the account the entry moved to,
  // inside the locked transaction. The anonymous account's parts were re-owned by the claim,
  // so a read keyed on ctx.userId finds none and lets a part through as a person.
  it("reads the part names to guard against under the destination, after the re-target", async () => {
    stub([ANON, DEST]);
    const stubbed = sqlMock.getMockImplementation()!;
    sqlMock.mockImplementation((strings: unknown, ...values: unknown[]) => {
      const query = (strings as string[]).join("?");
      if (query.includes("select id, name, name_enc from public.parts")) {
        return Promise.resolve(values[0] === DEST ? [{ id: "part", name: "Sarah", name_enc: null }] : []) as never;
      }
      return stubbed(strings, ...values);
    });

    await detectPersonsStage.run(ctx());

    // KNOWN SUBJECTS reads parts too, on the pool before the model call; the guard's read is the
    // one inside the lock, after it (GOO-1129: opened names, canonicalized in memory).
    const reads = matching("select id, name, name_enc from public.parts");
    const texts = sqlMock.mock.calls.map((c: unknown[]) => (c[0] as string[]).join("?"));
    const lockAt = texts.map((t: string) => t.includes("lock_account_for_write")).lastIndexOf(true);
    const guardRead = texts.map((t: string) => t.includes("from public.parts")).lastIndexOf(true);
    expect(guardRead).toBeGreaterThan(lockAt);
    expect(reads.at(-1)!.values[0]).toBe(DEST);
    expect(matching("reconcile_person")).toHaveLength(0);
  });
});
