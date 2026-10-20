import { describe, it, expect } from "vitest";
import {
  nameWordJaccard,
  relationshipMatch,
  heuristicScore,
  selectCandidatePairs,
  buildDuplicateUser,
  parseDuplicateResults,
  resolveConfirmed,
  SYSTEM,
  type LoadedDupPerson,
  type CandidatePersonPair,
} from "../stages/detect-person-duplicates.ts";

function person(p: Partial<LoadedDupPerson> & { id: string }): LoadedDupPerson {
  return {
    name: p.name ?? p.id,
    // The loader's stored plaintext name; the same as the opened one unless a test says otherwise.
    stored_name: p.stored_name ?? p.name ?? p.id,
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

  it("rejects an unrelated first name against a distinct full name", () => {
    const people = [
      person({ id: "a", name: "Riley Morgan", canonical_name: "riley_morgan", relationship: "friend" }),
      person({ id: "b", name: "Quill", canonical_name: "quill", relationship: "friend" }),
    ];
    expect(selectCandidatePairs(people, [[1, 0], [1, 0]])).toEqual([]);
  });

  it("requires strong name embeddings for zero-overlap people with the same relationship", () => {
    const people = [
      person({ id: "a", name: "Tavi", canonical_name: "tavi", relationship: "friend" }),
      person({ id: "b", name: "Juno", canonical_name: "juno", relationship: "friend" }),
    ];
    const vectorAt = (similarity: number) => [similarity, Math.sqrt(1 - similarity * similarity)];
    expect(selectCandidatePairs(people, [[1, 0], vectorAt(0.49)])).toEqual([]);
    expect(selectCandidatePairs(people, [[1, 0], vectorAt(0.5)])).toHaveLength(1);
    expect(selectCandidatePairs(people, [null, null])).toEqual([]);
  });
});

describe("buildDuplicateUser", () => {
  it("labels each pair with names and relationships", () => {
    const pairs: CandidatePersonPair<LoadedDupPerson>[] = [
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
    expect(r[0]).toMatchObject({ pair: 0, isDuplicate: true, confidence: 0.8 });
  });

  // GOO-1134: merge_persons takes no name (the survivor keeps its own), so a merged name the
  // model proposes has nowhere to go. It is neither asked for nor kept.
  it("keeps no merged name, which merge_persons has no parameter for", () => {
    const [r] = parseDuplicateResults('{"results":[{"pair":0,"isDuplicate":true,"confidence":0.8,"suggestedName":"Mom","reason":"same"}]}');
    expect(r).not.toHaveProperty("suggestedName");
    expect(SYSTEM).not.toContain("suggestedName");
  });

  it("returns [] on garbage", () => {
    expect(parseDuplicateResults("not json")).toEqual([]);
  });
});

describe("resolveConfirmed", () => {
  const pairs: CandidatePersonPair<LoadedDupPerson>[] = [
    { a: person({ id: "a", name: "Mom" }), b: person({ id: "b", name: "my mother" }), score: 0.9 },
  ];

  it("keeps high-confidence duplicates", () => {
    const out = resolveConfirmed(
      [{ pair: 0, isDuplicate: true, confidence: 0.9, reason: "r" }],
      pairs,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).not.toHaveProperty("suggestedName");
  });

  it("drops below-threshold, non-duplicates, and out-of-range pairs", () => {
    expect(resolveConfirmed([{ pair: 0, isDuplicate: true, confidence: 0.4, reason: "" }], pairs)).toEqual([]);
    expect(resolveConfirmed([{ pair: 0, isDuplicate: false, confidence: 0.9, reason: "" }], pairs)).toEqual([]);
    expect(resolveConfirmed([{ pair: 9, isDuplicate: true, confidence: 0.9, reason: "" }], pairs)).toEqual([]);
  });

  it("requires stronger model confidence when names have no shared significant words", () => {
    const noOverlap: CandidatePersonPair<LoadedDupPerson>[] = [
      {
        a: person({ id: "a", name: "Tavi", canonical_name: "tavi", relationship: "friend" }),
        b: person({ id: "b", name: "Juno", canonical_name: "juno", relationship: "friend" }),
        score: 0.5,
      },
    ];
    const response = (confidence: number) => [
      { pair: 0, isDuplicate: true, confidence, reason: "possible nickname" },
    ];
    expect(resolveConfirmed(response(0.79), noOverlap)).toEqual([]);
    expect(resolveConfirmed(response(0.8), noOverlap)).toHaveLength(1);
  });
});
