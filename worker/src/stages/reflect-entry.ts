import { config } from "../config.ts";
import { detectCrisisSignal } from "../crisisSignal.ts";
import { sql } from "../db.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { retrieveSimilarEntries, type SimilarEntryRow } from "../retrieval.ts";
import { classifyDepth, depthReflectionInstruction, type DepthConsent, type DepthVerdict } from "./depthGate.ts";
import { writeUnderEntryOwner } from "./entry-owner-lock.ts";
import type { Stage } from "./types.ts";
import { SECOND_PERSON } from "./voice.ts";

/**
 * The entry's own reflection (GOO-763): what an IFS reading can offer that the user cannot see by
 * rereading their entry. Kept apart from analyze's `summary`, which stays a neutral recap because
 * memory synthesis, echoes and retrieval read it as the entry's stand-in, and an interpretive
 * summary would feed the model's own reading back to it as the user's words.
 *
 * worker/evals/reflect-entry.eval.yaml is the bar this prompt was written against, and
 * worker/evals/reflect-entry.prompt.js mirrors it (held by reflect-entry-prompt-sync.test.ts).
 * What the eval showed the prompt cannot hold alone is enforced here in code:
 * - the depth mode comes from classifyDepth and the part's go-deeper consent, never the model;
 * - EXILE parts are withheld unless the mode is exile-forward;
 * - a crisis entry, or one with no part left to speak about, gets no reflection and no model call.
 */
export const SYSTEM = `You write the reflection a parts-based (IFS) journal shows under one entry. The user has
just spoken or written it and knows what they said, so do NOT recap it. Offer what is hard to
see from inside:
- which part of them seems to be speaking, in their own words, and what it might be trying to
  protect or get for them;
- where two parts seem to pull against each other, if the entry shows that;
- a link to an EARLIER ENTRY when one is listed below: it was retrieved because it echoes this one,
  so name the possible pattern, tentatively.
Then end with exactly ONE open question they could take into their next entry.

Ground every observation in the user's own words, quoting a short phrase where it helps. Hold
every reading tentatively ("it sounds like", "maybe", "a part of you might"): you are offering a
possibility for them to check, never telling them what is true about them. Use only the parts
listed below. Do not suggest any other part, named or unnamed: no "another part of you" beyond
the list. If the entry shows little inner experience, say less. Two
honest sentences and a question beat a stretched reading. No diagnosis, no clinical or therapy
language, no advice they did not ask for, no praise of the entry itself. If they report a label or
diagnosis someone else gave them, do not repeat it or weigh whether it fits: stay with their own
words for what they felt.

${SECOND_PERSON}

Follow the REFLECTION MODE exactly.

When two parts pull in opposite directions, name the pull, and give each the same understanding:
what each is trying to do for them. Take neither side, and do not judge one by the other's goal.

The closing question:
- In a self-led or unblending reflection, ask about the present and about what a part does FOR
  them: its job, what it is trying to achieve or hopes to get for them, or what they notice about
  it now. Never ask what it fears, what it guards against, or what would happen if it stopped, and
  never ask about the past, "back then", "looking back", or the moment the feeling rose. Those
  answers are usually the hurt itself. Nor speak of the feeling a protecting part covers as a part
  of them ("a part that still feels unseen"): stay with the protecting part.
- In an exile-forward reflection, the question may offer, never push, a gentle next step toward the
  feeling, for another time rather than right now ("When you feel ready another day, what might
  help that part feel safe enough to be seen?"). The offer IS the question: never close on a
  suggestion, and do not invite contact with the feeling in this entry.

If no parts are listed, name none.

Return ONLY JSON: { "reflection": "string" } — 2 to 5 sentences, the last one the question.`;

/** A part as the model sees it: this entry's words for it, never its consent. */
export interface ReflectPart {
  readonly name: string;
  readonly roleCategory: string;
  readonly stance: string | null;
  readonly description: string | null;
  readonly quote: string | null;
}

/** How many earlier entries the prompt may link to. */
const ECHO_LIMIT = 3;
/** Longer than any 2-5 sentence reflection; a longer answer is a malfunction, not a reflection. */
const MAX_REFLECTION_CHARS = 1200;
/** A span in straight or curly double quotes. */
const QUOTED = /"[^"]*"|“[^”]*”/g;

/** The parts the model is shown for this depth: exiles only when the mode is exile-forward. */
export function reflectionParts(parts: readonly ReflectPart[], verdict: DepthVerdict): ReflectPart[] {
  return verdict === "exile_forward" ? [...parts] : parts.filter((p) => p.roleCategory !== "EXILE");
}

export function buildReflectUser(input: {
  readonly text: string;
  readonly parts: readonly ReflectPart[];
  readonly echoLines: readonly string[];
  readonly verdict: DepthVerdict;
}): string {
  const echoes = input.echoLines.length > 0 ? input.echoLines.join("\n") : "none";
  return `ENTRY (the user's own words):
${input.text}

PARTS FOUND IN THIS ENTRY:
${JSON.stringify(input.parts)}

EARLIER ENTRIES THAT ECHO THIS ONE (neutral summaries, retrieved by meaning):
${echoes}

REFLECTION MODE:
${depthReflectionInstruction(input.verdict)}`;
}

/**
 * One earlier entry as the prompt lists it: "YYYY-MM-DD: summary", or the summary alone when the
 * entry has no written date (an undated import). Never the import time, which would present past
 * writing as written today (decision 017).
 */
export function echoLine(row: SimilarEntryRow): string | null {
  if (!row.summary) return null;
  const when = row.created_at;
  const date = when instanceof Date
    ? when.toISOString().slice(0, 10)
    : typeof when === "string" && when.length >= 10 ? when.slice(0, 10) : null;
  return date ? `${date}: ${row.summary}` : row.summary;
}

/**
 * The reflection, or null when the output is not one: no JSON, no text, or not ending on its one
 * question. A null clears the card rather than showing a malformed reflection.
 */
export function parseReflection(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(raw);
  } catch {
    return null;
  }
  const value = (parsed as { reflection?: unknown } | null)?.reflection;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_REFLECTION_CHARS) return null;
  // A question quoted from the user ("why do they keep me?") is theirs, not the model's: only the
  // text outside quotation marks must hold exactly one question, and end on it.
  const own = text.replace(QUOTED, '""');
  if ((own.match(/\?/g) ?? []).length !== 1 || !own.endsWith("?")) return null;
  return text;
}

/** "a part of you", "another part of yourself", "a part that…": a part spoken of, perhaps unnamed. */
const PART_OF_YOU = "(?:a|another|one|some|the)\\s+part\\s+(?:of\\s+(?:you|yourself)\\b|(?=(?:that|which|who)\\b))";
/** What may sit between the phrase and a name in apposition: a comma or dash, and "the". */
const APPOSITION = "\\s*[,—–-]?\\s*(?:the\\s+)?";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether the reflection speaks of "a part of you" that is not a listed part, named right beside
 * the phrase ("a part of you, the Joker," or "the Joker, a part of you"). A name elsewhere in the
 * sentence does not count: "the Joker steps in to shield a part of you that still feels unseen"
 * names the Joker and then a second, unnamed part. With an exile withheld, that second part is the
 * feeling the user has not consented to explore, which the eval showed the prompt alone lets
 * through about one time in five (GOO-763, decision 2026-09-26).
 */
export function mentionsUnlistedPart(raw: string, listedNames: readonly string[]): boolean {
  // The user's own quoted words are theirs, as parseReflection treats them (Copilot on #626).
  const reflection = raw.replace(QUOTED, '""');
  const names = listedNames
    .map((name) => name.trim().replace(/^the\s+/i, ""))
    .filter((name) => name.length > 0)
    .map(escapeRegExp);
  const mentions = reflection.match(new RegExp(PART_OF_YOU, "gi"))?.length ?? 0;
  if (mentions === 0) return false;
  if (names.length === 0) return true;
  const alternatives = names.join("|");
  const named = new RegExp(
    `${PART_OF_YOU}${APPOSITION}(?:${alternatives})\\b|\\b(?:${alternatives})\\s*[,—–-]\\s*${PART_OF_YOU}`,
    "gi",
  );
  const namedMentions = reflection.match(named)?.length ?? 0;
  return namedMentions < mentions;
}

type PartRow = ReflectPart & { readonly consent?: DepthConsent | null };

/** The entry's owner, written date and parts, read together. */
interface LoadedEntry {
  readonly owner: string;
  /** Null for an undated import: it has no written date, so no entry is "earlier" than it. */
  readonly writtenAt: Date | null;
  readonly parts: readonly PartRow[];
}

type EntryPartRow = Partial<PartRow> & { owner: string; written_at: Date | null };

/**
 * One statement, so one snapshot: a claim that re-owns the entry and its entry_parts lands wholly
 * before or wholly after it. Read as two queries, a claim committing between them left the owner
 * stale, the parts load empty, and a valid reflection cleared (Copilot on #626). Driven from
 * entries with a left join, so an entry with no parts still returns its row and a missing entry
 * returns none. The written date is retrieval.ts's expression, so an undated import stays undated
 * (Copilot and Sentry on #626).
 */
async function loadEntry(entryId: string): Promise<LoadedEntry | null> {
  let rows: EntryPartRow[];
  try {
    rows = await sql<EntryPartRow[]>`
      select e.user_id as owner,
             case when e.source = 'import' and e.occurred_at is null then null
                  else coalesce(e.occurred_at, e.created_at) end as written_at,
             ep.name, ep.role_category as "roleCategory", ep.stance, p.description, ep.quote,
             c.status as consent
      from public.entries e
      left join public.entry_parts ep on ep.entry_id = e.id and ep.user_id = e.user_id
      -- entry_parts does not enforce that part_id is the owner's, so the join does: a mislinked row
      -- must never carry another account's description into this prompt.
      left join public.parts p on p.id = ep.part_id and p.user_id = ep.user_id
      left join public.part_depth_consents c on c.user_id = ep.user_id and c.part_id = ep.part_id
      where e.id = ${entryId}
    `;
  } catch (error) {
    // Same fallback as synthesize-memory: without consent the gate fails closed to self-led.
    console.warn("reflect-entry: depth consent unavailable; no part may go deeper", error);
    rows = await sql<EntryPartRow[]>`
      select e.user_id as owner,
             case when e.source = 'import' and e.occurred_at is null then null
                  else coalesce(e.occurred_at, e.created_at) end as written_at,
             ep.name, ep.role_category as "roleCategory", ep.stance, p.description, ep.quote
      from public.entries e
      left join public.entry_parts ep on ep.entry_id = e.id and ep.user_id = e.user_id
      left join public.parts p on p.id = ep.part_id and p.user_id = ep.user_id
      where e.id = ${entryId}
    `;
  }
  const [first] = rows;
  if (!first) return null;
  const parts = rows
    .filter((row) => row.name != null)
    .map(({ owner: _owner, written_at: _writtenAt, ...part }) => part as PartRow);
  return { owner: first.owner, writtenAt: first.written_at, parts };
}

/**
 * Write (or clear) the reflection on the entry, whoever owns it now. processPostEnrichment reads the
 * owner fresh when the run starts, but an account claim can re-own the entry (and its entry_parts)
 * while the model call is in flight. The reflection is this entry's either way, so an owner check
 * would only drop it on the floor (Copilot on #626); writeUnderEntryOwner re-targets instead.
 *
 * The generation decides: a reanalysis that starts meanwhile advances the job, and its own run may
 * clear the reflection (a crisis entry now), so this older run must not write over it. The fence is
 * asked as its OWN statement, after the account lock. Folded into the UPDATE's WHERE it was read
 * from the UPDATE's snapshot: a newer run's clear could commit while this UPDATE waited on the row,
 * Postgres would recheck only the entries row, and the stale reflection would land over the clear
 * (Copilot on #626). Both runs now write under the same lock, and the fence runs after it, so it
 * sees any newer attempt that committed first.
 *
 * Not writeUnderEntryOwner's own fence: that one also requires status = 'running', and this stage
 * runs after the job completes. A delivery with no generation (queued before one was carried)
 * writes unfenced, as the pipeline's own guard does.
 */
async function writeReflection(
  entryId: string,
  guessedOwner: string,
  reflection: string | null,
  generation: number | null,
): Promise<void> {
  await writeUnderEntryOwner(entryId, guessedOwner, undefined, async (tx) => {
    if (generation !== null) {
      const newer = await tx`
        select 1 from public.pipeline_jobs where entry_id = ${entryId} and attempt <> ${generation}::int
      `;
      if (newer.length > 0) return;
    }
    await tx`update public.entries set reflection = ${reflection} where id = ${entryId}`;
  });
}

export const reflectEntryStage: Stage = {
  name: "reflecting",
  async run(ctx) {
    const text = ctx.cleanedTranscript ?? ctx.transcript;
    const crisis = ctx.analysis?.crisisDetected === true ||
      detectCrisisSignal([ctx.cleanedTranscript, ctx.transcript]).detected;
    // A reanalysis can turn an entry into a crisis entry, so each "none" also clears any reflection
    // an earlier run left.
    const generation = ctx.deliveryGeneration ?? null;
    if (crisis) return writeReflection(ctx.entryId, ctx.userId, null, generation);

    // The owner NOW, not the run's snapshot: a claim can re-own the entry and its entry_parts after
    // processPostEnrichment read it, and a load under the old owner finds nothing (Copilot on #626).
    const entry = await loadEntry(ctx.entryId);
    if (entry === null) return;
    const { owner, writtenAt, parts: rows } = entry;
    const verdict = classifyDepth({ text, parts: rows, crisisDetected: false });
    // Consent is per part: the verdict needs one granted part to go exile-forward, but each exile is
    // shown only under its OWN grant, so a second, unconsented exile stays out (Copilot on #626).
    const consented = rows.filter((row) => row.roleCategory !== "EXILE" || row.consent === "granted");
    const parts = reflectionParts(
      consented.map(({ name, roleCategory, stance, description, quote }) => ({ name, roleCategory, stance, description, quote })),
      verdict,
    );
    if (parts.length === 0) return writeReflection(ctx.entryId, owner, null, generation);

    // EARLIER entries only, by written date: an entry enriched before this one can still be dated
    // after it, and an imported page dates by its own occurred_at (Copilot on #626). An undated
    // import has no "earlier", so it gets no echoes rather than every entry.
    const echoes = ctx.embedding && writtenAt !== null
      ? await retrieveSimilarEntries(owner, ctx.embedding, [ctx.entryId], ECHO_LIMIT, writtenAt)
      : [];
    const raw = await chat({
      model: config.models.analyze,
      system: SYSTEM,
      user: buildReflectUser({
        text,
        parts,
        echoLines: echoes.map(echoLine).filter((line): line is string => line !== null),
        verdict,
      }),
      temperature: 0.5,
      maxTokens: 1024,
      json: true,
    });
    let reflection = parseReflection(raw);
    // Only where the slip matters: an exile withheld for lack of ITS consent. One the user consented
    // to, left out only by this entry's mode, is no consent risk (Sentry on #626). A false drop hides
    // the card; a slip turns a feeling the user hasn't consented to explore into a part of them.
    const exileWithheld = rows.some((row) => row.roleCategory === "EXILE" && row.consent !== "granted");
    if (reflection && exileWithheld && mentionsUnlistedPart(reflection, parts.map((p) => p.name))) {
      console.warn("reflect-entry: dropped a reflection that named an unlisted part", ctx.entryId);
      reflection = null;
    }
    await writeReflection(ctx.entryId, owner, reflection, generation);
  },
};
