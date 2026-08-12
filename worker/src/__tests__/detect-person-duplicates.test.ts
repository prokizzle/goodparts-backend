import { describe, it, expect } from "vitest";
import {
  nameWordJaccard,
  relationshipMatch,
  heuristicScore,
  selectCandidatePairs,
  buildDuplicateUser,
  parseDuplicateResults,
  resolveConfirmed,
  type DupPerson,
  type CandidatePersonPair,
} from "../stages/detect-person-duplicates.ts";

function person(p: Partial<DupPerson> & { id: string }): DupPerson {
  return {
    name: p.name ?? p.id,
    canonical_name: p.canonical_name ?? (p.name ?? p.id).toLowerCase().replace(/\s+/g, "_"),
    relationship: p.relationship ?? null,
    frequency: p.frequency ?? 1,
    id: p.id,
    // DupPerson extends EmbeddingCacheRow — same reasoning as the part factory.
    embedding: p.embedding ?? null,
    embedding_hash: p.embedding_hash ?? null,
  };
}

describe("nameWordJaccard", () => {
  it("scores overlapping name words, ignoring short words", () => {
    const a = person({ id: "a", canonical_name: "aunt_sarah" });
    const b = person({ id: "b", canonical_name: "cousin_sarah" });
    expect(nameWordJaccard(a, b)).toBeGreaterThan(0);
    expect(nameWordJaccard(a, a)).toBe(1);
  });

  it("is 0 with no shared words", () => {
    expect(nameWordJaccard(person({ id: "a", canonical_name: "mom" }), person({ id: "b", canonical_name: "dad" }))).toBe(0);
  });
});

describe("relationshipMatch", () => {
  it("is true only for equal non-empty relationships (case-insensitive)", () => {
    expect(relationshipMatch(person({ id: "a", relationship: "Parent" }), person({ id: "b", relationship: "parent" }))).toBe(true);
    expect(relationshipMatch(person({ id: "a", relationship: "boss" }), person({ id: "b", relationship: "friend" }))).toBe(false);
    expect(relationshipMatch(person({ id: "a", relationship: null }), person({ id: "b", relationship: null }))).toBe(false);
    expect(relationshipMatch(person({ id: "a", relationship: "  " }), person({ id: "b", relationship: "" }))).toBe(false);
  });
});

describe("heuristicScore", () => {
  it("adds 0.3 for a matching relationship on top of name overlap", () => {
    const a = person({ id: "a", canonical_name: "mom", relationship: "parent" });
    const b = person({ id: "b", canonical_name: "mom", relationship: "parent" });
    expect(heuristicScore(a, b)).toBe(1); // 0.7 (full name overlap) + 0.3 (relationship)
    const c = person({ id: "c", canonical_name: "mom", relationship: null });
    expect(heuristicScore(a, c)).toBeCloseTo(0.7);
  });
});

describe("selectCandidatePairs", () => {
  it("returns above-threshold pairs sorted by score", () => {
    const people = [
      person({ id: "a", canonical_name: "my_mother", relationship: "parent" }),
      person({ id: "b", canonical_name: "mother", relationship: "parent" }),
      person({ id: "c", canonical_name: "sam", relationship: "friend" }),
    ];
    const pairs = selectCandidatePairs(people, [null, null, null]);
    expect(pairs.length).toBeGreaterThanOrEqual(1);
    expect(pairs[0]?.a.id).toBe("a");
    expect(pairs[0]?.b.id).toBe("b");
  });
});

describe("buildDuplicateUser", () => {
  it("labels each pair with names and relationships", () => {
    const pairs: CandidatePersonPair[] = [
      { a: person({ id: "a", name: "Mom", relationship: "parent" }), b: person({ id: "b", name: "my mother" }), score: 0.9 },
    ];
    const out = buildDuplicateUser(pairs);
    expect(out).toContain('[0] A: "Mom" (parent)');
    expect(out).toContain('B: "my mother" (unknown)');
  });
});

describe("parseDuplicateResults", () => {
  it("parses results and defaults bad fields", () => {
    const r = parseDuplicateResults(
      '{"results":[{"pair":0,"isDuplicate":true,"confidence":0.8,"suggestedName":"Mom","reason":"same"},{"pair":"x","isDuplicate":true}]}',
    );
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ pair: 0, isDuplicate: true, confidence: 0.8, suggestedName: "Mom" });
  });

  it("returns [] on garbage", () => {
    expect(parseDuplicateResults("not json")).toEqual([]);
  });
});

describe("resolveConfirmed", () => {
  const pairs: CandidatePersonPair[] = [
    { a: person({ id: "a", name: "Mom" }), b: person({ id: "b", name: "my mother" }), score: 0.9 },
  ];

  it("keeps high-confidence duplicates and falls back to a name", () => {
    const out = resolveConfirmed(
      [{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: "", reason: "r" }],
      pairs,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.suggestedName).toBe("Mom");
  });

  it("drops below-threshold, non-duplicates, and out-of-range pairs", () => {
    expect(resolveConfirmed([{ pair: 0, isDuplicate: true, confidence: 0.4, suggestedName: "x", reason: "" }], pairs)).toEqual([]);
    expect(resolveConfirmed([{ pair: 0, isDuplicate: false, confidence: 0.9, suggestedName: "x", reason: "" }], pairs)).toEqual([]);
    expect(resolveConfirmed([{ pair: 9, isDuplicate: true, confidence: 0.9, suggestedName: "x", reason: "" }], pairs)).toEqual([]);
  });
});
