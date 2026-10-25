import { describe, expect, it } from "vitest";
import {
  type FoldPart,
  type FoldPerson,
  PART_LIST_CAP,
  partCarries,
  partFoldMap,
  partsAfterFold,
  personFoldMap,
  refillMap,
  unionCapped,
} from "../../sealing/claim-fold-maps.ts";
import { pgJsonList } from "../../sealing/claim-fold.ts";

// The claim's matches over opened names (GOO-1132): today's SQL rules, ported. Synthetic names only.

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

function part(id: string, name: string, extra: Partial<FoldPart> = {}): FoldPart {
  return {
    id,
    name,
    aliases: [],
    description: null,
    descriptionSealedOnly: false,
    descriptionSetBy: "model",
    triggers: [],
    triggersSealedOnly: false,
    beliefs: [],
    beliefsSealedOnly: false,
    createdAt: day(1),
    ...extra,
  };
}

const person = (id: string, name: string, kind: string): FoldPerson => ({ id, name, kind });

describe("partFoldMap", () => {
  it("folds on the canonical name, whatever the spelling", () => {
    expect(partFoldMap([part("s1", "The Critic")], [part("t1", "the critic!")])).toEqual([
      { source_id: "s1", target_id: "t1" },
    ]);
  });

  it("folds on an alias in either direction", () => {
    const targets = [part("t1", "Protector", { aliases: ["Guard"] }), part("t2", "Inner Judge")];
    const sources = [part("s1", "Guard"), part("s2", "Critic", { aliases: ["Inner Judge"] })];
    expect(partFoldMap(sources, targets)).toEqual([
      { source_id: "s1", target_id: "t1" },
      { source_id: "s2", target_id: "t2" },
    ]);
  });

  it("prefers a canonical match to an alias one, then the oldest target", () => {
    const targets = [
      part("t1", "Keeper", { aliases: ["Critic"], createdAt: day(1) }),
      part("t2", "Critic", { createdAt: day(5) }),
      part("t3", "Warden", { aliases: ["Loner"], createdAt: day(3) }),
      part("t4", "Sentry", { aliases: ["Loner"], createdAt: day(2) }),
    ];
    expect(partFoldMap([part("s1", "Critic"), part("s2", "Loner")], targets)).toEqual([
      { source_id: "s1", target_id: "t2" },
      { source_id: "s2", target_id: "t4" },
    ]);
  });

  it("leaves a part nothing answers, and never matches an uncanonicalizable name", () => {
    expect(partFoldMap([part("s1", "Loner"), part("s2", "!!")], [part("t1", "Critic"), part("t2", "??")])).toEqual([]);
  });
});

describe("personFoldMap", () => {
  it("folds a same-kind namesake only, with no alias match", () => {
    const targets = [person("t1", "Sam", "person"), { ...person("t2", "Robin", "person") }];
    const sources = [person("s1", "sam", "person"), person("s2", "Sam", "pet"), person("s3", "Rob", "person")];
    expect(personFoldMap(sources, targets)).toEqual([{ source_id: "s1", target_id: "t1" }]);
  });
});

describe("partCarries", () => {
  it("merges aliases as claim_fold_parts does: one spelling per canonical form, never the target's name", () => {
    const parts = new Map([
      ["t1", part("t1", "Critic", { aliases: ["judge", "Inner Voice"] })],
      ["s1", part("s1", "The Judge", { aliases: ["Judge", "critic"] })],
    ]);
    const [carry] = partCarries([{ source_id: "s1", target_id: "t1" }], parts);
    expect(carry?.aliases).toEqual(["Inner Voice", "judge", "The Judge"]);
  });

  it("keeps the target's own description verdict, else a user-owned source's, else fills a gap from the oldest", () => {
    const owned = new Map([
      ["t1", part("t1", "Critic", { description: "the target's", descriptionSetBy: "user" })],
      ["s1", part("s1", "Critic", { description: "the source's", descriptionSetBy: "user" })],
    ]);
    expect(partCarries([{ source_id: "s1", target_id: "t1" }], owned)[0]?.description.value).toBe("the target's");

    const sourceOwned = new Map([
      ["t1", part("t1", "Critic", { description: "a model guess" })],
      ["s1", part("s1", "Critic", { description: "a model one", createdAt: day(1) })],
      ["s2", part("s2", "Judge", { description: "the user's", descriptionSetBy: "user", createdAt: day(4) })],
    ]);
    const map = [
      { source_id: "s1", target_id: "t1" },
      { source_id: "s2", target_id: "t1" },
    ];
    expect(partCarries(map, sourceOwned)[0]?.description.value).toBe("the user's");

    const gap = new Map([
      ["t1", part("t1", "Critic")],
      ["s1", part("s1", "Critic", { description: "the older", descriptionSealedOnly: true, createdAt: day(1) })],
      ["s2", part("s2", "Judge", { description: "the newer", createdAt: day(4) })],
    ]);
    expect(partCarries(map, gap)[0]?.description).toEqual({ value: "the older", sealedOnly: true });
  });

  it("unions the lists onto the target's, oldest source first, capped, and sealed-only if any input was", () => {
    const parts = new Map([
      ["t1", part("t1", "Critic", { triggers: ["Deadlines"], beliefs: null })],
      ["s1", part("s1", "Critic", { triggers: ["deadlines ", "meetings"], beliefs: ["not enough"], createdAt: day(1) })],
      ["s2", part("s2", "Judge", { triggers: ["mornings"], beliefsSealedOnly: true, beliefs: ["too late"], createdAt: day(2) })],
    ]);
    const [carry] = partCarries(
      [
        { source_id: "s2", target_id: "t1" },
        { source_id: "s1", target_id: "t1" },
      ],
      parts,
    );
    expect(carry?.triggers).toEqual({ value: ["Deadlines", "meetings", "mornings"], sealedOnly: false });
    expect(carry?.beliefs).toEqual({ value: ["not enough", "too late"], sealedOnly: true });
  });

  it("refuses a map whose target was not read", () => {
    expect(() => partCarries([{ source_id: "s1", target_id: "t9" }], new Map())).toThrow("not among the parts read");
  });
});

describe("unionCapped", () => {
  it("trims, skips blanks, dedupes case-insensitively keeping the first, and caps", () => {
    const many = Array.from({ length: 20 }, (_, i) => `item ${i}`);
    expect(unionCapped([" A ", "", "b"], ["a", "c"], 16)).toEqual(["A", "b", "c"]);
    expect(unionCapped(null, many, PART_LIST_CAP)).toHaveLength(PART_LIST_CAP);
    expect(unionCapped(["a"], [], -1)).toEqual([]);
  });
});

describe("refillMap", () => {
  it("answers each open suggestion from the parts as the folds leave them", () => {
    const parts = [
      part("t1", "Critic", { createdAt: day(2) }),
      part("s1", "Judge", { createdAt: day(1) }),
      part("t2", "Judge Two", { aliases: ["Watcher"], createdAt: day(3) }),
    ];
    const map = [{ source_id: "s1", target_id: "t1" }];
    const after = partsAfterFold(parts, map, partCarries(map, new Map(parts.map((p) => [p.id, p]))));
    expect(after.map((p) => p.id)).toEqual(["t1", "t2"]);
    expect(
      refillMap(
        [
          { id: "g1", name: "judge" },
          { id: "g2", name: "Watcher" },
          { id: "g3", name: "Nobody" },
        ],
        after,
      ),
    ).toEqual([
      { suggestion_id: "g1", part_id: "t1" },
      { suggestion_id: "g2", part_id: "t2" },
    ]);
  });
});

describe("pgJsonList", () => {
  it("writes a list as to_jsonb(text[])::text does", () => {
    expect(pgJsonList([])).toBe("[]");
    expect(pgJsonList(["a", 'say "hi"', "tab\there"])).toBe('["a", "say \\"hi\\"", "tab\\there"]');
  });
});
