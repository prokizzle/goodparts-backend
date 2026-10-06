import { BENIGN_IDIOMS, detectCrisisSignal, normalizeForMatch } from "../crisisSignal.ts";
import { PART_CRISIS_TERMS } from "../partCrisisTerms.ts";

/**
 * Which part pairs the duplicate stage may ever suggest merging (GOO-940).
 *
 * Production asked whether a guilt-carrying PROTECTOR part and a self-harm FIREFIGHTER part
 * were one part, at confidence 0.8, because "both involve guilt and a drastic escape response". The prompt already said that different roles are not duplicates; the model folded
 * them anyway. So the rule is applied in code, before the model sees a pair, and the prompt is
 * not trusted to hold it.
 *
 * Two rules:
 *
 * 1. **Same role, or one unclassified.** In IFS a part's role is its job, and two parts with
 *    different jobs are different parts even when they share a theme. Every one of the 11 merges
 *    users accepted in production was same-role. UNKNOWN pairs with anything, because an
 *    unclassified part has no role to contradict. SELF never pairs: Self is not a part
 *    (decision 017). PROTECTOR is not treated as an umbrella over MANAGER and FIREFIGHTER, though
 *    IFS uses it that way, because the production case was exactly PROTECTOR against FIREFIGHTER.
 *    The cost is measured in evals/part-duplicate-roles: a true duplicate that the role classifier
 *    split across roles is not suggested. The user can still merge it by hand, or correct the
 *    role, after which it can be suggested.
 * 2. **Never a crisis-adjacent part.** Folding a self-harm or suicidal part into another part is
 *    clinically loaded, and a merge suggestion is not the place to make that call. Such a part
 *    is left to the user: they can merge it by hand.
 */

/** Roles that can never be paired, whatever the other side is. */
const NEVER_PAIRED = new Set(["SELF"]);
/** A role that matches anything, because it asserts nothing. */
const UNCLASSIFIED = "UNKNOWN";

export function rolesMayMerge(a: string, b: string): boolean {
  if (NEVER_PAIRED.has(a) || NEVER_PAIRED.has(b)) return false;
  return a === b || a === UNCLASSIFIED || b === UNCLASSIFIED;
}

/**
 * How a part's own text talks about self-harm and suicide, beyond the shared lexicon.
 *
 * The shared crisis lexicon (crisisSignal.ts, generated from packages/crisis-signal) is written for
 * journal entries, in the first person: "hurt myself", "want to die". It still applies here, since a
 * part's text is often in the user's voice. But a part is usually named and described in the third
 * person, "The Self-Harm Urge", "cuts herself", "doesn't want to live", which that lexicon misses.
 * These are whole-word phrases after normalizeForMatch, which drops apostrophes ("doesn't" becomes
 * "doesnt") and turns punctuation into spaces ("self-harm" becomes "self harm"). Over-matching only
 * keeps a pair out of merge suggestions, which the user can still make by hand; under-matching is
 * the risk, so the list errs wide.
 */
const padded = (text: string) => ` ${normalizeForMatch(text)} `;
const PART_PHRASES = PART_CRISIS_TERMS.map((t) => ` ${t} `);
// The shared lexicon's benign idioms ("killing myself laughing") are removed before this scan
// too, the way detectCrisisSignal removes them, or the reflexive phrases above would match them.
const IDIOMS = BENIGN_IDIOMS.map(padded);
const withoutIdioms = (haystack: string) => IDIOMS.reduce((h, idiom) => h.split(idiom).join(" "), haystack);

/**
 * Whether any of a part's own text is about self-harm or suicide: its name, former names,
 * description, summary, beliefs and triggers.
 */
export function isCrisisAdjacentPart(part: EligiblePart): boolean {
  const texts = [
    part.name, part.description, part.summary,
    ...(part.name_aliases ?? []), ...(part.beliefs ?? []), ...(part.triggers ?? []),
  ].filter((t): t is string => typeof t === "string" && t.length > 0);
  if (detectCrisisSignal(texts).detected) return true;
  const haystacks = texts.map((t) => withoutIdioms(padded(t)));
  return PART_PHRASES.some((phrase) => haystacks.some((h) => h.includes(phrase)));
}

export interface EligiblePart {
  role_category: string;
  name: string;
  description: string | null;
  summary?: string | null;
  name_aliases?: readonly string[] | null;
  beliefs?: readonly string[] | null;
  triggers?: readonly string[] | null;
}

/** Whether the duplicate stage may ask the user to merge these two parts. */
export function mayBeMergeSuggested(a: EligiblePart, b: EligiblePart): boolean {
  return rolesMayMerge(a.role_category, b.role_category) && !isCrisisAdjacentPart(a) && !isCrisisAdjacentPart(b);
}
