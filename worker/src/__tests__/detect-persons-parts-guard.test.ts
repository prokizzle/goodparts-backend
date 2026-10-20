import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { detectPersonsStage, KNOWN_PERSONS_CAP, loadKnownPersons } from "../stages/detect-persons.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * GOO-976: parts were stored as people. detect-persons showed the model the entry's DETECTED
 * PARTS, and only a prompt line (#831) said not to copy them; no code filtered the subjects
 * before reconcile_person. These tests pin the worker guard and the KNOWN SUBJECTS exclusion.
 * Since GOO-1031 PR2 (GOO-1129) both match canonicals of OPENED names in memory: the parts and
 * persons reads return names, never compare canonical_name. Synthetic names only.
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

/** The parts read (loadPartCanonicals): names, opened and canonicalized in memory. */
const PARTS_READ = "select id, name, name_enc from public.parts";
/** The persons roster read under the lock (names/reconcile-person/roster.ts). */
const ROSTER_READ = "relationship_set_by, kind, frequency";
/** KNOWN SUBJECTS' persons read, on the pool before the model call. */
const KNOWN_READ = "p.relationship_set_by from public.persons";

const personRow = (name: string, setBy: string) => ({
  id: `person-${name}`, name, name_enc: null, name_aliases: [], name_aliases_enc: null, relationship: null,
  relationship_enc: null, relationship_set_by: setBy, kind: "person", frequency: 1, last_mentioned_us: null, updated_at: "t",
});

/**
 * The owner's CURRENT part names as stored, and its persons: confirmed by the user (the guard's
 * exemption, GOO-976 review) or set by the model.
 */
const stub = (partNames: string[], confirmed: string[] = [], modelSet: string[] = []) => {
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: OWNER }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    if (query.includes(PARTS_READ)) {
      return Promise.resolve(partNames.map((name) => ({ id: `part-${name}`, name, name_enc: null }))) as never;
    }
    if (query.includes(ROSTER_READ) || query.includes(KNOWN_READ)) {
      return Promise.resolve([
        ...confirmed.map((n) => personRow(n, "user")),
        ...modelSet.map((n) => personRow(n, "model")),
      ]) as never;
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
    stub(["The Critic"]);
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
    stub(["The Critic"]);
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
    stub(["The Spiral", "the vault", "The Watcher (MANAGER)"]);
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
    stub(["Juniper"]);
    detect([{ name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.8 }]);

    await detectPersonsStage.run(ctx());

    expect(reconciledNames()).toEqual(["Juniper"]);
  });

  it("does not exempt a relationship below 0.8, or a confident empty relationship", async () => {
    stub(["Juniper", "The Critic"]);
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

    // The guard's own read, and KNOWN SUBJECTS' before the model call: names only, no aliases.
    // The echo check (GOO-1139) reads aliases too, but drops nothing a stored alias holds: it only
    // withholds a name that an opened value, and no stored one, explains. It reads twice: the
    // prompt snapshot before the model call and the rows at write time. It reads the descriptions
    // too (GOO-1146).
    const isEchoRead = (text: string) => text.includes("name_aliases_enc, description, description_enc");
    const partsRead = matching("from public.parts");
    expect(partsRead.filter((r) => isEchoRead(r.text))).toHaveLength(2);
    const guardReads = partsRead.filter((r) => !isEchoRead(r.text));
    expect(guardReads).toHaveLength(2);
    for (const read of guardReads) expect(read.text).not.toContain("name_aliases");
    expect(reconciledNames()).toEqual(["Dad"]);
  });

  // Review finding: the exemption looked only at this entry's relationshipConfidence. A real
  // person the user has confirmed, named in an entry that does not spell out who they are,
  // was dropped whenever a current part shared the name, and lost every such mention.
  it("keeps a subject the user confirmed as a real person, though a current part shares its name", async () => {
    stub(["Juniper"], ["Juniper"]);
    detect([{ name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.5 }]);

    await detectPersonsStage.run(ctx());

    expect(reconciledNames()).toEqual(["Juniper"]);
  });

  it("keeps a confirmed person even when this entry's analysis also named a part after them", async () => {
    stub([], ["Juniper"]);
    detect([{ name: "Juniper", kind: "person" }]);

    await detectPersonsStage.run(ctx({ analysis: analysisWith(["Juniper"]) }));

    expect(reconciledNames()).toEqual(["Juniper"]);
  });

  it("exempts only user-set relationships, read from the owner's roster", async () => {
    // A model-set row with the same name is the bug itself, so it exempts nothing.
    stub(["Juniper"], [], ["Juniper"]);
    detect([{ name: "Juniper", kind: "person" }]);

    await detectPersonsStage.run(ctx({ analysis: analysisWith(["The Planner"]) }));

    const rosterRead = matching(ROSTER_READ);
    expect(rosterRead).toHaveLength(1);
    expect(rosterRead[0]!.values).toContain(OWNER);
    expect(matching("reconcile_person")).toHaveLength(0);
  });

  it("matches a confirmed person by the canonical of its name, as canonicalize_part_name gives it", async () => {
    stub(["Juniper (EXILE)"], ["juniper"]);
    detect([{ name: "JUNIPER", kind: "person" }]);

    await detectPersonsStage.run(ctx());

    expect(reconciledNames()).toEqual(["JUNIPER"]);
  });

  it("logs how many it dropped, without the names", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    stub(["The Critic"]);
    detect([{ name: "The Critic", kind: "person" }]);

    await detectPersonsStage.run(ctx());

    const line = log.mock.calls.find((c) => String(c[0]).includes("part-named"));
    expect(line).toBeDefined();
    expect(JSON.stringify(line)).not.toContain("Critic");
    log.mockRestore();
  });
});

describe("KNOWN SUBJECTS leaves part-named persons out (GOO-976)", () => {
  const known = (persons: { name: string; setBy?: string }[], partNames: string[] = []) => {
    sqlMock.mockImplementation((strings: unknown) => {
      const query = (strings as string[]).join("?");
      if (query.includes(PARTS_READ)) {
        return Promise.resolve(partNames.map((name) => ({ id: `part-${name}`, name, name_enc: null }))) as never;
      }
      if (query.includes(KNOWN_READ)) {
        return Promise.resolve(
          persons.map((p) => ({ name: p.name, name_enc: null, name_aliases: [], name_aliases_enc: null, relationship_set_by: p.setBy ?? "model" })),
        ) as never;
      }
      return Promise.resolve([]) as never;
    });
  };
  const names = (rows: { name: string }[]) => rows.map((r) => r.name);

  it("excludes persons whose canonical name is a current part's, before the cap", async () => {
    const rest = Array.from({ length: KNOWN_PERSONS_CAP }, (_, i) => ({ name: `Person ${i + 1}` }));
    known([{ name: "The Critic" }, ...rest], ["the critic (PROTECTOR)"]);

    const got = names(await loadKnownPersons(OWNER, []));

    expect(got).not.toContain("The Critic");
    expect(got).toHaveLength(KNOWN_PERSONS_CAP);
    expect(got.at(-1)).toBe(`Person ${KNOWN_PERSONS_CAP}`);
  });

  it("excludes persons named after this entry's analysed parts", async () => {
    known([{ name: "The Planner" }, { name: "Ondine" }]);

    expect(names(await loadKnownPersons(OWNER, ["the_planner"]))).toEqual(["Ondine"]);
  });

  it("keeps a person the user confirmed, though a part shares the name", async () => {
    known([{ name: "Juniper", setBy: "user" }, { name: "The Critic" }], ["Juniper", "The Critic"]);

    expect(names(await loadKnownPersons(OWNER, []))).toEqual(["Juniper"]);
  });

  it("matches no canonical_name in SQL: every person is read and filtered in memory (GOO-1129)", async () => {
    known([]);

    await loadKnownPersons(OWNER, ["the_planner"]);

    const read = matching(KNOWN_READ);
    expect(read).toHaveLength(1);
    expect(read[0]!.text).not.toContain("canonical_name");
    expect(read[0]!.text).not.toContain("limit");
  });

  // That the exclusion filters the right rows, and that FORMER SPELLINGS is built only from the
  // rows it kept, is proved against a real Postgres in
  // integration/detect-persons-known-subjects.integration.test.ts.
});
