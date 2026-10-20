import { canonicalizeName } from "../crypto/canonicalize.ts";
import { clampConfidence, stripRoleSuffix } from "../util.ts";
import { coerceRole } from "../stages/types.ts";
import { SUGGESTION_LIMITS, type PartSuggestionDraft } from "./types.ts";

/**
 * Field-by-field validation of one model item (the llm-json-parsing pattern): a bad field is
 * dropped or defaulted, and only an item with no usable name is dropped whole.
 */

/** A string with its whitespace collapsed, capped at `max` characters; null for anything else. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim().slice(0, max).trim();
  return text === "" ? null : text;
}

/** An array's string items, cleaned, first spelling of a case-insensitive repeat kept, capped. */
export function cleanList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const text = cleanText(item, maxChars);
    if (text === null || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
    if (out.length === maxItems) break;
  }
  return out;
}

/** Self is who the user is beneath the parts, never a part of its own (IFS). */
const SELF_CANONICAL = "self";

export function normalizeDraft(item: unknown): PartSuggestionDraft | null {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
  const raw = item as Record<string, unknown>;
  const stripped = stripRoleSuffix(cleanText(raw.name, Number.MAX_SAFE_INTEGER) ?? "");
  const name = stripped.slice(0, SUGGESTION_LIMITS.maxNameChars).trim();
  // canonicalize_part_name's exact port (GOO-1129), so the suggestion's blind index, which the
  // sealer derives from canonical_name, agrees with the part's.
  const canonicalName = canonicalizeName(name);
  if (canonicalName === "" || canonicalName === SELF_CANONICAL) return null;
  return {
    name,
    ...(name !== stripped ? { modelName: stripped } : {}),
    canonicalName,
    roleCategory: coerceRole(raw.roleCategory),
    description: cleanText(raw.description, SUGGESTION_LIMITS.maxDescriptionChars),
    triggers: cleanList(raw.triggers, SUGGESTION_LIMITS.maxListItems, SUGGESTION_LIMITS.maxItemChars),
    beliefs: cleanList(raw.beliefs, SUGGESTION_LIMITS.maxListItems, SUGGESTION_LIMITS.maxItemChars),
    quote: cleanText(raw.quote, SUGGESTION_LIMITS.maxQuoteChars),
    confidence: clampConfidence(raw.confidence),
  };
}
