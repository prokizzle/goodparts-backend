import { isCrisisAdjacentPart, type EligiblePart } from "./part-merge-eligibility.ts";

export type RelationshipType = "protective" | "triggering" | "polarized" | "blended" | "supportive";
type ShowPolicy = { minimumEvidenceEntries: number; unknownRoleMinimumEvidenceEntries: number } | null;

/** Only supportive cleared GOO-951's precision and sample-size bars. Null means hidden. */
export const RELATIONSHIP_SHOW_POLICY: Readonly<Record<RelationshipType, ShowPolicy>> = Object.freeze({
  protective: null,
  triggering: null,
  polarized: null,
  blended: null,
  supportive: Object.freeze({ minimumEvidenceEntries: 2, unknownRoleMinimumEvidenceEntries: 3 }),
});

export interface OwnedRelationshipEvidence {
  entryId: string;
  userId: string;
  sourceKind: "lived_take" | "journal_export" | "other_seed" | "unsent_letter";
}

export interface RelationshipCandidate {
  userId: string;
  type: RelationshipType;
  source: EligiblePart;
  target: EligiblePart;
  dismissed: boolean;
  evidence: readonly OwnedRelationshipEvidence[];
}

const PROTECTOR_ROLES: ReadonlySet<string> = new Set(["MANAGER", "FIREFIGHTER", "PROTECTOR"]);
const COUNTABLE_SOURCE_KINDS: ReadonlySet<OwnedRelationshipEvidence["sourceKind"]> = new Set([
  "lived_take",
  "other_seed",
]);

/** Whether the directed endpoints have the conservative role shape for a relationship type. */
export function hasRelationshipRoleShape(type: RelationshipType, sourceRole: string, targetRole: string): boolean {
  const source = sourceRole.trim().toUpperCase();
  const target = targetRole.trim().toUpperCase();
  if (source === "SELF" || target === "SELF") return false;

  // No other type currently cleared the eval bar; keep its future role contract conservative.
  if (type !== "supportive") return false;
  const sourceCompatible = PROTECTOR_ROLES.has(source) || source === "UNKNOWN";
  const targetCompatible = target === "EXILE" || target === "UNKNOWN";
  return sourceCompatible && targetCompatible && !(source === "UNKNOWN" && target === "UNKNOWN");
}

function countOwnedEvidence(userId: string, evidence: readonly OwnedRelationshipEvidence[]): number {
  const ids = new Set<string>();
  for (const row of evidence) {
    const entryId = row.entryId.trim();
    if (row.userId === userId && entryId !== "" && COUNTABLE_SOURCE_KINDS.has(row.sourceKind)) ids.add(entryId);
  }
  return ids.size;
}

/** Fail closed before a relationship edge can reach a read API or mobile surface. */
export function mayShowRelationship(candidate: RelationshipCandidate): boolean {
  const policy = RELATIONSHIP_SHOW_POLICY[candidate.type];
  if (!policy || candidate.dismissed) return false;
  if (!hasRelationshipRoleShape(candidate.type, candidate.source.role_category, candidate.target.role_category)) {
    return false;
  }
  if (isCrisisAdjacentPart(candidate.source) || isCrisisAdjacentPart(candidate.target)) return false;

  const hasUnknownRole = candidate.source.role_category.trim().toUpperCase() === "UNKNOWN" ||
    candidate.target.role_category.trim().toUpperCase() === "UNKNOWN";
  const minimum = hasUnknownRole ? policy.unknownRoleMinimumEvidenceEntries : policy.minimumEvidenceEntries;
  return countOwnedEvidence(candidate.userId, candidate.evidence) >= minimum;
}
