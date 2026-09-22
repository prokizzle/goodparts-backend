import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql, updateEntry, updateEntryForGeneration } from "../db.ts";
import { canonicalize, stripRoleSuffix } from "../util.ts";
import { loadPersonsRoster, personsRosterBlock } from "./persons-roster.ts";
import { coerceRole, coerceStance, type AnalysisResult, type DetectedPart, type Stage } from "./types.ts";
import { CRISIS_ANALYSIS_GUIDANCE, CRISIS_SAFE_SUMMARY, detectCrisisSignal } from "../crisisSignal.ts";

// The four categories, stated by FUNCTION rather than left to the model's own reading of
// IFS. Exported so a test can pin them.
//
// This is where the misclassification came from. The prompt named the four categories and
// never said what separates them, so the model fell back on whatever it associates with
// the words — and "protective" collapsed into MANAGER/PROTECTOR. In production that shows
// as 17 managers, 5 protectors and exactly ONE firefighter across 32 parts — and that one
// firefighter describes a carried hurt rather than a reaction to it, so the category is
// effectively unused.
//
// The discriminator in IFS is timing, not content: a manager works ahead of the burden, a
// firefighter after it is already alight. Four lines of definition generalise to every
// part, which matters because only 5 of those 32 parts share a name with an archetype.
// The other 27 are the user's own coinages — the kind of private, particular name a
// name-to-category list cannot speak to at all.
//
// In SYSTEM rather than the user message on purpose: it is identical for every entry, so
// it stays cacheable and costs nothing per analysis.
export const ROLE_CATEGORY_GUIDE = `The four roleCategory values are functional — what the part DOES, not how it feels:
- MANAGER: a protector working PROACTIVELY, running things so a burden is never touched.
- FIREFIGHTER: a protector working REACTIVELY, acting to put out a burden already alight.
- EXILE: the part CARRYING the burden — hurt, shame, fear, grief — the protectors organise around.
- PROTECTOR: only when a part clearly guards but the entry does not show whether it acts
  ahead of the burden or after it. Prefer MANAGER or FIREFIGHTER when the entry shows which.`;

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

Return ONLY JSON of this shape:
{
  "title": "string (a 3-6 word, Title Case headline capturing this entry; no quotes or trailing punctuation; 45 characters or fewer)",
  "mood": { "primary": "string", "score": 1-10 },
  "themes": ["string", ...],
  "summary": "string",
  "parts": [
    { "name": "string", "roleCategory": "PROTECTOR|EXILE|FIREFIGHTER|MANAGER",
      "description": "string", "quote": "string", "sentiment": -1.0 to 1.0,
      "stance": "blended|critical|observing|curious|compassionate (OPTIONAL — omit when the entry does not show it)" }
  ]
}
When a list of the user's EXISTING parts is provided, reuse an existing part's EXACT
name when this entry refers to that same part, instead of inventing a near-duplicate
(e.g. don't add "Inner Judge" when "The Critic" already exists for the same part).
When a REFERENCE ARCHETYPES list is provided, use it ONLY to choose roleCategory
consistently — find the archetype closest to the part you detected and take its
category. Never use an archetype's name as the part's name, and never bend the part
toward an archetype: the user's own words for their part always win, and a part that
resembles no archetype keeps the category you judge fits.`;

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
    sections.push(`EXISTING PARTS (reuse the exact name when this entry refers to the same part):\n${list}`);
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

async function loadPromptContext(entryId: string, userId: string): Promise<string | null> {
  const rows = await sql<{ text: string; target_kind: string | null; target_id: string | null }[]>`
    select p.text, p.target_kind, p.target_id
    from public.entries e
    join public.prompts p on p.id = e.prompt_id and p.user_id = e.user_id
    where e.id = ${entryId} and e.user_id = ${userId}
  `;
  const pr = rows[0];
  if (!pr) return null;

  let targetName: string | null = null;
  if (pr.target_id && pr.target_kind === "part") {
    const r = await sql<{ name: string }[]>`select name from public.parts where id = ${pr.target_id} and user_id = ${userId}`;
    targetName = r[0]?.name ?? null;
  } else if (pr.target_id && pr.target_kind === "person") {
    const r = await sql<{ name: string }[]>`select name from public.persons where id = ${pr.target_id} and user_id = ${userId}`;
    targetName = r[0]?.name ?? null;
  }
  return formatPromptContext(pr.text, pr.target_kind, targetName);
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
    }))
    .filter((p) => p.name.length > 0);

  return {
    title: title || null,
    mood: {
      primary: String(mood.primary ?? "unknown"),
      score: Number(mood.score ?? 5),
    },
    themes: Array.isArray(obj.themes) ? (obj.themes as unknown[]).map(String) : [],
    summary: String(obj.summary ?? ""),
    parts,
  };
}

async function upsertParts(userId: string, entryId: string, parts: DetectedPart[]): Promise<void> {
  for (const p of parts) {
    const name = stripRoleSuffix(p.name.trim());
    const cn = canonicalize(name);
    if (!cn) continue; // skip non-canonicalizable names (matches the Firestore backend)

    const rows = await sql<{ name: string; role_category: DetectedPart["roleCategory"]; description: string | null }[]>`
      select * from public.reconcile_part(
        ${userId}::uuid, ${entryId}::uuid, ${name}, ${p.roleCategory}::public.role_category,
        ${p.description ?? null}, ${p.sentiment ?? null}::numeric, ${p.quote ?? null}, ${p.stance}
      )
    `;
    // Later stages use the actual persisted identity/overrides, never the model's alias.
    const stored = rows[0];
    if (stored) {
      p.name = stored.name;
      p.roleCategory = stored.role_category;
      p.description = stored.description ?? undefined;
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
    // Seed the model with existing parts so it reuses names (dupe prevention).
    const existing = await sql<{ name: string; role_category: string }[]>`
      select name, role_category from public.parts
      where user_id = ${ctx.userId}
      order by frequency desc, last_seen desc nulls last
      limit 40
    `;
    // If this entry answers a gap-fill prompt, steer analysis toward that record.
    // Optional + best-effort: a failure loading it must never fail the analysis.
    let promptContext: string | null = null;
    try {
      promptContext = await loadPromptContext(ctx.entryId, ctx.userId);
    } catch (e) {
      console.warn("loadPromptContext failed; analyzing without prompt context", e);
    }
    const raw = await chat({
      model: config.models.analyze,
      system: await withPartsRoster(SYSTEM, ctx.userId),
      user: buildAnalyzeUser(text, existing, promptContext, await loadArchetypes(), await loadRosterSafe(ctx.userId)),
      temperature: 0.4,
      maxTokens: 4096,
      json: true,
    });

    const analysis = parseAnalysis(raw);
    const crisisDetected = detectCrisisSignal([ctx.transcript, ctx.cleanedTranscript]).detected;
    if (crisisDetected) {
      analysis.summary = CRISIS_SAFE_SUMMARY;
      analysis.parts = [];
    }
    ctx.analysis = analysis;

    // Conditioned on the generation when this run has one. This is the entry's visible
    // content -- title, mood, themes, summary -- and a superseded run committing it after
    // the replacement started leaves what the user reads decided by completion order, even
    // though the status writes beside it are guarded (GOO-659). A false skips the write;
    // processEntry's next boundary check stops the run.
    const analysisPatch = {
      ...(analysis.title ? { title: analysis.title } : {}),
      mood_primary: analysis.mood.primary,
      mood_score: analysis.mood.score,
      themes: analysis.themes,
      summary: analysis.summary,
    };
    if (ctx.attempt === undefined) {
      await updateEntry(ctx.entryId, analysisPatch);
    } else {
      await updateEntryForGeneration(ctx.entryId, analysisPatch, ctx.attempt);
    }

    if (crisisDetected) {
      await sql`
        delete from public.entry_parts
        where entry_id = ${ctx.entryId}::uuid and user_id = ${ctx.userId}::uuid
      `;
    } else {
      await upsertParts(ctx.userId, ctx.entryId, analysis.parts);
    }
  },
};
