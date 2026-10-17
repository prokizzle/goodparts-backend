import { describe, it, expect } from "vitest";
import {
  nameWordJaccard,
  roleMatch,
  heuristicScore,
  cosineSim,
  blendScore,
  selectCandidatePairs,
  buildDuplicateUser,
  parseDuplicateResults,
  resolveConfirmed,
  type LoadedDupPart,
  type CandidatePair,
} from "../stages/detect-duplicates.ts";

function part(p: Partial<LoadedDupPart> & { id: string }): LoadedDupPart {
  return {
    name: p.name ?? p.id,
    // The loader's stored plaintext name; the same as the opened one unless a test says otherwise.
    stored_name: p.stored_name ?? p.name ?? p.id,
    canonical_name: p.canonical_name ?? (p.name ?? p.id).toLowerCase().replace(/\s+/g, "_"),
    role_category: p.role_category ?? "UNKNOWN",
    description: p.description ?? null,
    frequency: p.frequency ?? 1,
    id: p.id,
    // DupPart extends EmbeddingCacheRow. Defaulted rather than omitted so the factory
    // really returns the type it claims — a caller that needs a cached vector passes one.
    embedding: p.embedding ?? null,
    embedding_hash: p.embedding_hash ?? null,
  };
}

describe("nameWordJaccard", () => {
  it("ignores short words and scores overlap", () => {
    const a = part({ id: "a", canonical_name: "inner_critic" });
    const b = part({ id: "b", canonical_name: "harsh_critic" });
    // words: {inner, critic} vs {harsh, critic} → 1 / 3
    expect(nameWordJaccard(a, b)).toBeCloseTo(1 / 3, 5);
  });

  it("is 0 when both have no long words", () => {
    expect(nameWordJaccard(part({ id: "a", canonical_name: "a_b" }), part({ id: "b", canonical_name: "x_y" }))).toBe(0);
  });

  it("is 1 for identical word sets", () => {
    expect(nameWordJaccard(part({ id: "a", canonical_name: "the_critic" }), part({ id: "b", canonical_name: "critic_the" }))).toBe(1);
  });
});

describe("roleMatch / heuristicScore", () => {
  it("matches equal non-UNKNOWN roles only", () => {
    expect(roleMatch(part({ id: "a", role_category: "MANAGER" }), part({ id: "b", role_category: "MANAGER" }))).toBe(true);
    expect(roleMatch(part({ id: "a", role_category: "UNKNOWN" }), part({ id: "b", role_category: "UNKNOWN" }))).toBe(false);
    expect(roleMatch(part({ id: "a", role_category: "MANAGER" }), part({ id: "b", role_category: "EXILE" }))).toBe(false);
  });

  it("adds a role bonus on top of name overlap, capped at 1", () => {
    const a = part({ id: "a", canonical_name: "the_critic", role_category: "MANAGER" });
    const b = part({ id: "b", canonical_name: "the_critic", role_category: "MANAGER" });
    // name jaccard 1 * 0.7 + role 0.3 = 1.0 (capped)
    expect(heuristicScore(a, b)).toBe(1);
  });
});

describe("cosineSim / blendScore", () => {
  it("is 1 for identical vectors, 0 for orthogonal", () => {
    expect(cosineSim([1, 0], [1, 0])).toBeCloseTo(1, 5);
    expect(cosineSim([1, 0], [0, 1])).toBeCloseTo(0, 5);
  });

  it("guards length/empty mismatch", () => {
    expect(cosineSim([], [1])).toBe(0);
    expect(cosineSim([1, 2], [1])).toBe(0);
  });

  it("falls back to pure heuristic when an embedding is missing", () => {
    expect(blendScore(0.8, null, [1, 0])).toBe(0.8);
    expect(blendScore(0.8, [1, 0], null)).toBe(0.8);
  });

  it("blends at Titan's 0.25 / 0.75 when both embeddings present", () => {
    // heuristic 0.4, cosine 1 → 0.4*0.25 + 1*0.75 = 0.85
    expect(blendScore(0.4, [1, 0], [1, 0])).toBeCloseTo(0.85, 5);
  });

  it("still blends at any weights it is given", () => {
    // heuristic 0.4, cosine 1 at the retired 1536 route's 0.5 / 0.5 → 0.7
    expect(blendScore(0.4, [1, 0], [1, 0], { heuristic: 0.5, embedding: 0.5 })).toBeCloseTo(0.7, 5);
  });
});

describe("selectCandidatePairs", () => {
  it("filters below threshold, sorts by score desc, and pairs each combination once", () => {
    const critic = part({ id: "c", canonical_name: "inner_critic", role_category: "MANAGER" });
    const judge = part({ id: "j", canonical_name: "harsh_critic", role_category: "MANAGER" });
    const wanderer = part({ id: "w", canonical_name: "free_wanderer", role_category: "EXILE" });
    // critic/judge: name 1/3*0.7 + 0.3 role = 0.533 (kept). others: no overlap, no role → 0.
    const pairs = selectCandidatePairs([critic, judge, wanderer], [null, null, null]);
    expect(pairs).toHaveLength(1);
    expect([pairs[0].a.id, pairs[0].b.id].sort()).toEqual(["c", "j"]);
    expect(pairs[0].score).toBeCloseTo((1 / 3) * 0.7 + 0.3, 5);
  });

  it("returns empty when fewer than 2 clear duplicates exist", () => {
    const a = part({ id: "a", canonical_name: "alpha_one" });
    const b = part({ id: "b", canonical_name: "beta_two" });
    expect(selectCandidatePairs([a, b], [null, null])).toEqual([]);
  });
});

describe("buildDuplicateUser", () => {
  it("numbers pairs and shows (none) for missing descriptions", () => {
    const pairs: CandidatePair<LoadedDupPart>[] = [
      { a: part({ id: "a", name: "The Critic", role_category: "MANAGER", description: "judges me" }), b: part({ id: "b", name: "Inner Critic", role_category: "MANAGER" }), score: 0.6 },
    ];
    const out = buildDuplicateUser(pairs);
    expect(out).toContain("[0] A: \"The Critic\" (MANAGER) — desc: judges me");
    expect(out).toContain("B: \"Inner Critic\" (MANAGER) — desc: (none)");
  });
});

describe("parseDuplicateResults", () => {
  it("parses valid results and coerces types", () => {
    const raw = JSON.stringify({ results: [{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: " Critic ", reason: "same" }] });
    expect(parseDuplicateResults(raw)).toEqual([{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: "Critic", reason: "same" }]);
  });

  it("returns [] on garbage and drops non-numeric pair refs", () => {
    expect(parseDuplicateResults("not json")).toEqual([]);
    // Number(null)/Number("")/Number(false) would all coerce to 0 → strict typeof drops them.
    for (const pair of ["x", null, "", false]) {
      expect(parseDuplicateResults(JSON.stringify({ results: [{ pair, isDuplicate: true }] }))).toEqual([]);
    }
  });

  it("does not forge a duplicate from a stringly-typed boolean", () => {
    // Boolean("false") === true — strict === true guards against it.
    expect(parseDuplicateResults(JSON.stringify({ results: [{ pair: 0, isDuplicate: "false" }] }))).toEqual([
      { pair: 0, isDuplicate: false, confidence: 0, suggestedName: "", reason: "" },
    ]);
  });

  it("defaults missing fields", () => {
    const raw = JSON.stringify({ results: [{ pair: 1 }] });
    expect(parseDuplicateResults(raw)).toEqual([{ pair: 1, isDuplicate: false, confidence: 0, suggestedName: "", reason: "" }]);
  });
});

describe("resolveConfirmed", () => {
  const pairs: CandidatePair<LoadedDupPart>[] = [
    { a: part({ id: "a", name: "The Critic" }), b: part({ id: "b", name: "Inner Critic" }), score: 0.6 },
    { a: part({ id: "c", name: "Wanderer" }), b: part({ id: "d", name: "Explorer" }), score: 0.5 },
  ];

  it("keeps confident duplicates, drops low-confidence and non-duplicates, sorts desc", () => {
    const results = [
      { pair: 0, isDuplicate: true, confidence: 0.7, suggestedName: "Critic", reason: "r0" },
      { pair: 1, isDuplicate: true, confidence: 0.9, suggestedName: "", reason: "r1" },
    ];
    const out = resolveConfirmed(results, pairs);
    expect(out.map((c) => c.a.id)).toEqual(["c", "a"]); // 0.9 before 0.7
    expect(out[0].suggestedName).toBe("Wanderer"); // empty → default to a.name
  });

  it("drops below-threshold, non-duplicate, and out-of-range pair refs", () => {
    const results = [
      { pair: 0, isDuplicate: true, confidence: 0.4, suggestedName: "x", reason: "" },
      { pair: 1, isDuplicate: false, confidence: 0.99, suggestedName: "x", reason: "" },
      { pair: 9, isDuplicate: true, confidence: 0.99, suggestedName: "x", reason: "" },
    ];
    expect(resolveConfirmed(results, pairs)).toEqual([]);
  });
});
