import { extractJsonObject } from "../llm/shared.ts";
import { unionCapped } from "./merge.ts";
import { normalizeDraft } from "./normalize.ts";
import { SUGGESTION_LIMITS, type PartSuggestionDraft, type SuggestionParseResult } from "./types.ts";

/**
 * A model answer to SUGGEST_PARTS_SYSTEM, as drafts ready to merge.
 *
 * Three outcomes, and the difference between the last two is the point:
 *   ok          — at least one draft survived: confidence >= 0.6, a canonical name, not Self;
 *                 one per canonical name (the most confident, lists unioned), at most five,
 *                 most confident first.
 *   empty       — the answer was readable and held nothing worth suggesting.
 *   unparseable — no JSON object, or no `suggestions` array: nothing is written anywhere, and the
 *                 batch records the entry as unparseable so the no-op is visible.
 * One malformed item never makes the whole answer unparseable; it is skipped.
 */
export function parseSuggestions(raw: string): SuggestionParseResult {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(raw);
  } catch {
    return { kind: "unparseable", reason: "no_json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "unparseable", reason: "not_object" };
  }
  const items = (parsed as Record<string, unknown>).suggestions;
  if (!Array.isArray(items)) return { kind: "unparseable", reason: "no_suggestions_array" };

  const byName = new Map<string, PartSuggestionDraft>();
  for (const item of items) {
    const draft = normalizeDraft(item);
    if (draft === null || draft.confidence < SUGGESTION_LIMITS.minConfidence) continue;
    const seen = byName.get(draft.canonicalName);
    byName.set(draft.canonicalName, seen === undefined ? draft : combine(seen, draft));
  }
  const drafts = [...byName.values()]
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, SUGGESTION_LIMITS.maxPerEntry);
  return drafts.length === 0 ? { kind: "empty" } : { kind: "ok", drafts };
}

/** Two drafts of one name in one answer: the more confident one's fields, both lists. */
function combine(a: PartSuggestionDraft, b: PartSuggestionDraft): PartSuggestionDraft {
  const [lead, other] = b.confidence > a.confidence ? [b, a] : [a, b];
  return {
    ...lead,
    triggers: unionCapped(lead.triggers, other.triggers, SUGGESTION_LIMITS.maxListItems),
    beliefs: unionCapped(lead.beliefs, other.beliefs, SUGGESTION_LIMITS.maxListItems),
  };
}
