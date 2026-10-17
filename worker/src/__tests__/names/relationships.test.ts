import { describe, expect, it } from "vitest";
import {
  relationshipClass,
  relationshipDisplay,
  relationshipNormalize,
  relationshipQualified,
  relationshipsConflict,
  relationshipsConflictNamed,
} from "../../names/relationships.ts";
import { RELATIONSHIP_VECTORS as V, tfn } from "./relationship-vectors.ts";

/**
 * names/relationships.ts against what the SQL helpers returned (relationship-vectors.json):
 * every input the pgTAP suites give them, plus a corpus of possessives, curly apostrophes, the
 * user's-side wording, whitespace Postgres and JavaScript disagree on, and case mappings.
 */

/** The inputs where the port disagrees with the vector, as readable rows. */
function misses<T>(inputs: readonly T[], expected: readonly unknown[], fn: (x: T) => unknown) {
  return inputs.map((x, i) => ({ x, sql: expected[i], ts: fn(x) })).filter((m) => m.sql !== m.ts);
}

describe("relationship helpers match the SQL goldens", () => {
  it("covers a real corpus", () => {
    expect(V.labels.length).toBeGreaterThan(150);
    expect(V.conflict).toHaveLength(V.pairLabels.length ** 2);
    expect(V.conflictNamed).toHaveLength(V.pairLabels.length ** 2);
    expect(V.qualified).toHaveLength(V.names.length * V.qualLabels.length);
    // Every display name reaches relationship_qualified.
    expect(new Set(V.qualLabels.map(relationshipDisplay))).toEqual(new Set([null, ...V.display]));
    // Every label the pairwise helpers can tell apart is paired.
    V.labels.forEach((l, i) => {
      if (V.class[i] !== null || V.display[i] !== null) expect(V.pairLabels).toContain(l);
    });
    // The corpus reaches every arm: classes, compounds, leftovers, nulls and NULL conflicts.
    expect(V.class).toContain("mother_in_law");
    expect(V.class).toContain("stepmother");
    expect(V.display).toContain("Boss's wife");
    expect(V.conflictNamed).toContain("n");
  });

  it("relationship_normalize", () => {
    expect(misses(V.labels, V.normalize, relationshipNormalize)).toEqual([]);
  });

  it("relationship_class", () => {
    expect(misses(V.labels, V.class, relationshipClass)).toEqual([]);
  });

  it("relationship_display", () => {
    expect(misses(V.labels, V.display, relationshipDisplay)).toEqual([]);
  });

  it("relationships_conflict and relationships_conflict_named, every pair", () => {
    const pairs = V.pairLabels.flatMap((a) => V.pairLabels.map((b) => [a, b] as const));
    const conflict = misses(pairs, [...V.conflict], ([a, b]) => tfn(relationshipsConflict(a, b)));
    const named = misses(pairs, [...V.conflictNamed], ([a, b]) => tfn(relationshipsConflictNamed(a, b)));
    expect(conflict.slice(0, 20)).toEqual([]);
    expect(named.slice(0, 20)).toEqual([]);
  });

  it("relationship_qualified, every name with every label", () => {
    const pairs = V.names.flatMap((n) => V.qualLabels.map((l) => [n, l] as const));
    expect(misses(pairs, V.qualified, ([n, l]) => relationshipQualified(n, l)).slice(0, 20)).toEqual([]);
  });

  it("spells out the cases the port had to restate (pinned beside the vectors)", () => {
    expect(relationshipClass("The User’s Mother")).toBe("mother");
    expect(relationshipClass("mother of my wife")).toBe("mother_in_law");
    expect(relationshipClass("dad's wife")).toBe("stepmother");
    expect(relationshipClass("boss's wife")).toBeNull();
    expect(relationshipsConflict("boss's wife", "mother")).toBe(true);
    expect(relationshipDisplay("step-mom")).toBe("Stepmother");
    expect(relationshipQualified("Quillon", "boss")).toBe("Quillon (boss)");
    expect(relationshipQualified("Quillon (coworker)", "colleague")).toBe("Quillon (coworker)");
    // NULL in SQL: friend against an unclassed label.
    expect(relationshipsConflictNamed("friend", "business contact")).toBeNull();
    expect(relationshipsConflictNamed("friend", "coworker")).toBe(true);
  });
});
