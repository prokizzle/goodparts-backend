import { canonicalizeName } from "../crypto/canonicalize.ts";
import { unionCappedText } from "../names/union-capped.ts";
import {
  SUGGESTION_LIMITS,
  type KnownPart,
  type PartSuggestionDraft,
  type StoredSuggestion,
} from "./types.ts";

/**
 * Order-preserving union: blanks dropped, case-insensitive repeats dropped (first spelling wins),
 * capped. public.union_capped_text's exact twin, which confirm uses to put the same lists onto the
 * part (names/union-capped.ts; since GOO-1127 it trims spaces only, as btrim does).
 */
export const unionCapped = unionCappedText;

/**
 * The user's part a suggestion would land on, by reconcile_part's precedence: an exact canonical
 * name first, then an alias. Null when it would be a new part. Aliases canonicalize as the SQL
 * does (crypto/canonicalize.ts, GOO-1129), as the suggestion's own canonical name now is.
 */
export function matchExistingPart(canonicalName: string, parts: readonly KnownPart[]): string | null {
  const exact = parts.find((p) => p.canonicalName === canonicalName);
  if (exact) return exact.id;
  const aliased = parts.find((p) => p.aliases.some((alias) => canonicalizeName(alias) === canonicalName));
  return aliased?.id ?? null;
}

/**
 * Fold one entry's draft into the batch's suggestion of the same canonical name. Never mutates
 * `existing`.
 *
 * The first sighting's name, role and description stand (a later entry fills them only where
 * they are missing): the row is merged by canonical name, and rewriting the label on every entry
 * would make it read as whichever entry happened to run last. Evidence gains this entry once, so
 * a redelivery cannot count an entry twice; confidence keeps the highest any entry gave.
 */
export function mergeDraft(
  existing: StoredSuggestion | null,
  draft: PartSuggestionDraft,
  entryId: string,
  existingPartId: string | null,
): StoredSuggestion {
  const evidence = { entryId, quote: draft.quote };
  if (existing === null) {
    return {
      name: draft.name,
      canonicalName: draft.canonicalName,
      roleCategory: draft.roleCategory,
      description: draft.description,
      triggers: unionCapped([], draft.triggers, SUGGESTION_LIMITS.maxListItems),
      beliefs: unionCapped([], draft.beliefs, SUGGESTION_LIMITS.maxListItems),
      evidence: [evidence],
      confidence: draft.confidence,
      existingPartId,
    };
  }
  const known = existing.evidence.some((e) => e.entryId === entryId);
  return {
    ...existing,
    roleCategory: existing.roleCategory === "UNKNOWN" ? draft.roleCategory : existing.roleCategory,
    description: existing.description ?? draft.description,
    triggers: unionCapped(existing.triggers, draft.triggers, SUGGESTION_LIMITS.maxListItems),
    beliefs: unionCapped(existing.beliefs, draft.beliefs, SUGGESTION_LIMITS.maxListItems),
    evidence: known ? existing.evidence : [...existing.evidence, evidence].slice(0, SUGGESTION_LIMITS.maxEvidence),
    confidence: Math.max(existing.confidence, draft.confidence),
    existingPartId: existing.existingPartId ?? existingPartId,
  };
}
