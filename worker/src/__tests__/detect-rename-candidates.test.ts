import { describe, it, expect } from "vitest";
import {
  GENERIC_CANONICALS,
  isRenameCandidate,
  selectRenameCandidates,
  buildRenameUser,
  parseRenameResults,
  resolveRenames,
  groupQuotes,
  type LoadedRenamePart,
} from "../stages/detect-rename-candidates.ts";
import { canonicalize } from "../util.ts";

function part(p: Partial<LoadedRenamePart> & { id: string }): LoadedRenamePart {
  const name = p.name ?? p.id;
  return {
    id: p.id,
    name,
    // The loader's stored plaintext name; the same as the opened one unless a test says otherwise.
    stored_name: p.stored_name ?? name,
    canonical_name: p.canonical_name ?? canonicalize(name),
    role_category: p.role_category ?? "UNKNOWN",
    description: p.description ?? null,
  };
}

describe("isRenameCandidate", () => {
  it("flags a role-suffix-only name (canonicalizes to empty)", () => {
    expect(isRenameCandidate(part({ id: "a", name: "(MANAGER)", canonical_name: "" }))).toBe(true);
  });

  it("flags a 'Part N' placeholder in any spacing/case", () => {
    expect(isRenameCandidate(part({ id: "a", name: "Part 1" }))).toBe(true);
    expect(isRenameCandidate(part({ id: "b", name: "part2" }))).toBe(true);
    expect(isRenameCandidate(part({ id: "c", name: "Part  3" }))).toBe(true);
  });

  it("flags a stock generic canonical", () => {
    expect(isRenameCandidate(part({ id: "a", name: "Voice", canonical_name: "voice" }))).toBe(true);
    expect(isRenameCandidate(part({ id: "b", name: "Manager", canonical_name: "manager" }))).toBe(true);
  });

  it("leaves a specific, meaningful name alone", () => {
    expect(isRenameCandidate(part({ id: "a", name: "The Inner Critic" }))).toBe(false);
    expect(isRenameCandidate(part({ id: "b", name: "Little Caretaker" }))).toBe(false);
  });

  it("does not treat 'Partner' as a Part N placeholder", () => {
    expect(isRenameCandidate(part({ id: "a", name: "Partner" }))).toBe(false);
  });
});

describe("selectRenameCandidates", () => {
  it("keeps only gated parts", () => {
    const parts = [
      part({ id: "weak1", name: "Part 1" }),
      part({ id: "good", name: "The Inner Critic" }),
      part({ id: "weak2", name: "Voice", canonical_name: "voice" }),
    ];
    expect(selectRenameCandidates(parts).map((p) => p.id)).toEqual(["weak1", "weak2"]);
  });

  it("caps the candidate count at 20", () => {
    const parts = Array.from({ length: 25 }, (_, i) => part({ id: `p${i}`, name: `Part ${i + 1}` }));
    expect(selectRenameCandidates(parts)).toHaveLength(20);
  });
});

describe("buildRenameUser archetype grounding (GOO-363)", () => {
  const c = part({ id: "a", name: "Part 1", role_category: "EXILE", description: "scared and small" });

  it("carries a resemblance when one cleared the similarity floor", () => {
    const out = buildRenameUser([c], new Map(), new Map([
      ["a", { name: "Abandoned Child", roleCategory: "EXILE", similarity: 0.71 }],
    ]));
    expect(out).toContain('resembles the archetype "Abandoned Child" (EXILE)');
  });

  it("says nothing at all for a part that resembles nothing", () => {
    // A least-bad match presented as a resemblance is worse than no resemblance: the
    // model would reason from a similarity the measurement showed to be noise.
    expect(buildRenameUser([c], new Map(), new Map())).not.toContain("resembles");
  });

  it("is unchanged when no grounding is passed, so the old call site still works", () => {
    expect(buildRenameUser([c], new Map())).toBe(buildRenameUser([c], new Map(), new Map()));
  });

  it("grounds only the parts that matched, not every part in the batch", () => {
    const other = part({ id: "b", name: "Part 2", role_category: "MANAGER" });
    const out = buildRenameUser([c, other], new Map(), new Map([
      ["a", { name: "Abandoned Child", roleCategory: "EXILE", similarity: 0.71 }],
    ]));
    const lines = out.split("\n");
    expect(lines.find((l) => l.startsWith("[0]"))).toContain("resembles");
    expect(lines.find((l) => l.startsWith("[1]"))).not.toContain("resembles");
  });
});

describe("buildRenameUser", () => {
  it("renders name, role, description and quotes", () => {
    const c = part({ id: "a", name: "Part 1", role_category: "EXILE", description: "scared and small" });
    const out = buildRenameUser([c], new Map([["a", ["I felt tiny", "I hid"]]]));
    expect(out).toContain('[0] name: "Part 1" (EXILE)');
    expect(out).toContain("desc: scared and small");
    expect(out).toContain('quotes: "I felt tiny"; "I hid"');
  });

  it("uses (none) for a missing description and no quotes", () => {
    const out = buildRenameUser([part({ id: "a", name: "Voice", canonical_name: "voice" })], new Map());
    expect(out).toContain("desc: (none)");
    expect(out).toContain("quotes: (none)");
  });
});

describe("parseRenameResults", () => {
  it("parses well-formed results and trims strings", () => {
    const raw = JSON.stringify({
      results: [{ index: 0, shouldRename: true, suggestedName: "  The Critic  ", confidence: 0.8, reason: " harsh voice " }],
    });
    expect(parseRenameResults(raw)).toEqual([
      { index: 0, shouldRename: true, suggestedName: "The Critic", confidence: 0.8, reason: "harsh voice" },
    ]);
  });

  it("returns [] on garbage output", () => {
    expect(parseRenameResults("not json at all")).toEqual([]);
  });

  it("drops entries with a non-numeric index and coerces loose types", () => {
    const raw = JSON.stringify({
      results: [
        { index: "0", shouldRename: true, suggestedName: "X", confidence: 0.9 },
        { index: 1, shouldRename: "true", suggestedName: 5, confidence: "0.9" },
      ],
    });
    // First dropped (index not a number). Second kept but shouldRename/strings/confidence coerced to safe defaults.
    expect(parseRenameResults(raw)).toEqual([
      { index: 1, shouldRename: false, suggestedName: "", confidence: 0, reason: "" },
    ]);
  });
});

describe("resolveRenames", () => {
  const candidates = [
    part({ id: "a", name: "Part 1", canonical_name: "part_1" }),
    part({ id: "b", name: "Voice", canonical_name: "voice" }),
  ];
  const existing = new Set(candidates.map((p) => p.canonical_name));
  const mk = (o: Partial<{ index: number; shouldRename: boolean; suggestedName: string; confidence: number; reason: string }>) => ({
    index: o.index ?? 0,
    shouldRename: o.shouldRename ?? true,
    suggestedName: o.suggestedName ?? "The Critic",
    confidence: o.confidence ?? 0.9,
    reason: o.reason ?? "r",
  });

  it("keeps a confident, canonicalizable, non-colliding suggestion", () => {
    const out = resolveRenames([mk({})], candidates, existing);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ suggestedName: "The Critic", suggestedCanonical: "the_critic" });
    expect(out[0]!.part.id).toBe("a");
  });

  it("drops low-confidence and shouldRename=false", () => {
    expect(resolveRenames([mk({ confidence: 0.5 })], candidates, existing)).toEqual([]);
    expect(resolveRenames([mk({ shouldRename: false })], candidates, existing)).toEqual([]);
  });

  it("drops a non-canonicalizable suggestion", () => {
    expect(resolveRenames([mk({ suggestedName: "!!!" })], candidates, existing)).toEqual([]);
  });

  it("drops a no-op rename (suggestion equals current canonical)", () => {
    expect(resolveRenames([mk({ index: 1, suggestedName: "Voice" })], candidates, existing)).toEqual([]);
  });

  it("drops a suggestion that collides with another existing part", () => {
    // Candidate 'a' (part_1) suggested "Voice" → canonical 'voice' already owned by part 'b'.
    expect(resolveRenames([mk({ index: 0, suggestedName: "Voice" })], candidates, existing)).toEqual([]);
  });

  it("skips an out-of-range index", () => {
    expect(resolveRenames([mk({ index: 9 })], candidates, existing)).toEqual([]);
  });

  it("dedupes a same-name batch keeping the higher-confidence candidate regardless of input order", () => {
    // Lower-confidence duplicate appears FIRST in input; the higher-confidence one must still win.
    const out = resolveRenames(
      [mk({ index: 0, suggestedName: "The Critic", confidence: 0.7 }), mk({ index: 1, suggestedName: "The Critic", confidence: 0.95 })],
      candidates,
      existing,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.part.id).toBe("b");
    expect(out[0]!.confidence).toBeCloseTo(0.95, 5);
  });

  it("does not mutate the caller's existingCanonicals set", () => {
    const set = new Set(candidates.map((p) => p.canonical_name));
    resolveRenames([mk({ index: 0, suggestedName: "The Critic" })], candidates, set);
    expect(set.has("the_critic")).toBe(false);
  });

  it("sorts by confidence desc and caps at 5", () => {
    const many = Array.from({ length: 7 }, (_, i) => part({ id: `p${i}`, name: `Part ${i + 1}`, canonical_name: `part_${i + 1}` }));
    // All above the 0.6 threshold (0.60..0.90) so the cap, not the threshold, trims.
    const results = many.map((_, i) => mk({ index: i, suggestedName: `Name ${i}`, confidence: 0.6 + i * 0.05 }));
    const out = resolveRenames(results, many, new Set(many.map((p) => p.canonical_name)));
    expect(out).toHaveLength(5);
    expect(out.map((c) => c.confidence)).toEqual([0.9, 0.85, 0.8, 0.75, 0.7].map((n) => expect.closeTo(n, 5)));
  });
});

describe("groupQuotes", () => {
  it("groups by part, caps per part, and skips blank/null quotes", () => {
    const rows = [
      { part_id: "a", quote: "first" },
      { part_id: "a", quote: "  " },
      { part_id: "a", quote: null },
      { part_id: "a", quote: "second" },
      { part_id: "a", quote: "third" },
      { part_id: "a", quote: "fourth" },
      { part_id: "b", quote: "only" },
    ];
    const map = groupQuotes(rows, 3);
    expect(map.get("a")).toEqual(["first", "second", "third"]);
    expect(map.get("b")).toEqual(["only"]);
  });
});

describe("GENERIC_CANONICALS", () => {
  it("contains the stock role/placeholder words", () => {
    for (const w of ["part", "voice", "unknown", "manager", "self"]) expect(GENERIC_CANONICALS.has(w)).toBe(true);
  });
});
