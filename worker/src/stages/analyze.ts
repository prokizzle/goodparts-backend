import { withPartsRoster } from "./parts-roster.ts";
import { isTainted, markTainted } from "../sealing/taint.ts";
import { versionGuard, withheldWhileTainted, writeProseAnswer } from "../sealing/sealed-only.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql, updateEntry, updateEntryForGeneration } from "../db.ts";
import { writeUnderEntryOwner } from "./entry-owner-lock.ts";
import { isSuggestOnlySource } from "../part-suggestions/types.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { stripRoleSuffix } from "../util.ts";
import { loadPersonsRoster, personsRosterBlock } from "./persons-roster.ts";
import { ANALYZE_USER_LABEL_SOURCE, coerceRole, coerceStance, type AnalysisResult, type DetectedPart, type Stage } from "./types.ts";
import { CRISIS_ANALYSIS_GUIDANCE, CRISIS_SAFE_SUMMARY, detectCrisisSignal } from "../crisisSignal.ts";
import { OWN_EXPERIENCE_GUIDE, ROLE_CATEGORY_GUIDE } from "./ifs-guides.ts";
import { rethrowIfFenced } from "./entry-alive-fence.ts";
import { type OpenerDeps, openerFor } from "../sealing/opener.ts";
import { openRows } from "../sealing/open-rows.ts";
import { loadNameKeys, type NameKeys } from "../sealing/name-keys.ts";
import { insertPromptSealed } from "../sealing/prompt-insert.ts";
import {
  type EchoSource,
  loadPartEchoSources,
  loadPersonEchoSources,
  loadPromptEchoes,
  NO_PROMPT_ECHOES,
  type PromptEchoes,
  plaintextFor,
  writtenDescriptionFor,
  writtenNameFor,
} from "../names/echo.ts";

// Re-exported: reclassify-parts.ts and the tests import them from here. They live in
// ./ifs-guides.ts, a module with no I/O imports, so the part-suggestion prompt (GOO-785) can
// share them without pulling the database client in.
export { OWN_EXPERIENCE_GUIDE, ROLE_CATEGORY_GUIDE };

// How the user was RELATING to the part in this entry (GOO-377) — a separate axis from what
// the part does. roleCategory is a property of the part and barely moves; stance is a
// property of this one moment and is the thing that actually changes with practice.
//
// Same register as ROLE_CATEGORY_GUIDE above, and for the same reason: naming five words and
// leaving the model to infer them from the words alone is what produced the roleCategory
// misclassification. Each line says what the ENTRY has to show, not what the word connotes.
//
// This is the weakest of the four sites the vocabulary lives at — a prompt is a request, not
// a constraint. `coerceStance` (types.ts) is the enforcement, and the CHECK in
// 20260813000002_entry_parts_stance.sql is the backstop; a model answering "detached" is an
// ordinary event that lands as null, not an error. The omit instruction is therefore doing
// real work: it is the only lever on the false-positive rate, because nothing downstream can
// tell a confident wrong stance from a right one.
//
// In SYSTEM rather than the user message, like ROLE_CATEGORY_GUIDE: identical every entry, so
// it stays cacheable and costs nothing per analysis.
export const STANCE_GUIDE = `The optional "stance" records how the USER was relating to the part in THIS entry — not what the part does:
- blended: speaking AS the part, no separation ("I'm worthless", "I'm just lazy").
- critical: at war with it, wanting it gone ("I hate this part of me").
- observing: aware of it as a part, neutral separation ("there's that voice again").
- curious: interested in it, asking what it wants or what it is afraid of.
- compassionate: warm toward it, appreciating that it is trying to protect something.
OMIT "stance" entirely when the entry does not show how the user was relating to the part.
A guessed stance is worse than a missing one. Never infer it from the part's role, from the
mood, or from how the entry sounds overall — only from what the user says about this part.`;

/**
 * What mood.score means (GOO-930). Undefined, the models disagreed: DeepSeek V4 scored intensity
 * ("Exhausted 8"), Bedrock DeepSeek V3.2 scored how good the mood was ("Content 8"), so every
 * trend across the switch was wrong. It is now valence, and parseMoodScore holds the range.
 */
export const MOOD_SCALE_GUIDE = `mood.primary is one or two lowercase words naming the main feeling ("anxious", "quietly hopeful").
mood.score is how the user feels overall, from 1 (very low: distressed, hopeless, overwhelmed) to
10 (very good: calm, content, joyful), with 5 for neutral or mixed. It measures how good or bad the
mood is, not how intense the feeling is: strong anxiety is a low score, deep calm a high one. Use a
whole number.`;

/** Mood labels longer than this are a sentence, not a label. */
const MOOD_LABEL_MAX = 40;

/**
 * mood.score on the defined 1-10 scale, or null. A value outside it is not clamped: 0-1, 0-100
 * or -1..1 is another scale, and clamping would turn it into a confident wrong number.
 */
export function parseMoodScore(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return null;
  const score = Math.round(n);
  return score >= 1 && score <= 10 ? score : null;
}

/** mood.primary lowercased and trimmed, so "Reflective" and "reflective" group (GOO-930). */
export function normalizeMoodLabel(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  let label = value
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’.,;:!?…]+$/gu, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (label.length > MOOD_LABEL_MAX) {
    const clipped = label.slice(0, MOOD_LABEL_MAX + 1);
    const lastSpace = clipped.lastIndexOf(" ");
    label = (lastSpace > 0 ? clipped.slice(0, lastSpace) : label.slice(0, MOOD_LABEL_MAX)).trim();
  }
  return label || "unknown";
}

// Exported so worker/src/__tests__/analyze-prompt-sync.test.ts can hold the eval
// mirror (worker/evals/analyze.prompt.js) to exact equality with this string.
export const SYSTEM = `You are an Internal Family Systems (IFS) journaling analyst. Given a journal
entry, write a short title, then identify the IFS "parts" present, the overall mood,
recurring themes, and a short warm, non-clinical summary. Each part has a roleCategory of
PROTECTOR, EXILE, FIREFIGHTER, or MANAGER. Do not diagnose.

${SECOND_PERSON}

${ROLE_CATEGORY_GUIDE}

${STANCE_GUIDE}

${CRISIS_ANALYSIS_GUIDANCE}

${MOOD_SCALE_GUIDE}

Return ONLY JSON of this shape:
{
  "title": "string (a 3-6 word, Title Case headline capturing this entry; no quotes or trailing punctuation; 45 characters or fewer)",
  "mood": { "primary": "string", "score": 1-10 },
  "themes": ["string", ...],
  "summary": "string",
  "parts": [
    { "name": "string", "userLabel": "string (OPTIONAL — the name the user calls this part, e.g. \"my critic\"; omit when they gave it no name)",
      "roleCategory": "PROTECTOR|EXILE|FIREFIGHTER|MANAGER",
      "description": "string", "quote": "string", "sentiment": -1.0 to 1.0,
      "stance": "blended|critical|observing|curious|compassionate (OPTIONAL — omit when the entry does not show it)" }
  ]
}
When a list of the user's EXISTING parts is provided, reuse an existing part's EXACT
name only when this entry clearly identifies that same part: by that name, or by a
description that could only be that part. When the user gives a part a name of their
own that matches no existing name, keep it as a NEW part under the user's name, even
when its role or roleCategory matches an existing part: a shared role does not make two
parts the same. Reuse: the entry says "my critic was loud again" and "The Critic" exists.
Keep separate: the entry calls a voice "the perfectionist" and only "The Taskmaster"
exists, even though both are MANAGERs. A part the user does NOT name is not a new name:
reuse the existing part it plainly is (doom-scrolling to escape is "The Scroller" when
that exists) rather than inventing one. Whenever the user names a part themselves, put
the name they used in "userLabel", even when you reuse an existing name. A name only:
never a verb, an action, or a description of what the part did.
When a REFERENCE ARCHETYPES list is provided, use it ONLY to choose roleCategory
consistently — find the archetype closest to the part you detected and take its
category. Never use an archetype's name as the part's name, and never bend the part
toward an archetype: the user's own words for their part always win, and a part that
resembles no archetype keeps the category you judge fits.

${OWN_EXPERIENCE_GUIDE}`;

/** Soft analysis context for an entry recorded in answer to a gap-fill prompt:
 * the prompt text plus, when known, the part/person it was about. Steers the
 * model toward enriching that record without forcing an association. */
export function formatPromptContext(
  promptText: string,
  targetKind: string | null,
  targetName: string | null,
): string {
  // JSON.stringify quotes + escapes the user-controlled prompt text and target
  // name, so an embedded quote or newline can't break the framing or smuggle in
  // instructions (prompt-injection hardening). targetKind is our own enum.
  const base = `The user recorded this in response to the prompt: ${JSON.stringify(promptText)}`;
  return targetKind && targetName
    ? `${base}\nIt is likely about their ${targetKind} ${JSON.stringify(targetName)} — weight that when analyzing, but stay faithful to what they actually said.`
    : base;
}

/** Build the analyze user message. Optionally seeds the model with the user's
 * existing parts (so it reuses names instead of creating near-duplicates) and a
 * prompt context (when this entry answers a gap-fill prompt). */
export function buildAnalyzeUser(
  text: string,
  existing: { name: string; role_category: string }[],
  promptContext?: string | null,
  archetypes: { name: string; role_category: string }[] = [],
  personsRoster?: string | null,
): string {
  const sections: string[] = [];
  if (promptContext) sections.push(`PROMPT CONTEXT:\n${promptContext}`);
  // GOO-454: current person names — the summary is user-facing prose, and
  // without this it copies whatever spelling the transcriber produced.
  if (personsRoster) sections.push(personsRoster);
  if (existing.length > 0) {
    const list = existing.map((p) => `- ${p.name} (${p.role_category})`).join("\n");
    sections.push(`EXISTING PARTS (reuse an exact name only when this entry clearly means that part; a part the user names differently is a new part):\n${list}`);
  }
  if (archetypes.length > 0) {
    // Names + category only, not descriptions. What the model gets wrong is the MAPPING
    // from a recognised archetype to a category, not what the archetypes mean — it knows
    // IFS. Descriptions would roughly triple the token cost of this block for the part
    // the model already has.
    //
    // Placed AFTER existing parts on purpose: the nearest thing in the prompt to the
    // entry should be the user's own vocabulary, not the canonical one.
    const list = archetypes.map((a) => `- ${a.name} (${a.role_category})`).join("\n");
    sections.push(
      `REFERENCE ARCHETYPES (for choosing roleCategory only — do NOT use these as part names):\n${list}`,
    );
  }
  if (sections.length === 0) return text;
  return `${sections.join("\n\n")}\n\nJOURNAL ENTRY:\n${text}`;
}

/** Load the prompt an entry was recorded against (if any), resolving the target
 * part/person name, and format it as analysis context. Null when prompt-less.
 * Every lookup is scoped to `userId`: the worker runs with elevated (service-
 * role) DB access that bypasses RLS, and `entries.prompt_id` / `prompts.target_id`
 * are soft references, so without explicit scoping a mismatched id could leak
 * another tenant's name or prompt text. */
/** GOO-454: roster failures degrade to no name corrections, never a failed stage. */
async function loadRosterSafe(userId: string): Promise<string | null> {
  try {
    return personsRosterBlock(await loadPersonsRoster(userId));
  } catch (e) {
    console.warn("persons roster unavailable; analyzing without name corrections", e);
    return null;
  }
}

/**
 * The user's existing part names, seeded into the prompt so the model reuses them instead
 * of inventing near-duplicates.
 *
 * DEGRADED FOR A CRISIS ENTRY, fatal for an ordinary one — the same split `chat` below is
 * written with, one statement earlier. This load is merely CONTEXT: it steers naming and
 * nothing else, and on the crisis path the model's `parts` are discarded outright, so a
 * crisis entry loses literally nothing by analysing without it. Unguarded it was able to
 * cost that entry everything: a rejection threw out of `run` after the deterministic
 * detector had already flagged the transcript but before `crisisSafeAnalysis`, the entry
 * update and the `entry_parts` delete, handing the entry to the pipeline's failure path
 * with the previous run's non-crisis title, summary and parts still standing (GOO-664).
 *
 * An ordinary entry keeps failing on it. Dupe prevention is real work for that entry, and
 * silently analysing without it — inventing a second name for a part the user already has
 * — is a worse outcome than a visible stage failure that retries.
 *
 * The id rides along for upsertParts' label check (GOO-928); the prompt sees names and
 * categories only.
 */
export async function loadExistingParts(
  userId: string,
  crisisDetected: boolean,
  openerDeps: OpenerDeps = {},
): Promise<RosterPart[]> {
  try {
    const sealed = await sql<Omit<RosterPart, "stored_name">[]>`
      select id, name, name_enc, role_category, name_aliases, name_aliases_enc from public.parts
      where user_id = ${userId}
      order by frequency desc, last_seen desc nulls last
      limit 40
    `;
    const opened = (await openRows(userId, sealed, EXISTING_PART_TEXT, openerDeps)).rows;
    // The stored plaintext name rides beside the opened one, for the plaintext writes (GOO-1120).
    return opened.map((r, i) => ({ ...r, stored_name: sealed[i]!.name }) as RosterPart);
  } catch (e) {
    if (!crisisDetected) throw e;
    console.warn("existing parts unavailable for a crisis entry; analyzing without the seed", e);
    return [];
  }
}

/** The sealed text the analysis context reads (decision 031 step 9b, GOO-1120). */
const EXISTING_PART_TEXT = {
  name: { table: "parts", column: "name" },
  name_aliases: { table: "parts", column: "name_aliases" },
} as const;
const PROMPT_TEXT = { text: { table: "prompts", column: "text" } } as const;
const PART_NAME = { name: { table: "parts", column: "name" } } as const;
const PERSON_NAME = { name: { table: "persons", column: "name" } } as const;

/** Exported for the tests, with the opener seam. */
export async function loadPromptContext(
  entryId: string,
  userId: string,
  openerDeps: OpenerDeps = {},
): Promise<string | null> {
  const rows = await sql<{ text: string; text_enc: Uint8Array | null; target_kind: string | null; target_id: string | null }[]>`
    select p.text, p.text_enc, p.target_kind, p.target_id
    from public.entries e
    join public.prompts p on p.id = e.prompt_id and p.user_id = e.user_id
    where e.id = ${entryId} and e.user_id = ${userId}
  `;
  const pr = (await openRows(userId, rows, PROMPT_TEXT, openerDeps)).rows[0];
  if (!pr) return null;

  let targetName: string | null = null;
  if (pr.target_id && pr.target_kind === "part") {
    const r = await sql<{ name: string }[]>`select name, name_enc from public.parts where id = ${pr.target_id} and user_id = ${userId}`;
    targetName = (await openRows(userId, r, PART_NAME, openerDeps)).rows[0]?.name ?? null;
  } else if (pr.target_id && pr.target_kind === "person") {
    const r = await sql<{ name: string }[]>`select name, name_enc from public.persons where id = ${pr.target_id} and user_id = ${userId}`;
    targetName = (await openRows(userId, r, PERSON_NAME, openerDeps)).rows[0]?.name ?? null;
  }
  return formatPromptContext(pr.text ?? "", pr.target_kind, targetName);
}

/** One-line headline: strip wrapping quotes, collapse whitespace, hard-cap the length
 * at a word boundary, and drop trailing punctuation so it always fits one card row. */
const TITLE_MAX = 45;
const WRAPPING_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["“", "”"],
  ["‘", "’"],
];

export function clampTitle(raw: string): string {
  let t = raw
    .trim()
    .replace(/\s+/g, " ")
    .trim();
  for (const [open, close] of WRAPPING_QUOTE_PAIRS) {
    if (t.length >= 2 && t.startsWith(open) && t.endsWith(close)) {
      t = t.slice(open.length, -close.length).trim();
      break;
    }
  }
  if (t.length > TITLE_MAX) {
    const clipped = t.slice(0, TITLE_MAX).trim();
    const lastSpace = clipped.lastIndexOf(" ");
    t = lastSpace > 0 ? clipped.slice(0, lastSpace).trim() : "";
  }
  return t.replace(/[.,;:!?\-\u2026\u2013\u2014]+$/u, "").trim();
}

/**
 * The longest part name, in characters: the bound rename_part and confirm_part_suggestion apply
 * with `btrim(left(p_name, 200))`. reconcile_part_v2 inserts the name it is given unbounded, and
 * the worker seals and indexes that same string, so the name is bounded in the worker, before
 * either, rather than in SQL, where the plaintext would no longer match its sealed copy (GOO-1134).
 *
 * upsertParts applies it to the name reconcile_part_v2 gets, not parseAnalysis to the model's
 * output: a bound applied first could cut a role suffix in half, which stripRoleSuffix would then
 * miss, and a label grows by "The " when it becomes a name. A roster name is never bounded: it is
 * an existing part's identity, and reconcile_part matches it exactly.
 */
export const PART_NAME_MAX = 200;

/** `btrim(left(v, PART_NAME_MAX))`: by code point, as left() counts, so no surrogate pair splits. */
function clampPartName(v: string): string {
  return [...v].slice(0, PART_NAME_MAX).join("").trim();
}

export function parseAnalysis(raw: string): AnalysisResult {
  const obj = extractJsonObject(raw) as Record<string, unknown>;
  const mood = (obj.mood ?? {}) as Record<string, unknown>;
  const rawParts = Array.isArray(obj.parts) ? (obj.parts as Record<string, unknown>[]) : [];
  const title = clampTitle(String(obj.title ?? ""));

  const parts: DetectedPart[] = rawParts
    .map((p) => ({
      name: String(p.name ?? "").trim(),
      roleCategory: coerceRole(p.roleCategory),
      description: p.description ? String(p.description) : undefined,
      quote: p.quote ? String(p.quote) : undefined,
      sentiment: typeof p.sentiment === "number" ? p.sentiment : undefined,
      // Absent, empty or unrecognised all become null — coerceStance has no default to fall
      // back on, unlike coerceRole on the line above. See types.ts for why they differ.
      stance: coerceStance(p.stance),
      userLabel: typeof p.userLabel === "string" && p.userLabel.trim() ? p.userLabel.trim() : undefined,
    }))
    .filter((p) => p.name.length > 0);

  return {
    title: title || null,
    mood: {
      primary: normalizeMoodLabel(mood.primary),
      score: parseMoodScore(mood.score),
    },
    themes: Array.isArray(obj.themes) ? (obj.themes as unknown[]).map(String) : [],
    summary: String(obj.summary ?? ""),
    parts,
  };
}

/**
 * The crisis-safe analysis for an entry the deterministic detector flagged.
 *
 * Built WITHOUT trusting the model to answer AT ALL. Crisis is decided from the
 * transcript, so on this path `summary` and `parts` are discarded whatever the model
 * returned, and the only thing the answer still contributes is the cosmetic title/mood/
 * themes. `raw` is therefore nullable: null is the "no answer" case — the request itself
 * failed or timed out — and it takes the same shell as an unparseable one.
 *
 * Letting a bad or absent answer throw here would hand a crisis entry to the pipeline's
 * failure path — no crisis-safe summary written and the previous run's `entry_parts` left
 * standing, so the stale NON-crisis title, summary and parts stay on screen — over JSON
 * syntax or a 503, which is precisely the failure the deterministic detector exists to
 * make impossible (GOO-664).
 */
function crisisSafeAnalysis(raw: string | null): AnalysisResult {
  // The defaults parseAnalysis applies to a missing field are the right answer for every
  // field a crisis entry keeps, so an empty object IS the shell.
  const EMPTY = "{}";
  let parsed: AnalysisResult;
  try {
    parsed = parseAnalysis(raw ?? EMPTY);
  } catch (e) {
    // Not a stage failure, for the same reason.
    console.warn("analyze returned unparseable JSON for a crisis entry; keeping the safe shell", e);
    parsed = parseAnalysis(EMPTY);
  }
  return { ...parsed, summary: CRISIS_SAFE_SUMMARY, parts: [], crisisDetected: true };
}

/** The owner's parts and persons, opened beside stored, for the echo check (GOO-1139). */
interface Echoes {
  readonly parts: readonly EchoSource[];
  readonly persons: readonly EchoSource[];
}

/**
 * `name` and `name_aliases` are opened (sealed copies decrypted) and serve the prompt and the
 * matching. `stored_name` is the plaintext column as stored: the only name a plaintext write may
 * carry. Decision 031 never copies an opened value into a plaintext column (GOO-1120).
 */
export type RosterPart = {
  id: string;
  name: string;
  stored_name: string;
  role_category: string;
  name_aliases?: string[] | null;
};

/** Every name reconcile_part would match a roster part on: its name and its old names. */
const namesOf = (r: RosterPart): string[] => [r.name, ...(r.name_aliases ?? [])];

/** Possessives and determiners people put before a part's name ("my critic", "that one"). */
const LEADING_DETERMINERS = new Set([
  "the", "a", "an", "my", "our", "your", "this", "that", "his", "her", "their",
]);

/**
 * Words that do not tell two part names apart: the determiners above, the generic nouns people
 * put around a name ("the editor voice", "that anxious part of me"), and the IFS modifiers that
 * qualify any part ("my inner critic" is "The Critic").
 */
const LABEL_FILLER = new Set([
  ...LEADING_DETERMINERS,
  "part", "parts", "voice", "side", "one", "of", "me", "inner", "internal",
]);

/** Trailing generic nouns dropped when a label becomes a part name ("my critic voice"). */
const TRAILING_GENERIC = new Set(["part", "parts", "voice", "side"]);

/**
 * Words that make a label a clause, not a name ("the voice that kept nagging", "it was
 * scared"). The model fills userLabel unreliably, so a label carrying one never overrides.
 * "that" opening a label is a determiner ("that critic"), so position 0 is exempt for those.
 */
const CLAUSE_WORDS = new Set([
  "who", "which", "that", "when", "where", "while", "because", "if",
  "is", "was", "were", "are", "am", "be", "been", "being", "it", "i", "you", "we", "they",
  "keep", "keeps", "kept", "get", "gets", "got", "make", "makes", "made",
  "want", "wants", "wanted", "say", "says", "said", "tell", "tells", "told",
]);

/** More distinguishing words than a part name has: a description, not a name. */
const MAX_NAME_WORDS = 3;

function nameWords(name: string): string[] {
  return canonicalizeName(name)
    .split("_")
    .filter((w) => w.length > 0 && !LABEL_FILLER.has(w));
}

/** Could this label be a name at all, or is it a clause or a description the model wrote? */
function isNameLike(label: string): boolean {
  const tokens = canonicalizeName(label).split("_").filter((w) => w.length > 0);
  const clause = tokens.some((t, i) => CLAUSE_WORDS.has(t) && !(i === 0 && LEADING_DETERMINERS.has(t)));
  return !clause && nameWords(label).length <= MAX_NAME_WORDS;
}

/**
 * Derivational and inflectional endings, longest first. A word's stem is the word with one
 * plural "s" and then one of these removed, keeping at least STEM_MIN letters, and a doubled
 * final consonant collapsed: critic/critical → crit, scrolled/scroller → scrol, editor → edit,
 * perfectionist → perfection, performer → perform. Equal stems are the same word; a shared
 * prefix alone is not (perfectionist/performer, controller/contrarian stay apart).
 */
const SUFFIXES = ["ical", "ists", "isms", "ness", "ings", "ers", "ors", "ing", "ist", "ism", "ic", "al", "er", "or", "ed", "ly"];
const STEM_MIN = 3;

function stem(word: string): string {
  let w = word;
  if (w.length > STEM_MIN + 1 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  const suffix = SUFFIXES.find((s) => w.endsWith(s) && w.length - s.length >= STEM_MIN);
  if (suffix) w = w.slice(0, -suffix.length);
  const last = w.length - 1;
  if (last > STEM_MIN && w[last] === w[last - 1] && !"aeiou".includes(w[last]!)) w = w.slice(0, -1);
  return w;
}

const sameWord = (a: string, b: string): boolean => a === b || stem(a) === stem(b);
const within = (inner: readonly string[], outer: readonly string[]): boolean =>
  inner.every((w) => outer.some((o) => sameWord(w, o)));

/**
 * Do two sets of distinguishing words name the same part? Yes when either contains the other
 * ("my inner critic" ⊇ "The Critic", "the editor" ⊆ "The Vigilant Editor") or when they share
 * the head noun, the last word ("the people pleaser" is "The Pleaser"). A name with no
 * distinguishing word cannot be told apart from anything, so it matches.
 */
function sameNameWords(label: readonly string[], name: readonly string[]): boolean {
  if (label.length === 0 || name.length === 0) return true;
  if (within(label, name) || within(name, label)) return true;
  return sameWord(label[label.length - 1]!, name[name.length - 1]!);
}

/**
 * Did the model fold a part the user named in their own words into a roster part with a
 * different name (GOO-928)?
 *
 * True only when `name` is one of the user's existing part names (or aliases) AND the user's
 * label is a name that does not name the same part (`sameNameWords`): "the critic" against
 * "The Vigilant Editor", "the perfectionist" against "The Performer". A label that only
 * qualifies the name ("my inner critic", "the harsh critic") is the same part. A label with no
 * distinguishing word ("that part of me"), or a clause or description rather than a name
 * ("the voice that kept nagging"), never overrides: the model's choice stands.
 */
export function labelOverridesRosterName(
  name: string,
  userLabel: string | undefined,
  rosterNames: readonly string[],
): boolean {
  if (!userLabel || !isNameLike(userLabel)) return false;
  const cn = canonicalizeName(name);
  if (!cn || !rosterNames.some((r) => canonicalizeName(r) === cn)) return false;
  const labelWords = nameWords(userLabel);
  if (labelWords.length === 0) return false;
  return !sameNameWords(labelWords, nameWords(name));
}

/** The label's words, role suffix, leading determiners and a trailing generic noun dropped. */
function labelCore(label: string): string[] {
  const words = stripRoleSuffix(label).trim().split(/\s+/).filter((w) => w.length > 0);
  const lower = (w: string) => canonicalizeName(w);
  let from = 0;
  while (from < words.length - 1 && LEADING_DETERMINERS.has(lower(words[from]!))) from++;
  let to = words.length;
  while (to - 1 > from && TRAILING_GENERIC.has(lower(words[to - 1]!))) to--;
  return words.slice(from, to);
}

/**
 * The user's label as a part name: role suffix stripped, leading possessives and determiners
 * and a trailing generic noun dropped, then "The" and each word capitalised the way the
 * model's own names are ("my critic" → "The Critic", "our inner editor" → "The Inner Editor").
 */
export function labelAsPartName(label: string): string {
  const core = labelCore(label);
  if (core.length === 0) return "";
  return ["The", ...core]
    .join(" ")
    .replace(/(^|\s)(\p{Ll})/gu, (_m, sp: string, ch: string) => sp + ch.toUpperCase());
}

/**
 * The name to reconcile an overriding label under: the roster part the label names, when one
 * does (by its name or an alias; "my critic" is "The Critic" when that exists), so the label
 * never creates a copy of a part the user already has. Otherwise the label as a new name.
 * The part the model folded into is excluded: the label already failed to match it.
 *
 * Two names come back. `name` is the opened roster name (or the label's), which the label logic
 * matches on. `stored` is what reconcile_part gets: for a roster hit its STORED plaintext name,
 * never the opened one, because reconcile_part may insert p_name into parts.name (GOO-1120).
 * The label's own name and the folded fallback are model output, so each is mapped through the
 * echo check like any model name; null `stored` means no plaintext may be written (GOO-1139).
 */
function resolveLabelName(
  label: string,
  roster: readonly RosterPart[],
  folded: string,
  echoes: Echoes,
): { name: string; stored: string | null } {
  const labelWords = nameWords(label);
  const candidates = roster.filter((r) => canonicalizeName(r.name) !== canonicalizeName(folded));
  const exact = candidates.find((r) =>
    namesOf(r).some((n) => {
      const w = nameWords(n);
      return within(labelWords, w) && within(w, labelWords);
    }),
  );
  const hit = exact ?? candidates.find((r) => namesOf(r).some((n) => sameNameWords(labelWords, nameWords(n))));
  if (hit) return { name: hit.name, stored: hit.stored_name };
  const own = clampPartName(labelAsPartName(label));
  if (own) return { name: own, stored: labelWrittenName(label, own, echoes) };
  const name = clampPartName(folded);
  return { name, stored: writtenNameFor("analyze", name, echoes.parts, echoes.persons) };
}

/**
 * The plaintext for a label that names no roster part (GOO-1139). userLabel is model output: the
 * model may put an opened name there, another part's alias (one outside the top-40 roster but in
 * the corrected parts block) or a person's. So the label is checked as the model wrote it, as its
 * core words and as the part name made from it ("The Mari" from "Mari"): an echo in any of the
 * three is written as the echoed part's stored name, or as nothing (a person's, a row storing no
 * name, unverified). When none echoes, the label's own part name is written, as before.
 */
function labelWrittenName(label: string, own: string, echoes: Echoes): string | null {
  const forms = [stripRoleSuffix(label).trim(), labelCore(label).join(" "), own];
  const echo = forms.find((f) => plaintextFor(f, echoes.parts, echoes.persons) !== f);
  return echo === undefined ? own : writtenNameFor("analyze", echo, echoes.parts, echoes.persons);
}

/**
 * Queue the merge question for a part kept apart from a roster part (GOO-928), in the shape
 * detect-duplicates writes, so the app's merge banner offers it. Skipped when the same pair
 * is already open, so a re-run of the entry does not stack copies. detect-duplicates owns
 * the open part slice and may replace it on its next confirmed pass; by then the new part
 * exists, so it can judge the pair itself.
 *
 * `::text::jsonb`, never a bare `::jsonb`: postgres.js binds a string to a bare jsonb cast as
 * a JSON string scalar, which the app's payload reader drops (db.ts's enqueue has the detail).
 *
 * Both names go into the plaintext prompts.text, so both are STORED plaintext names: the roster
 * part's stored_name and the name reconcile_part returned, never an opened one (GOO-1120).
 */
export async function queueLabelDisambiguation(
  tx: any,
  userId: string,
  entryId: string,
  roster: { id: string; name: string },
  kept: { id: string; name: string },
  keys: NameKeys,
): Promise<void> {
  const text = `"${kept.name}" and "${roster.name}" might be the same part. Merge them?`;
  const payload = {
    reason: "You named this part yourself, so it was kept apart from an existing part with a different name.",
    source: ANALYZE_USER_LABEL_SOURCE,
    entryId,
  };
  // prompts.source is what readers filter on (GOO-1031 PR2); payload.source stays until step 15.
  // Written with its sealed copies (goodparts-cje); the guard keeps one question per pair.
  await insertPromptSealed(
    tx,
    keys,
    {
      userId,
      type: "disambiguate",
      text,
      targetKind: "part",
      targetId: roster.id,
      targetId2: kept.id,
      payload,
      priority: 4,
      source: ANALYZE_USER_LABEL_SOURCE,
      sourceEntryId: entryId,
    },
    {
      unless: (db) => db`
        select 1 from public.prompts
        where user_id = ${userId}::uuid and status in ('open', 'dismissed', 'answered')
          and type = 'disambiguate' and target_kind = 'part'
          and ((target_id = ${roster.id}::uuid and target_id_2 = ${kept.id}::uuid)
            or (target_id = ${kept.id}::uuid and target_id_2 = ${roster.id}::uuid))`,
    },
  );
}

/** The sealed text reconcile_part_v2 takes and returns (decision 031 step 10, GOO-1126). */
const PART_NAME_FIELD = { table: "parts", column: "name" } as const;
const PART_DESCRIPTION_FIELD = { table: "parts", column: "description" } as const;
const ENTRY_PART_NAME_FIELD = { table: "entry_parts", column: "name" } as const;
const ENTRY_PART_QUOTE_FIELD = { table: "entry_parts", column: "quote" } as const;
/** A new part's alias list, sealed beside its name so the vault can rename it at once (goodparts-b7f). */
const PART_ALIASES_FIELD = { table: "parts", column: "name_aliases" } as const;

type ReconciledPart = {
  part_id: string;
  entry_part_id: string;
  matched_by: "canonical" | "bidx" | "both" | "new";
  role_category: DetectedPart["roleCategory"];
  name_enc: Uint8Array | null;
  description_enc: Uint8Array | null;
  name: string;
  description: string | null;
};

/**
 * reconcile_part_v2 for one mention: the plaintext arguments are reconcile_part's, and the sealed
 * half (the name's blind index under every live version, and the name, description and quote
 * sealed under the current one) is null while `keys` is off, which makes it reconcile_part.
 * `sealedOnly` sends the model's description and quote as their sealed copies alone, a null
 * plaintext beside each: reconcile_part_v2 then writes them sealed-only (GOO-1155).
 */
async function reconcilePart(
  tx: any,
  owner: string,
  entryId: string,
  names: { name: string; written: string },
  p: DetectedPart,
  keys: NameKeys,
  sealedOnly = false,
): Promise<ReconciledPart | undefined> {
  // Matching tries the opened name and the stored one; what a new row stores (plaintext, its
  // index and its sealed copy) is the stored name only, so the two shapes agree (GOO-1120).
  const { name, written } = names;
  // A bytea[] binds as hex text, as the sealer binds alias_bidx.
  const bidxs = [
    ...new Set([...keys.bidxs("parts.name", name), ...keys.bidxs("parts.name", written)].map((b) => b.toString("hex"))),
  ];
  const rows = await tx<ReconciledPart[]>`
    select * from public.reconcile_part_v2(
      ${owner}::uuid, ${entryId}::uuid, ${written}, ${p.roleCategory}::public.role_category,
      ${sealedOnly ? null : (p.description ?? null)}, ${p.sentiment ?? null}::numeric, ${sealedOnly ? null : (p.quote ?? null)}, ${p.stance},
      ${keys.version}::int, ${keys.bidx("parts.name", written)}::bytea,
      array(select decode(h, 'hex') from unnest(${bidxs}::text[]) h),
      ${keys.sealText(PART_NAME_FIELD, written)}::bytea,
      ${keys.sealText(PART_DESCRIPTION_FIELD, p.description)}::bytea,
      ${keys.sealText(ENTRY_PART_QUOTE_FIELD, p.quote)}::bytea,
      ${keys.sealText(PART_ALIASES_FIELD, "[]")}::bytea
    )
  `;
  return rows[0];
}

/**
 * entry_parts.name's sealed copy. SQL copied the stored part name into the plaintext; it cannot
 * copy name_enc, whose AAD binds the column, so the worker reseals the opened part name. Only a
 * row not sealed yet and under no other key version; the sealer covers what this skips.
 */
async function sealEntryPartName(tx: any, owner: string, entryPartId: string, name: string, keys: NameKeys): Promise<void> {
  const sealed = keys.sealText(ENTRY_PART_NAME_FIELD, name);
  if (sealed === null) return;
  await tx`
    update public.entry_parts set name_enc = ${sealed}::bytea, key_version = ${keys.version}::int
    where id = ${entryPartId}::uuid and user_id = ${owner}::uuid and name_enc is null
      and (key_version is null or key_version = ${keys.version}::int)
  `;
}

/** A part matched by blind index alone: the worker's canonicalizer and SQL's disagreed. */
function reportBidxOnlyMatch(): void {
  console.warn(JSON.stringify({
    severity: "WARNING",
    message: "analyze: part matched by blind index only (canonicalizer divergence)",
    code: "reconcile_part_bidx_only",
  }));
}

/** Exported for the tests. `keys` are the owner's (NameKeys.forOwner), loaded before the lock. */
export async function upsertParts(
  tx: any,
  userId: string,
  entryId: string,
  parts: DetectedPart[],
  roster: readonly RosterPart[],
  keys: NameKeys,
  prompt: PromptEchoes = NO_PROMPT_ECHOES,
): Promise<void> {
  const rosterNames = roster.flatMap(namesOf);
  // Every part and person of the owner (the prompt shows both rosters), opened beside stored, for
  // the echo check (GOO-1139); an echo of a person's opened name names no part and is skipped.
  // The rows as they stand now, then the prompt snapshot read before the model call, which still
  // holds a row deleted while the model answered (echo.ts). Only the check reads the snapshot:
  // matching and collisions read `roster` and reconcile_part_v2. The keys are the preloaded
  // ones, so opening never calls out under the lock.
  const echoes: Echoes =
    parts.length === 0
      ? { parts: [], persons: [] }
      : {
          parts: [...(await loadPartEchoSources(tx, userId, keys.openerDeps)), ...prompt.parts],
          persons: [...(await loadPersonEchoSources(tx, userId, keys.openerDeps)), ...prompt.persons],
        };
  for (const p of parts) {
    const modelName = clampPartName(stripRoleSuffix(p.name.trim()));
    // GOO-928: the user's own name for a part beats a roster name the model folded it into.
    // reconcile_part matches on the exact canonical name, so passing the roster name here is
    // what merged the two; passing the label creates (or finds) the part the user meant.
    const overridden = labelOverridesRosterName(modelName, p.userLabel, rosterNames);
    // `name` (opened) decides; `written` is the plaintext reconcile_part_v2 gets (resolveLabelName).
    // The model's own name is new model output, a plaintext source (GOO-1120), unless it echoes
    // an opened name: then the part's stored name is written (GOO-1139).
    const { name, stored: written } = overridden
      ? resolveLabelName(p.userLabel!, roster, modelName, echoes)
      : { name: modelName, stored: writtenNameFor("analyze", modelName, echoes.parts, echoes.persons) };
    const cn = canonicalizeName(name);
    if (!cn) continue; // skip non-canonicalizable names (matches the Firestore backend)
    // An echo of a part that stores no name has no plaintext it may write (GOO-1139).
    if (written === null) continue;

    // The CORRECTED PARTS block shows opened descriptions, and reconcile_part_v2 writes this one
    // onto an existing part too: a copied one is written as its part's stored text (GOO-1146).
    // The model's description and quote are sealed-only when the prompt could have shown what the
    // plaintext does not hold (GOO-1155). Planned per part, so a reconciled name that marked the
    // scope above taints the next part's too. The keys were had before the lock, or the stage
    // failed there; keys that are off seal nothing, and reconcile_part_v2 then keeps the
    // description as it stands and writes the mention with no quote.
    const description = writtenDescriptionFor("analyze", p.description, echoes.parts);
    const sealedOnly = isTainted();
    const stored = await reconcilePart(tx, userId, entryId, { name, written }, { ...p, description }, keys, sealedOnly);
    if (!stored) continue;
    if (stored.matched_by === "bidx") reportBidxOnlyMatch();
    // Later stages use the actual persisted identity/overrides, never the model's alias. A
    // sealed value that opens is the value; the plaintext only stands in for one that does not
    // (GOO-1126). The keys are the preloaded ones, so this never calls out under the lock.
    const nameEnc = stored.name_enc ?? null;
    const descriptionEnc = stored.description_enc ?? null;
    // The name is opened alone, to reseal it, so it marks the taint scope here by hand: only when
    // the name later prompts see (p.name) is not the stored one, or does not open (GOO-1146).
    const opener = await openerFor(userId, [nameEnc, descriptionEnc], keys.openerDeps);
    const nameOpener = await openerFor(userId, [nameEnc], { ...keys.openerDeps, taints: false });
    const openedName = nameEnc === null ? null : nameOpener.text(PART_NAME_FIELD, nameEnc, null);
    if (nameEnc !== null && openedName !== stored.name && keys.openerDeps.enabled !== false) markTainted();
    p.name = openedName ?? stored.name;
    p.roleCategory = stored.role_category;
    p.description = opener.text(PART_DESCRIPTION_FIELD, descriptionEnc, stored.description) ?? undefined;
    if (openedName !== null) await sealEntryPartName(tx, userId, stored.entry_part_id, openedName, keys);

    if (!overridden) continue;
    // Never a silent cross-name merge, and never a silent split either: ask the user. Not
    // asked when the label is itself one of their part names, which already identified it.
    const labelIsRosterName = roster.some((r) => namesOf(r).some((n) => canonicalizeName(n) === cn));
    const folded = roster.find((r) => namesOf(r).some((n) => canonicalizeName(n) === canonicalizeName(modelName)));
    if (folded && !labelIsRosterName && stored.part_id && stored.part_id !== folded.id) {
      // Stored names only: the text is a plaintext column (queueLabelDisambiguation).
      await queueLabelDisambiguation(
        tx,
        userId,
        entryId,
        { id: folded.id, name: folded.stored_name },
        { id: stored.part_id, name: stored.name },
        keys,
      );
    }
  }
}

/**
 * The shared IFS archetype corpus, loaded once per process.
 *
 * Cached because it is a fixed 22-row table that only a migration changes — querying it
 * per entry would be one round trip per analysis for an answer that cannot differ. A
 * deploy restarts the process, which is exactly when a corpus revision would land.
 *
 * Best-effort: a failure to load it means analysing WITHOUT the reference block, which
 * is precisely the behaviour that shipped before this existed. Classification gets less
 * consistent; nothing breaks. Cached as an empty array on failure would pin that state
 * for the life of the process, so a failed load is deliberately not cached.
 */
let archetypeCache: { name: string; role_category: string }[] | null = null;

export async function loadArchetypes(): Promise<{ name: string; role_category: string }[]> {
  if (archetypeCache) return archetypeCache;
  try {
    const rows = await sql<{ name: string; role_category: string }[]>`
      select name, role_category
      from public.parts_knowledge_base
      where user_id is null and source = 'corpus'
      order by role_category, name
    `;
    // Only cache a non-empty result. An empty corpus means the seed migration has not
    // run yet, and caching that would keep the reference block off until the next deploy
    // even after it did.
    if (rows.length > 0) archetypeCache = rows;
    return rows;
  } catch (e) {
    console.warn("loadArchetypes failed; analyzing without the reference taxonomy", e);
    return [];
  }
}

export const analyzeStage: Stage = {
  name: "analyzing",
  async run(ctx) {
    const text = ctx.cleanedTranscript ?? ctx.transcript;
    // Crisis is decided from the TRANSCRIPT, by a deterministic detector that needs no
    // model, so it is decided BEFORE the model is called rather than after the answer comes
    // back. The rule from here to the write is that nothing which is merely CONTEXT may
    // prevent the safe outcome. Every await between this line and the write below is one of
    // three kinds, and none of them can throw a crisis entry out to the pipeline's failure
    // handler (GOO-664):
    //   * best-effort for EVERY entry — the prompt context, the persons roster and the
    //     archetype corpus, each of which already degrades in its own catch;
    //   * tolerated for a CRISIS entry and fatal for an ordinary one — the existing-parts
    //     seed here, and the corrections roster + the request itself inside the try below;
    //   * the writes, which are the safe outcome rather than context and still throw.
    const crisisDetected = detectCrisisSignal([ctx.transcript, ctx.cleanedTranscript]).detected;
    // The names the prompt can show, read before the prompt's own reads and kept across the model
    // call for the echo check (GOO-1139, echo.ts), here and in detect-persons, whose prompt shows
    // the part names this stage leaves in ctx.analysis. Not for a crisis entry, whose parts are
    // discarded (nothing merely context may stand in its way, GOO-664). Fatal for an ordinary
    // entry, as the parts seed below is: without it no model name can be checked.
    const mayWriteParts = !crisisDetected && !isSuggestOnlySource(ctx.importSourceKind);
    const promptEchoes = crisisDetected ? NO_PROMPT_ECHOES : await loadPromptEchoes(sql, ctx.userId);
    ctx.promptEchoes = promptEchoes;
    // Seed the model with existing parts so it reuses names (dupe prevention). Best-effort
    // for a crisis entry and fatal for an ordinary one — see loadExistingParts.
    const existing = await loadExistingParts(ctx.userId, crisisDetected);
    // If this entry answers a gap-fill prompt, steer analysis toward that record.
    // Optional + best-effort: a failure loading it must never fail the analysis.
    let promptContext: string | null = null;
    try {
      promptContext = await loadPromptContext(ctx.entryId, ctx.userId);
    } catch (e) {
      console.warn("loadPromptContext failed; analyzing without prompt context", e);
    }
    // Null when the model never answered. A crisis entry tolerates that; an ordinary one
    // still fails the stage, because it has nothing to fall back on — there is no safe
    // default title, mood or summary for an entry whose content we have not read.
    let raw: string | null = null;
    try {
      raw = await chat({
        model: config.models.analyze,
        system: await withPartsRoster(SYSTEM, ctx.userId),
        user: buildAnalyzeUser(text, existing, promptContext, await loadArchetypes(), await loadRosterSafe(ctx.userId)),
        temperature: 0.4,
        maxTokens: 4096,
        json: true,
      });
    } catch (e) {
      // GOO-1040: a begun delete aborts the run even for a crisis entry; the pipeline re-sends it.
      rethrowIfFenced(e);
      if (!crisisDetected) throw e;
      // Swallowed ONLY here. The alternative is the pipeline's failure path, which leaves
      // the previous run's non-crisis summary and entry_parts standing on an entry the
      // detector has already flagged — worse than a bare safe shell.
      console.warn("analyze model call failed for a crisis entry; keeping the safe shell", e);
    }

    // `raw` is non-null on the non-crisis branch — the catch above rethrows for it — so the
    // `?? ""` is unreachable rather than a default. It is written fail-closed anyway:
    // parseAnalysis("") throws, so an ordinary entry keeps failing even if someone later
    // loosens that rethrow.
    const analysis: AnalysisResult = crisisDetected
      ? crisisSafeAnalysis(raw)
      : { ...parseAnalysis(raw ?? ""), crisisDetected: false };
    ctx.analysis = analysis;

    // Conditioned on the generation when this run has one. This is the entry's visible
    // content -- title, mood, themes, summary -- and a superseded run committing it after
    // the replacement started leaves what the user reads decided by completion order, even
    // though the status writes beside it are guarded (GOO-659). A false skips the write;
    // processEntry's next boundary check stops the run.
    //
    // The prose is sealed-only when the prompt could have shown what the plaintext does not hold
    // (GOO-1155, decision 031), and not written when those keys cannot be had. What is no model
    // text is written in plaintext either way: the score, a number on a
    // fixed scale (as forecast's confidence), and a crisis entry's CRISIS_SAFE_SUMMARY, a fixed
    // constant. The safe summary must land even when the prose is withheld, or a crisis rerun
    // would keep the previous run's ordinary summary beside the parts it deletes below; its
    // `_enc` is cleared with it, so no stale sealed copy outlives it.
    const plainFields = {
      mood_score: analysis.mood.score,
      ...(crisisDetected ? { summary: analysis.summary, summary_enc: null } : {}),
    };
    const analysisProse = {
      ...(analysis.title ? { title: analysis.title } : {}),
      mood_primary: analysis.mood.primary,
      themes: analysis.themes,
      ...(crisisDetected ? {} : { summary: analysis.summary }),
    };
    // The plain write is today's statement; the sealed one adds the version guard to its WHERE.
    const writeAnalysis = async (patch: Record<string, unknown>, version?: number): Promise<boolean> => {
      if (ctx.attempt === undefined) {
        if (version === undefined) await updateEntry(ctx.entryId, patch);
        else await updateEntry(ctx.entryId, patch, versionGuard(sql, ctx.userId, version));
        return true;
      }
      if (version === undefined) return updateEntryForGeneration(ctx.entryId, patch, ctx.attempt);
      // That statement joins pipeline_jobs, which has a user_id too: the guard names the entry.
      return updateEntryForGeneration(ctx.entryId, patch, ctx.attempt, versionGuard(sql, ctx.userId, version, "e"));
    };
    // In plaintext, the fields that are no model text go in today's statement with the prose.
    // Otherwise they go first, on their own, with no version guard: a false there is the
    // generation's own answer (superseded: stop), so a sealed write that misses after it found
    // the row under another key version (rule C), a claimed row before its rekey or a row after a
    // rotation. That miss is withheld and reported, and the parts below still go; their write
    // re-asks the fence.
    let fieldsWritten = false;
    const writeFields = async (): Promise<boolean> => {
      fieldsWritten = true;
      return writeAnalysis(plainFields);
    };
    const analysisApplied = await writeProseAnswer<boolean | undefined>(ctx.userId, "analyze_entry", "entries", analysisProse, {
      plain: () => writeAnalysis({ ...analysisProse, ...plainFields }),
      sealed: async (set, version) => {
        if (!(await writeFields())) return false;
        if (await writeAnalysis(set, version)) return true;
        withheldWhileTainted("analyze_entry");
        return undefined;
      },
    });
    // Withheld for want of keys: the fields that are no model text still land, and a false here
    // is a superseded run too.
    if (analysisApplied === undefined && !fieldsWritten && !(await writeFields())) return;

    // A false is a superseded run: stop. Withheld (undefined) wrote no prose, which leaves the
    // generation's answer to its parts below unaffected.
    if (analysisApplied === false) return;

    // The keys reconcile_part_v2's sealed half needs, loaded here, before the account lock, so
    // no key fetch waits while it is held (name-keys.ts). Only when parts will be written.
    const writesParts = mayWriteParts && analysis.parts.length > 0;
    const nameKeys = writesParts ? await loadNameKeys(ctx.userId) : null;

    // Both part writes go inside ONE account-locked transaction that re-asks the fence
    // first. `analysisApplied` above is not a fence for this branch: it answered before
    // the lock, and the lock is exactly where a superseded run waits. A stale non-crisis
    // run could pass it, block behind a newer crisis run's delete, and then reconcile the
    // parts that run had just removed — leaving a crisis entry showing parts again
    // (GOO-659).
    //
    // `owner`, never `ctx.userId`. That uid was resolved before the stage list started and
    // a `claim_anonymous_data` committing during the model call above re-owns the entry
    // without advancing the generation, so the fence alone cannot see it — see
    // ./entry-owner-lock.ts for what each of the two writes below did under the stale one.
    try {
      await writeUnderEntryOwner(ctx.entryId, ctx.userId, ctx.attempt, async (tx, owner) => {
        if (crisisDetected) {
          await tx`
            delete from public.entry_parts
            where entry_id = ${ctx.entryId}::uuid and user_id = ${owner}::uuid
          `;
        } else if (nameKeys !== null) {
          // forOwner: a claim that moved the entry leaves the keys off for the new owner.
          await upsertParts(tx, owner, ctx.entryId, analysis.parts, existing, nameKeys.forOwner(owner), promptEchoes);
        }
        // A suggest-only import (a journal export) writes no part here (GOO-785, decision 020,
        // amending 017 §4 for that class). reconcile_part would put parts on the user's map
        // before they agreed to any of them; its parts are suggested in post-enrichment
        // (suggest-parts.ts) and reach `parts` only through confirm_part_suggestion.
        // ctx.analysis.parts stays in memory for detect-persons, which reads names only.
      }, ctx.contentEpoch);
    } finally {
      nameKeys?.release();
    }
  },
};
