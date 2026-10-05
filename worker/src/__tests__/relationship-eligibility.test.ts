import { describe, expect, it } from "vitest";
import {
  hasRelationshipRoleShape,
  mayShowRelationship,
  RELATIONSHIP_SHOW_POLICY,
  type RelationshipCandidate,
  type RelationshipType,
} from "../stages/relationship-eligibility.ts";
import type { EligiblePart } from "../stages/part-merge-eligibility.ts";

const owner = "owner-a";
const protector: EligiblePart = { name: "The Guard", role_category: "MANAGER", description: "Keeps watch." };
const exile: EligiblePart = { name: "The Small One", role_category: "EXILE", description: "Feels alone." };
const entries: RelationshipCandidate["evidence"] = [
  { entryId: "entry-1", userId: owner, sourceKind: "lived_take" },
  { entryId: "entry-2", userId: owner, sourceKind: "other_seed" },
];
const candidate = (overrides: Partial<RelationshipCandidate> = {}): RelationshipCandidate => ({
  userId: owner,
  type: "supportive",
  source: protector,
  target: exile,
  dismissed: false,
  evidence: entries,
  ...overrides,
});

describe("RELATIONSHIP_SHOW_POLICY", () => {
  it("only enables the type that cleared GOO-951's precision bar", () => {
    expect(RELATIONSHIP_SHOW_POLICY).toEqual({
      protective: null,
      triggering: null,
      polarized: null,
      blended: null,
      supportive: { minimumEvidenceEntries: 2, unknownRoleMinimumEvidenceEntries: 3 },
    });
  });
});

describe("hasRelationshipRoleShape", () => {
  it("requires a protector-role source and exile target for supportive edges", () => {
    for (const role of ["MANAGER", "FIREFIGHTER", "PROTECTOR"]) {
      expect(hasRelationshipRoleShape("supportive", role, "EXILE")).toBe(true);
    }
    expect(hasRelationshipRoleShape("supportive", "EXILE", "MANAGER")).toBe(false);
    expect(hasRelationshipRoleShape("supportive", "UNKNOWN", "MANAGER")).toBe(false);
    expect(hasRelationshipRoleShape("supportive", "MANAGER", "FIREFIGHTER")).toBe(false);
  });

  it("allows one UNKNOWN endpoint only when the other endpoint fits the known role", () => {
    expect(hasRelationshipRoleShape("supportive", "UNKNOWN", "EXILE")).toBe(true);
    expect(hasRelationshipRoleShape("supportive", "PROTECTOR", "UNKNOWN")).toBe(true);
    expect(hasRelationshipRoleShape("supportive", "UNKNOWN", "UNKNOWN")).toBe(false);
  });

  it("never accepts Self and keeps unevaluated types closed", () => {
    expect(hasRelationshipRoleShape("supportive", "SELF", "EXILE")).toBe(false);
    expect(hasRelationshipRoleShape("supportive", "MANAGER", "SELF")).toBe(false);
    for (const type of ["protective", "triggering", "polarized", "blended"] as RelationshipType[]) {
      expect(hasRelationshipRoleShape(type, "MANAGER", "EXILE")).toBe(false);
    }
  });
});

describe("mayShowRelationship", () => {
  it("shows a known-role edge with two distinct owned lived or other-seed entries", () => {
    expect(mayShowRelationship(candidate())).toBe(true);
  });

  it("hides an edge dismissed by the user", () => {
    expect(mayShowRelationship(candidate({ dismissed: true }))).toBe(false);
  });

  it("hides an edge below the two-entry evidence floor", () => {
    expect(mayShowRelationship(candidate({ evidence: entries.slice(0, 1) }))).toBe(false);
  });

  it("hides supportive edges with a role-inconsistent endpoint pair", () => {
    expect(mayShowRelationship(candidate({
      source: { ...exile, role_category: "EXILE" },
      target: { ...protector, role_category: "MANAGER" },
    }))).toBe(false);
  });

  it("counts distinct entry ids only", () => {
    const repeated = [entries[0]!, { ...entries[0]!, sourceKind: "other_seed" as const }];
    expect(mayShowRelationship(candidate({ evidence: repeated }))).toBe(false);
  });

  it("counts only owner-matching entries", () => {
    const otherOwner = entries.map((row) => ({ ...row, userId: "owner-b" }));
    expect(mayShowRelationship(candidate({ evidence: otherOwner }))).toBe(false);
  });

  it("does not count evidence rows without an entry id", () => {
    const missingIds = entries.map((row) => ({ ...row, entryId: " " }));
    expect(mayShowRelationship(candidate({ evidence: missingIds }))).toBe(false);
  });

  it("does not count journal exports or unsent letters", () => {
    const excluded = [
      { entryId: "entry-1", userId: owner, sourceKind: "journal_export" as const },
      { entryId: "entry-2", userId: owner, sourceKind: "unsent_letter" as const },
    ];
    expect(mayShowRelationship(candidate({ evidence: excluded }))).toBe(false);
  });

  it("requires three entries when one endpoint has an UNKNOWN role", () => {
    const unknownSource = { ...candidate(), source: { ...protector, role_category: "UNKNOWN" } };
    expect(mayShowRelationship(unknownSource)).toBe(false);
    expect(mayShowRelationship(candidate({
      ...unknownSource,
      evidence: [...entries, { entryId: "entry-3", userId: owner, sourceKind: "lived_take" }],
    }))).toBe(true);
  });

  it("hides crisis-adjacent endpoints and their evidence", () => {
    const crisisExile: EligiblePart = {
      name: "The Cutter",
      role_category: "EXILE",
      description: "Urges her to cut herself.",
    };
    expect(mayShowRelationship(candidate({ target: crisisExile }))).toBe(false);
    expect(mayShowRelationship(candidate({
      source: { ...protector, name: "The Self-Harm Urge", description: "Reaches for a blade." },
    }))).toBe(false);
  });

  it("hides every edge type that did not clear the eval bar", () => {
    for (const type of ["protective", "triggering", "polarized", "blended"] as const) {
      expect(mayShowRelationship(candidate({ type }))).toBe(false);
    }
  });
});
