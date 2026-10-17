import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { detectPersonsStage } from "../stages/detect-persons.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * GOO-976: parts were stored as people. detect-persons showed the model the entry's DETECTED
 * PARTS, and only a prompt line (#831) said not to copy them; no code filtered the subjects
 * before reconcile_person. These tests pin the worker guard and the KNOWN SUBJECTS exclusion.
 * Synthetic names only.
 */
const OWNER = "owner-uid";
const sqlMock = sql as unknown as Mock;

interface Issued {
  text: string;
  values: unknown[];
}
const calls = (): Issued[] =>
  sqlMock.mock.calls.map((call) => ({ text: (call[0] as string[]).join("?"), values: call.slice(1) }));
const matching = (fragment: string): Issued[] => calls().filter((c) => c.text.includes(fragment));
const reconciledNames = (): unknown[] => matching("reconcile_person").map((c) => c.values[1]);

/** The guard's read of persons the user confirmed as real people (relationship_set_by = 'user'). */
const CONFIRMED_READ = "select canonical_name from public.persons";

/**
 * The owner's CURRENT part names, as public.parts.canonical_name holds them, and the canonical
 * names of persons the user has confirmed (the guard's second read, GOO-976 review).
 */
const stub = (partCanonicals: string[], confirmedCanonicals: string[] = []) => {
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: OWNER }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    if (query.includes("select canonical_name from public.parts")) {
      return Promise.resolve(partCanonicals.map((canonical_name) => ({ canonical_name }))) as never;
    }
    if (query.includes(CONFIRMED_READ)) {
      return Promise.resolve(confirmedCanonicals.map((canonical_name) => ({ canonical_name }))) as never;
    }
    return Promise.resolve([]) as never;
  });
};

const detect = (persons: Record<string, unknown>[]) => vi.mocked(chat).mockResolvedValue(JSON.stringify({ persons }));

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: OWNER,
  attempt: 2,
  transcript: "synthetic entry",
  cleanedTranscript: null,
  ...over,
});

const analysisWith = (names: string[]): StageContext["analysis"] => ({
  title: "t",
  mood: { primary: "calm", score: 5 },
  themes: [],
  summary: "s",
  parts: names.map((name) => ({ name, roleCategory: "PROTECTOR", stance: null })),
  crisisDetected: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  stub([]);
});

describe("the part-name guard before reconcile_person (GOO-976)", () => {
  it("drops a subject named after one of the user's current parts", async () => {
    stub(["the_critic"]);
    detect([
      { name: "The Critic", kind: "person" },
      { name: "Mom", kind: "person", relationship: "parent", relationshipConfidence: 0.9 },
    ]);

    await detectPersonsStage.run(ctx());

    expect(reconciledNames()).toEqual(["Mom"]);
  });

  it("drops a subject named after a part analysed in this entry, even before it is a parts row", async () => {
    detect([{ name: "the planner", kind: "person" }, { name: "Rex", kind: "pet" }]);

    await detectPersonsStage.run(ctx({ analysis: analysisWith(["The Planner"]) }));

    expect(reconciledNames()).toEqual(["Rex"]);
  });

  it("drops a role-suffixed variant of a part name", async () => {
    stub(["the_critic"]);
    detect([{ name: "The Critic (PROTECTOR)", kind: "person" }]);

    await detectPersonsStage.run(ctx());

    expect(matching("reconcile_person")).toHaveLength(0);
  });

  it("drops an analysed part the model returned with a role suffix", async () => {
    detect([{ name: "The Planner (MANAGER)", kind: "person" }]);

    await detectPersonsStage.run(ctx({ analysis: analysisWith(["The Planner (MANAGER)"]) }));

    expect(matching("reconcile_person")).toHaveLength(0);
  });

  // (d) Deliberate: a part name is never a pet, place or situation either. One measured
  // collision was filed as a situation.
  it("applies to every kind, not only persons", async () => {
    stub(["the_spiral", "the_vault", "the_watcher"]);
    detect([
      { name: "The Spiral", kind: "situation", kindConfidence: 0.9 },
      { name: "The Vault", kind: "place", kindConfidence: 0.9 },
      { name: "The Watcher", kind: "pet", kindConfidence: 0.9 },
    ]);

    await detectPersonsStage.run(ctx());

    expect(matching("reconcile_person")).toHaveLength(0);
  });

  // (e) The prompt's exemption: an entry that clearly means an external person who shares a
  // part's name. An explicit relationship at >= 0.8 is that evidence.
  it("keeps a same-named subject with an explicit relationship at confidence >= 0.8", async () => {
    stub(["juniper"]);
    detect([{ name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.8 }]);

    await detectPersonsStage.run(ctx());

    expect(reconciledNames()).toEqual(["Juniper"]);
  });

  it("does not exempt a relationship below 0.8, or a confident empty relationship", async () => {
    stub(["juniper", "the_critic"]);
    detect([
      { name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.79 },
      { name: "The Critic", kind: "person", relationship: "", relationshipConfidence: 0.95 },
    ]);

    await detectPersonsStage.run(ctx());

    expect(matching("reconcile_person")).toHaveLength(0);
  });

  // (c) Current names only: a part renamed away from "Dad" keeps "Dad" as an alias, and
  // matching aliases would drop the user's real father forever.
  it("reads current part names only, never name_aliases", async () => {
    detect([{ name: "Dad", kind: "person" }]);

    await detectPersonsStage.run(ctx());

    // The guard's own read. The KNOWN SUBJECTS exclusion is held to the same rule below.
    const partsRead = matching("select canonical_name from public.parts");
    expect(partsRead).toHaveLength(1);
    expect(partsRead[0]!.text).not.toContain("name_aliases");
    expect(reconciledNames()).toEqual(["Dad"]);
  });

  // Review finding: the exemption looked only at this entry's relationshipConfidence. A real
  // person the user has confirmed, named in an entry that does not spell out who they are,
  // was dropped whenever a current part shared the name, and lost every such mention.
  it("keeps a subject the user confirmed as a real person, though a current part shares its name", async () => {
    stub(["juniper"], ["juniper"]);
    detect([{ name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.5 }]);

    await detectPersonsStage.run(ctx());

    expect(reconciledNames()).toEqual(["Juniper"]);
  });

  it("keeps a confirmed person even when this entry's analysis also named a part after them", async () => {
    stub([], ["juniper"]);
    detect([{ name: "Juniper", kind: "person" }]);

    await detectPersonsStage.run(ctx({ analysis: analysisWith(["Juniper"]) }));

    expect(reconciledNames()).toEqual(["Juniper"]);
  });

  it("asks only for user-set relationships, on the owner, among the part names", async () => {
    stub(["juniper"]);
    detect([{ name: "Juniper", kind: "person" }]);

    await detectPersonsStage.run(ctx({ analysis: analysisWith(["The Planner"]) }));

    const confirmedRead = matching(CONFIRMED_READ);
    expect(confirmedRead).toHaveLength(1);
    expect(confirmedRead[0]!.text).toContain("relationship_set_by = 'user'");
    expect(confirmedRead[0]!.values).toContain(OWNER);
    expect(confirmedRead[0]!.values).toContainEqual(expect.arrayContaining(["juniper", "the_planner"]));
    // A model-set row with the same name is the bug itself, so it exempts nothing.
    expect(matching("reconcile_person")).toHaveLength(0);
  });

  it("skips the confirmed-person read when no part name is in play", async () => {
    detect([{ name: "Mom", kind: "person" }]);

    await detectPersonsStage.run(ctx());

    expect(matching(CONFIRMED_READ)).toHaveLength(0);
    expect(reconciledNames()).toEqual(["Mom"]);
  });

  it("logs how many it dropped, without the names", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    stub(["the_critic"]);
    detect([{ name: "The Critic", kind: "person" }]);

    await detectPersonsStage.run(ctx());

    const line = log.mock.calls.find((c) => String(c[0]).includes("part-named"));
    expect(line).toBeDefined();
    expect(JSON.stringify(line)).not.toContain("Critic");
    log.mockRestore();
  });
});

describe("KNOWN SUBJECTS leaves part-named persons out (GOO-976)", () => {
  const knownQuery = (): Issued => {
    const found = matching("select p.name, p.name_enc, p.name_aliases, p.name_aliases_enc from public.persons");
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  it("excludes persons whose canonical name is a current part's, before the limit", async () => {
    detect([]);

    await detectPersonsStage.run(ctx());

    const { text } = knownQuery();
    const exclusion = text.indexOf("from public.parts");
    expect(exclusion).toBeGreaterThan(-1);
    expect(text).toMatch(/not exists\s*\(\s*select 1 from public\.parts/);
    expect(exclusion).toBeLessThan(text.indexOf("limit"));
    expect(text.slice(exclusion, text.indexOf("limit"))).not.toContain("name_aliases");
  });

  it("excludes persons named after this entry's analysed parts, before the limit", async () => {
    detect([]);

    await detectPersonsStage.run(ctx({ analysis: analysisWith(["The Planner (MANAGER)", "The Critic"]) }));

    const { text, values } = knownQuery();
    expect(values).toContainEqual(["the_planner", "the_critic"]);
    expect(text.indexOf("any(")).toBeLessThan(text.indexOf("limit"));
  });

  it("keeps a person the user confirmed in KNOWN SUBJECTS, inside the exclusion", async () => {
    detect([]);

    await detectPersonsStage.run(ctx());

    const { text } = knownQuery();
    expect(text).toMatch(/p\.relationship_set_by = 'user'\s+or\s*\(/);
    expect(text.indexOf("relationship_set_by")).toBeLessThan(text.indexOf("from public.parts"));
  });

  // That the exclusion filters the right rows, and that FORMER SPELLINGS is built only from the
  // rows it kept, is proved against a real Postgres in
  // integration/detect-persons-known-subjects.integration.test.ts: a mocked `sql` returns
  // whatever it is told, so a test here could only assert the SQL's shape (review, GOO-976).
});
