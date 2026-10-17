import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
// The subject is WHICH writes this stage is allowed to make, not how it builds its prompt.
// withPartsRoster reads the user's corrected parts through the same `sql` stub and would
// otherwise throw on its undefined result, failing this suite somewhere unrelated.
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { mapRelationshipsStage } from "../stages/map-relationships.ts";
import type { StageContext } from "../stages/types.ts";

// Cast through `Mock` for the same reason analyze-crisis-fence.test.ts does: postgres.js's
// `Sql` is a deeply overloaded callable and matching a mock implementation against its full
// overload set blows TypeScript's instantiation depth (TS2589).
const sqlMock = sql as unknown as Mock;

/** Every query this stage issues, in order, as flattened text. */
const queries = () => sqlMock.mock.calls.map((call) => (call[0] as string[]).join("?"));
const issued = (fragment: string) => queries().some((q) => q.includes(fragment));

const analysis = (): StageContext["analysis"] => ({
  title: "Two Parts Talking",
  mood: { primary: "tense", score: 4 },
  themes: [],
  summary: "s",
  parts: [
    { name: "The Manager", roleCategory: "MANAGER", stance: null },
    { name: "The Critic", roleCategory: "PROTECTOR", stance: null },
  ],
  crisisDetected: false,
});

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: "owner",
  transcript: "the manager and the critic again",
  cleanedTranscript: null,
  analysis: analysis(),
  ...over,
});

/** The job is `holds`-held by this run's generation; every other read answers one part row. */
const claimHeldBy = (holds: boolean) =>
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes("public.pipeline_jobs")) return Promise.resolve(holds ? [{ ok: 1 }] : []) as never;
    // The parts roster the relationship names resolve against, in memory (GOO-1129).
    if (query.includes("select id, name, name_enc from public.parts")) {
      return Promise.resolve([
        { id: "manager", name: "The Manager", name_enc: null },
        { id: "critic", name: "The Critic", name_enc: null },
      ]) as never;
    }
    return Promise.resolve([]) as never;
  });

beforeEach(() => {
  vi.clearAllMocks();
  claimHeldBy(true);
  vi.mocked(chat).mockResolvedValue(
    JSON.stringify({
      relationships: [
        { sourceName: "The Manager", targetName: "The Critic", type: "protective", strength: 0.8 },
      ],
    }),
  );
});

describe("the relationship writes are fenced on the claim", () => {
  // Pins finding 2. Against the unfixed stage the ONLY guard was `ctx.analysis
  // ?.crisisDetected` at the top — this run's own in-memory analysis, decided before the LLM
  // call. A newer crisis generation can claim the job and clear the entry's parts while that
  // call is in flight; the stale ordinary run passed the guard and upserted relationships
  // afterwards, recreating a parts graph for the parts the crisis run had just removed. The
  // same hole analyze.ts closed for entry_parts (GOO-659), closed the same way.
  it("does not write relationships when a newer run has taken the job", async () => {
    claimHeldBy(false);

    await mapRelationshipsStage.run(ctx({ attempt: 3 }));

    expect(issued("insert into public.part_relationships")).toBe(false);
  });

  it("asks the fence INSIDE the account lock, not before it", async () => {
    // Ordering is the whole fix. A fence taken before lock_account_for_write is only a fence
    // until the lock blocks: this run then waits behind the crisis run's transaction and
    // everything it checked beforehand is stale by the time it is let through.
    claimHeldBy(false);

    await mapRelationshipsStage.run(ctx({ attempt: 3 }));

    const order = queries();
    const lock = order.findIndex((q) => q.includes("lock_account_for_write"));
    const fence = order.findIndex((q) => q.includes("public.pipeline_jobs"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(fence).toBeGreaterThan(lock);
  });

  it("does not even resolve the part ids for a superseded run", async () => {
    // The lookups are reads, but they are reads of the state the crisis run has just
    // changed; issuing them would mean the fence sits after the work rather than before it.
    claimHeldBy(false);

    await mapRelationshipsStage.run(ctx({ attempt: 3 }));

    expect(issued("select id, name, name_enc from public.parts")).toBe(false);
  });

  it("writes normally while the run still holds the claim", async () => {
    await mapRelationshipsStage.run(ctx({ attempt: 3 }));

    expect(issued("insert into public.part_relationships")).toBe(true);
  });

  it("skips the fence for a run with no generation, which has no claim to check", async () => {
    // POST_ENRICHMENT_STAGES and legacy deliveries carry no attempt; they keep the old
    // permissive behaviour rather than being refused wholesale by a fence they cannot
    // satisfy. The account lock is still taken.
    claimHeldBy(false);

    await mapRelationshipsStage.run(ctx());

    expect(issued("public.pipeline_jobs")).toBe(false);
    expect(issued("lock_account_for_write")).toBe(true);
    expect(issued("insert into public.part_relationships")).toBe(true);
  });

  it("still returns before the model call for an analysis that is itself a crisis", async () => {
    // The in-memory check is not removed — it is just no longer the only one. It saves the
    // LLM call for the run that already knows, which the transactional fence cannot.
    await mapRelationshipsStage.run(ctx({ attempt: 3, analysis: { ...analysis()!, crisisDetected: true } }));

    expect(chat).not.toHaveBeenCalled();
    expect(issued("lock_account_for_write")).toBe(false);
  });
});
